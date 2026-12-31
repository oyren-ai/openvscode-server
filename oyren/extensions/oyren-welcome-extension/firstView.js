// The first view of a new Codespace: two layouts, each arranged only when every one of its conditions
// holds. Otherwise, and on any error (startup.js catches it), the start is unchanged.
//   A. A starter project: a marker, written just before the editor loads, names the open folder. Its
//      index.html opens in column one and its Preview (framedPage.js) in column two. In a window too
//      narrow for two columns the Preview is then opened in column one instead, in front of index.html,
//      as long as the editor area is still exactly those two tabs side by side (oneColumn).
//   B. The built-in Lean starter with the health check in Basic.lean, not shown before: Basic.lean in
//      column one, the Infoview, then the done file, then the "Start here" page in front of the Infoview.
// The only files written are the two done files in ~/.oyren, which keep a view from being shown twice.
const crypto = require("crypto")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { isStockWelcome } = require("./startup")
const { openFramedPage, PREVIEW_VIEW_TYPE } = require("./framedPage")

const COLUMN_ONE = 1 // vscode.ViewColumn.One
const COLUMN_TWO = 2

// Two columns need room. A Preview that comes out narrower than this shows less than a phone does (the
// editor as a tile beside the chat leaves each column about 220 px), so the window gets one column.
const PREVIEW_MIN_WIDTH = 320
// Two columns count as of one width while the larger is at most this many times the smaller. The editor's own
// split of an area that is taller than a column's least height differs by a pixel at most; a divider somebody
// dragged, or a column made large, differs by more.
const EVEN_SPLIT = 1.01

const MARKER_MAX_AGE_S = 10 * 60
const MARKER_MAX_AHEAD_S = 60

// The sha256 of the health check's LeanProject/Basic.lean: only those exact bytes get the Lean view.
const HEALTH_CHECK_SHA256 = "7f745236ea1cb33ab608aafcaeadf8cec693a6f6981303e82f1da78973f57fba"
// Its length in bytes: a file of another length is not read at all.
const HEALTH_CHECK_BYTES = 323
const LEAN_EXTENSION = "leanprover.lean4"
const INFOVIEW_VIEW_TYPE = "lean4_infoview" // the tab API puts "mainThreadWebview-" before it
const WEBVIEW_TAB_PREFIX = "mainThreadWebview-"
const INFOVIEW_WAIT_MS = 60_000
const INFOVIEW_POLL_MS = 500

const allTabs = (api) => api.tabGroups.all.flatMap((group) => group.tabs)

async function closeStockWelcome(api) {
  const stock = allTabs(api).filter(isStockWelcome)
  if (stock.length) await api.closeTabs(stock)
}

const showFile = (api, file) => api.showTextDocument(api.fileUri(file), { viewColumn: COLUMN_ONE, preview: false })

// ---- A: the starter project ----

/** The marker's content, or null unless it is complete, of a version and layout known here. */
function parseMarker(text) {
  let marker
  try {
    marker = JSON.parse(text)
  } catch {
    return null
  }
  if (marker?.v !== 1 || marker.layout !== "web-starter" || marker.open !== "index.html") return null
  if (typeof marker.folder !== "string" || !path.isAbsolute(marker.folder) || !Number.isFinite(marker.at)) return null
  return marker
}

/** Renames the marker to its done name, so that it is never read again. False when that cannot be done. */
function claim(markerFile, doneFile) {
  try {
    fs.renameSync(markerFile, doneFile)
    return true
  } catch {
    return false
  }
}

/** The same directory, however it is reached. */
function sameFolder(one, other) {
  try {
    return fs.realpathSync(one) === fs.realpathSync(other)
  } catch {
    return false
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/**
 * Whether the editor still holds exactly what this view opened: two columns in all, a tab that shows the
 * file at index.html's path and no other file alone in column one, and the Preview alone in column two. Only
 * then is the layout ours to change. A tab somebody opened, moved or closed in the meantime is theirs, and so
 * is everything beside it. (The file is known by its path: another showing of that same file, such as a
 * revision of it, counts as the file.)
 */
function stillAsOpened(api, index) {
  // All the editor's columns, of every window, and empty ones too: this view's are two, and both hold a tab.
  const groups = api.tabGroups.all
  if (groups.length !== 2) return false
  const tabsIn = (column) => groups.find((group) => group.viewColumn === column)?.tabs ?? []
  const code = tabsIn(COLUMN_ONE)
  const page = tabsIn(COLUMN_TWO)
  if (code.length !== 1 || page.length !== 1) return false
  const files = tabFiles(code[0].input)
  if (files.length !== 1 || files[0] !== index) return false
  // The Preview's tab: a webview tab of exactly its type (the editor puts WEBVIEW_TAB_PREFIX before a webview's
  // type in its tab list) that shows no file. A custom editor has a type and a file.
  const shown = page[0].input
  return shown?.viewType === WEBVIEW_TAB_PREFIX + PREVIEW_VIEW_TYPE && shown.uri === undefined
}

/**
 * The editor area as the split left it, by the editor's own layout: two groups side by side, neither split
 * again, and of one width to a hundredth. A divider somebody dragged, or a group made large by a double click
 * on its tab, is not that. The sizes may be pixels or shares: only their ratio is used.
 */
function sideBySide(layout) {
  if (layout?.orientation !== 0 || !Array.isArray(layout.groups) || layout.groups.length !== 2) return false
  const sizes = layout.groups.map((group) => (group && !group.groups ? group.size : NaN))
  if (!sizes.every((size) => typeof size === "number" && Number.isFinite(size) && size > 0)) return false
  return Math.max(...sizes) <= Math.min(...sizes) * EVEN_SPLIT
}

/**
 * One column for a window too narrow for two: a new Preview tab in column one, then the first one goes, and
 * its emptied column with it, in one step. Not a moved tab: the editor keeps a tab it opens, but shows a moved
 * one as its column's passing tab, which the next file somebody opens would replace. The new tab is asked for
 * first, so when the editor refuses it the first one stays; it is the same page, opened by the same call that
 * opened the first a moment before. One step, and not "close the first when the new one has loaded": between
 * two steps the window could be changed again, and the second would then act on a layout nobody looked at.
 * The new tab is opened without the keyboard, as another extension's question may be up in front of the window.
 *
 * The Preview's page takes a moment to load, and its width is known only then. So this runs only while the
 * editor area is still exactly what the first view opened: the two tabs, each alone in its column
 * (stillAsOpened), and the columns side by side and of one width (sideBySide), which the tabs' numbers do
 * not show: a Preview dragged below index.html, or into a window of its own, is in a "second" group too. The
 * tabs and the limit on open tabs are looked at again after the editor has answered. With such a limit nothing
 * is done: a tab that is opened could close another.
 */
async function oneColumn(api, panel, index) {
  if (api.tabLimit() || !stillAsOpened(api, index)) return
  const layout = await api.executeCommand("vscode.getEditorLayout")
  if (api.tabLimit() || !sideBySide(layout) || !stillAsOpened(api, index)) return
  openFramedPage(api, "preview", COLUMN_ONE)
  panel.dispose()
}

async function webStarter(api, home) {
  const markerFile = path.join(home, ".oyren", "first-view.json")
  const doneFile = path.join(home, ".oyren", "first-view.done.json")
  let text
  try {
    text = fs.readFileSync(markerFile, "utf8")
  } catch {
    return false // no marker: nothing was asked for
  }
  const marker = parseMarker(text)
  const age = marker && api.now() / 1000 - marker.at
  if (!marker || age >= MARKER_MAX_AGE_S || age < -MARKER_MAX_AHEAD_S) {
    claim(markerFile, doneFile) // malformed or stale: set aside
    return false
  }
  const folder = api.folder()
  if (!folder) return false // the window it names may still open
  if (!sameFolder(folder, marker.folder)) {
    claim(markerFile, doneFile)
    return false
  }
  const index = path.join(folder, "index.html")
  if (!isFile(index) || !allTabs(api).every(isStockWelcome)) return false
  if (!claim(markerFile, doneFile)) return false
  await closeStockWelcome(api)
  await showFile(api, index)
  openFramedPage(api, "preview", COLUMN_TWO, {
    onWidth: (panel, width) => {
      if (width >= PREVIEW_MIN_WIDTH) return
      oneColumn(api, panel, index).catch((err) => {
        console.error(`oyren-welcome: the narrow window keeps its two columns: ${err && err.message}`)
      })
    },
  })
  return true
}

// ---- B: the new Lean Codespace ----

/**
 * The built-in Lean starter's Basic.lean when it holds the health check and the view was not shown before,
 * else null. Which window is the starter is the Lean starter extension's own test: no repository,
 * ~/workspace/lean, no links. The cheap questions come first: the folder, the done file, the file's length.
 * Only a file of exactly the health check's length is read.
 */
function healthCheckFile(folder, env, home, doneFile) {
  if (!folder || env.REPO_FULL_NAME || env.REPO_FULL_NAMES) return null
  const root = path.join(env.OYREN_WORKSPACE_DIR || path.join(home, "workspace"), "lean")
  const proof = path.join(root, "LeanProject", "Basic.lean")
  try {
    if (fs.realpathSync(folder) !== fs.realpathSync(root)) return null
    if (entryAt(doneFile)) return null
    if (fs.lstatSync(root).isSymbolicLink() || fs.lstatSync(path.dirname(proof)).isSymbolicLink()) return null
    const found = fs.lstatSync(proof)
    if (!found.isFile() || found.size !== HEALTH_CHECK_BYTES) return null
    const digest = crypto.createHash("sha256").update(fs.readFileSync(proof)).digest("hex")
    return digest === HEALTH_CHECK_SHA256 ? proof : null
  } catch {
    return null
  }
}

/** Whether anything stands at `file`: a file, a folder, or a link, also one that leads nowhere. Unsure counts as yes. */
function entryAt(file) {
  try {
    fs.lstatSync(file)
    return true
  } catch (err) {
    return err?.code !== "ENOENT"
  }
}

/** Every file a tab shows: its own, both sides of a diff, each part of a merge, each diff of a list of them. */
function tabFiles(input) {
  if (!input) return []
  const diffs = Array.isArray(input.textDiffs) ? input.textDiffs.flatMap((diff) => [diff?.original, diff?.modified]) : []
  return [input.uri, input.inputBoxUri, input.original, input.modified, input.base, input.input1, input.input2, input.result, ...diffs]
    .filter((uri) => typeof uri?.fsPath === "string")
    .map((uri) => uri.fsPath)
}

/**
 * A tab that shows a file other than `proof`, alone or beside it: somebody chose to look at something else.
 * A list of diffs always counts: the editor does not name the files of its added and deleted entries.
 */
function otherFileTab(api, proof) {
  return allTabs(api).some((tab) => {
    const { input } = tab
    // A tab the editor says nothing about (the settings as JSON beside their page, for one) is somebody's own
    // too, unless it is the editor's own welcome.
    if (!input) return !isStockWelcome(tab)
    return Array.isArray(input.textDiffs) || tabFiles(input).some((file) => file !== proof)
  })
}

function infoviewColumn(api) {
  const holds = (tab) => String(tab.input?.viewType).endsWith(INFOVIEW_VIEW_TYPE)
  return api.tabGroups.all.find((group) => group.tabs.some(holds))?.viewColumn ?? null
}

/**
 * Asks for the Infoview with the command the Lean card uses until its tab is there; null when none came
 * within a minute, and null as soon as a tab on another file is open, after which it asks no more. The
 * command is not registered until the Lean extension has loaded Lean, and it resolves before the tab
 * exists, so the tab is what is waited for. One ask at a time, and a column is taken only when no ask is
 * out: none may land after our page. When the minute is over the answer is null, whatever is there.
 */
async function waitForInfoview(api, proof) {
  const deadline = api.now() + INFOVIEW_WAIT_MS
  let asking = false
  const ask = async () => {
    asking = true
    try {
      await api.executeCommand("lean4.displayGoal")
    } catch {
      // not registered yet
    } finally {
      asking = false
    }
  }
  for (;;) {
    if (api.now() >= deadline || otherFileTab(api, proof)) return null
    const column = infoviewColumn(api)
    if (column !== null && !asking) return column
    if (column === null && !asking) void ask()
    await api.sleep(INFOVIEW_POLL_MS)
  }
}

async function leanStart(api, home, env) {
  const doneFile = path.join(home, ".oyren", "lean-start.done")
  const proof = healthCheckFile(api.folder(), env, home, doneFile)
  if (!proof || otherFileTab(api, proof) || !api.hasExtension(LEAN_EXTENSION)) return false
  await showFile(api, proof)
  const column = await waitForInfoview(api, proof)
  // Loading Lean takes a while, and a file opened in the meantime is what the person wants to see.
  if (column === null || otherFileTab(api, proof)) return false
  // The record first, as the starter's marker is claimed first: a page that cannot be recorded would be
  // shown again at every start, so without the record there is no page.
  if (!recordShown(doneFile, Math.floor(api.now() / 1000))) return false
  await closeStockWelcome(api)
  openFramedPage(api, "startHere", column === COLUMN_ONE ? COLUMN_TWO : column)
  // In a real editor the keyboard goes to the new page although it is opened without it (seen in a trial):
  // the cursor belongs in the proof.
  await showFile(api, proof)
  return true
}

/** Writes the done file; false when it cannot. Only ever a new file ("wx"): never through a link, never over what is there. */
function recordShown(doneFile, seconds) {
  try {
    fs.mkdirSync(path.dirname(doneFile), { recursive: true })
    fs.writeFileSync(doneFile, `${JSON.stringify({ v: 1, at: seconds })}\n`, { flag: "wx" })
    return true
  } catch (err) {
    // Something already there says "shown before" and needs no line. Anything else is why the page is missing.
    if (err?.code !== "EEXIST") {
      console.error(`oyren-welcome: no Start here page, its showing cannot be recorded: ${err && err.message}`)
    }
    return false
  }
}

/** True when a first view was arranged, which takes the welcome page's place. */
async function firstView(api, { home = os.homedir(), env = process.env } = {}) {
  return (await webStarter(api, home)) || leanStart(api, home, env)
}

module.exports = { firstView, HEALTH_CHECK_SHA256, HEALTH_CHECK_BYTES }
