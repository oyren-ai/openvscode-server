// The two first views (firstView.js), through the editor's start (startup.js): a new starter project gets
// index.html beside its Preview; a new Lean Codespace gets Basic.lean, the Infoview, and the "Start here"
// page in front of it. Each view needs every one of its conditions; otherwise, and on any error, the
// start is today's. Real files in a temporary home; the editor is faked (fakeEditor.js).
const { test } = require("node:test")
const assert = require("node:assert/strict")
const crypto = require("crypto")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { runStartup } = require("./startup")
const { firstView, HEALTH_CHECK_SHA256, HEALTH_CHECK_BYTES } = require("./firstView")
const { fakeEditor, fileUri } = require("./fakeEditor")

const HEALTH_CHECK = [
  "/- Health check. No red marks",
  "   means Lean and Mathlib work. -/",
  "import Mathlib.Tactic",
  "",
  "-- even + even is even",
  "theorem even_add_even {m n : ℕ}",
  "    (hm : Even m) (hn : Even n) :",
  "    Even (m + n) := by",
  "  obtain ⟨a, rfl⟩ := hm",
  "  obtain ⟨b, rfl⟩ := hn",
  "  exact ⟨a + b, by ring⟩",
  "",
  "example : 2 + 2 = 4 := by norm_num",
  "",
].join("\n")

const STOCK = { label: "Walkthrough: Setup VS Code Web", input: undefined }
const userTab = (file = "/elsewhere/README.md") => ({ label: path.basename(file), input: { uri: fileUri(file) } })

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "first-view-")))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const welcome = (editor) => async () => void editor.calls.push(["open welcome"])
const startWith = (editor, options) => runStartup(editor.api, welcome(editor), (api) => firstView(api, options))

/** The calls of today's start, with no first view, on a fresh editor with the same tabs. */
async function todays(options = {}) {
  const editor = fakeEditor(options)
  await runStartup(editor.api, welcome(editor))
  return editor.calls
}

// ---- A: the starter project ----

/** A temporary home with a workspace, an index.html and a marker written `age` seconds ago. */
function starter(t, { marker = {}, text, age = 30, index = true, tabs = [], folder } = {}) {
  const home = tempDir(t)
  const workspace = path.join(home, "workspace")
  const markerFile = path.join(home, ".oyren", "first-view.json")
  const done = path.join(home, ".oyren", "first-view.done.json")
  fs.mkdirSync(path.dirname(markerFile))
  fs.mkdirSync(workspace)
  if (index) fs.writeFileSync(path.join(workspace, "index.html"), "<h1>Build something great.</h1>")
  const editor = fakeEditor({ folder: folder === undefined ? workspace : folder, tabs })
  const at = editor.api.now() / 1000 - age
  const content = { v: 1, layout: "web-starter", folder: workspace, open: "index.html", at, ...marker }
  if (text !== null) fs.writeFileSync(markerFile, text ?? JSON.stringify(content))
  return { home, workspace, markerFile, done, editor, start: () => startWith(editor, { home, env: {} }) }
}

test("a fresh marker: claimed first, then index.html in column one and the Preview in column two, no welcome page", async (t) => {
  const { workspace, markerFile, done, editor, start } = starter(t, { tabs: [STOCK] })
  const claimedBeforeTheLayout = []
  const show = editor.api.showTextDocument
  editor.api.showTextDocument = (...args) => {
    claimedBeforeTheLayout.push(!fs.existsSync(markerFile) && fs.existsSync(done))
    return show(...args)
  }
  await start()
  assert.deepEqual(editor.calls.slice(1), [
    ["close", STOCK.label],
    ["show", path.join(workspace, "index.html"), 1, false],
    ["panel", "Preview", 2, true],
  ])
  assert.deepEqual(claimedBeforeTheLayout, [true])
  assert.match(editor.panels[0].webview.html, /Build something great\./)
})

const layout = (editor) => editor.api.tabGroups.all.map((group) => [group.viewColumn, group.tabs.map((tab) => tab.label)])
/** What the Preview's own tab reports once it is there, and then everything that report starts. */
async function report(panel, width) {
  panel.receive({ type: "width", value: width })
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve))
}
const LAYOUT = "vscode.getEditorLayout"

test("in a narrow window the Preview is opened anew in the code's column, in front of index.html, without the keyboard, and the first one goes", async (t) => {
  const { editor, start } = starter(t, { tabs: [STOCK] })
  await start()
  const before = editor.calls.length
  // What the Preview's own tab reports once it is there: 220 px is what a tile beside the chat leaves each of two columns.
  await report(editor.panels[0], 220)
  // A new tab (the editor keeps a tab it opens; one it moves is its column's passing tab, which the next file would replace).
  // The editor is asked how its columns stand; only then is the new tab opened, and the first one closed in the same step.
  assert.deepEqual(editor.calls.slice(before), [[LAYOUT], ["panel", "Preview", 1, true]])
  assert.deepEqual(layout(editor), [[1, ["index.html", "Preview"]]])
  assert.equal(editor.panels[0].disposed, true)
  assert.equal(editor.panels[1].disposed, false)
  assert.match(editor.panels[1].webview.html, /Build something great\./)
})

test("with room for two columns they stay, at exactly the least width too", async (t) => {
  for (const width of [320, 412, 832]) {
    const { editor, start } = starter(t, { tabs: [STOCK] })
    await start()
    const before = editor.calls.length
    await report(editor.panels[0], width)
    assert.deepEqual(editor.calls.slice(before), [], String(width))
    assert.deepEqual(layout(editor), [[1, ["index.html"]], [2, ["Preview"]]], String(width))
    assert.equal(editor.panels.length, 1, String(width))
  }
})

test("the window's width is asked once: a later report, as after a reload in a tab made narrow by hand, changes nothing", async (t) => {
  const { editor, start } = starter(t, { tabs: [STOCK] })
  await start()
  await report(editor.panels[0], 640)
  const before = editor.calls.length
  editor.panels[0].receive({ type: "reload" })
  await report(editor.panels[0], 200)
  assert.deepEqual(editor.calls.slice(before), [])
  assert.equal(editor.panels.length, 1)
  assert.equal(editor.panels[0].disposed, false)
})

test("after the change a report from the new tab, its first or one after a reload, changes nothing", async (t) => {
  const { editor, start } = starter(t, { tabs: [STOCK] })
  await start()
  await report(editor.panels[0], 220)
  const before = editor.calls.length
  await report(editor.panels[1], 200)
  editor.panels[1].receive({ type: "reload" })
  await report(editor.panels[1], 200)
  assert.deepEqual(editor.calls.slice(before), [])
  assert.deepEqual(layout(editor), [[1, ["index.html", "Preview"]]])
  assert.equal(editor.panels.length, 2)
  assert.equal(editor.panels[1].disposed, false)
})

// Only a layout that is still exactly what this view opened is changed: whatever somebody did meanwhile is theirs.
test("a file somebody opened before the report keeps everything where it is, in either column", async (t) => {
  for (const column of [1, 2]) {
    const { editor, start } = starter(t, { tabs: [STOCK] })
    await start()
    await editor.api.showTextDocument(fileUri("/elsewhere/notes.md"), { viewColumn: column, preview: true })
    const before = editor.calls.length
    const tabs = layout(editor)
    await report(editor.panels[0], 220)
    assert.deepEqual(editor.calls.slice(before), [], `column ${column}`)
    assert.deepEqual(layout(editor), tabs, `column ${column}`)
    assert.equal(editor.panels[0].disposed, false, `column ${column}`)
    assert.equal(editor.panels.length, 1, `column ${column}`)
  }
})

test("with index.html closed, or the Preview closed or in another column, before the report nothing is opened or closed", async (t) => {
  const closeIndex = async (editor) => editor.api.closeTabs(editor.api.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => tab.label === "index.html"))
  const closePreview = async (editor) => editor.panels[0].dispose()
  const thirdColumn = async (editor) => {
    const [preview] = editor.api.tabGroups.all.find((group) => group.viewColumn === 2).tabs
    await editor.api.closeTabs([preview])
    editor.addTab(3, preview)
  }
  for (const [name, change] of Object.entries({ closeIndex, closePreview, thirdColumn })) {
    const { editor, start } = starter(t, { tabs: [STOCK] })
    await start()
    await change(editor)
    const before = editor.calls.length
    const tabs = layout(editor)
    await report(editor.panels[0], 220)
    assert.deepEqual(editor.calls.slice(before), [], name)
    assert.deepEqual(layout(editor), tabs, name)
    assert.equal(editor.panels.length, 1, name)
  }
})

// Each part of "exactly what this view opened" on its own, with the other two as they were.
test("a third column, another file or a diff alone in column one, another tab or a lookalike of the Preview alone in column two: each keeps everything where it is", async (t) => {
  const column = (editor, viewColumn) => editor.api.tabGroups.all.find((group) => group.viewColumn === viewColumn)
  const thirdColumn = async (editor) => editor.addTab(3, userTab("/elsewhere/notes.md"))
  const otherFileInColumnOne = async (editor) => {
    await editor.api.closeTabs(column(editor, 1).tabs)
    editor.addTab(1, userTab("/elsewhere/notes.md"))
  }
  // The panel itself is left open and goes on reporting: only the tab in its column is somebody else's.
  const otherTabInColumnTwo = async (editor) => void column(editor, 2).tabs.splice(0, 1, userTab("/elsewhere/notes.md"))
  // A diff of index.html against itself names no other file, and is still not the tab this view opened.
  const diffAloneInColumnOne = async (editor) => {
    const [code] = column(editor, 1).tabs
    const uri = code.input.uri
    column(editor, 1).tabs.splice(0, 1, { label: "index.html (diff)", input: { original: uri, modified: uri } })
  }
  // Another extension's tab whose type only ends as the Preview's does, or is the Preview's without what the
  // editor puts before a webview's type, or that also shows a file (a custom editor does), is not the Preview.
  const lookalike = (input) => async (editor) => void column(editor, 2).tabs.splice(0, 1, { label: "Preview", input })
  const typeEndsTheSame = lookalike({ viewType: "other.oyren.firstView.preview" })
  const typeWithoutItsPrefix = lookalike({ viewType: "oyren.firstView.preview" })
  const typeWithMoreInFront = lookalike({ viewType: "other-mainThreadWebview-oyren.firstView.preview" })
  const customEditorOfThatType = lookalike({ viewType: "mainThreadWebview-oyren.firstView.preview", uri: fileUri("/elsewhere/page.html") })
  for (const [name, change] of Object.entries({
    thirdColumn, otherFileInColumnOne, otherTabInColumnTwo, diffAloneInColumnOne,
    typeEndsTheSame, typeWithoutItsPrefix, typeWithMoreInFront, customEditorOfThatType,
  })) {
    const { editor, start } = starter(t, { tabs: [STOCK] })
    await start()
    await change(editor)
    const before = editor.calls.length
    const tabs = layout(editor)
    // Two columns of one tab each stand in every case but the third column's: only the named part differs.
    if (name !== "thirdColumn") assert.deepEqual(tabs.map(([, labels]) => labels.length), [1, 1], name)
    await report(editor.panels[0], 220)
    assert.deepEqual(editor.calls.slice(before), [], name)
    assert.deepEqual(layout(editor), tabs, name)
    assert.equal(editor.panels.length, 1, name)
    assert.equal(editor.panels[0].disposed, false, name)
  }
})

test("a new Preview that cannot be opened leaves the first one where it is", async (t) => {
  const logged = []
  t.mock.method(console, "error", (line) => void logged.push(line))
  const { editor, start } = starter(t, { tabs: [STOCK] })
  await start()
  const create = editor.api.createPanel
  const asked = []
  editor.api.createPanel = (viewType, title, where) => {
    asked.push([title, where.viewColumn, where.preserveFocus])
    throw new Error("no panel")
  }
  await assert.doesNotReject(report(editor.panels[0], 220))
  editor.api.createPanel = create
  // The new tab was really asked for, and it is that failure that was logged.
  assert.deepEqual(asked, [["Preview", 1, true]])
  assert.equal(logged.length, 1)
  assert.match(logged[0], /no panel/)
  assert.equal(editor.panels[0].disposed, false)
  assert.deepEqual(layout(editor), [[1, ["index.html"]], [2, ["Preview"]]])
})

// The tabs can stand as they were opened while the columns do not: then the editor's own layout says so.
test("a Preview dragged below index.html or into a window of its own, a column split again or made larger: the columns are not as the split left them, and nothing changes", async (t) => {
  const answers = {
    below: { orientation: 1, groups: [{ size: 0.5 }, { size: 0.5 }] },
    ownWindow: { orientation: 0, groups: [{ size: 1 }] },
    splitAgain: { orientation: 0, groups: [{ size: 0.5 }, { size: 0.5, groups: [{ size: 0.5 }, { size: 0.5 }] }] },
    three: { orientation: 0, groups: [{ size: 0.3 }, { size: 0.3 }, { size: 0.4 }] },
    // A double click on the index.html tab makes its column large and leaves the Preview its least width.
    oneMadeLarge: { orientation: 0, groups: [{ size: 580 }, { size: 220 }] },
    // The same double click in a window that was narrow already.
    oneMadeLargeInANarrowWindow: { orientation: 0, groups: [{ size: 260 }, { size: 220 }] },
    // The divider dragged 20 px.
    dividerDragged: { orientation: 0, groups: [{ size: 350 }, { size: 310 }] },
    justOverAHundredth: { orientation: 0, groups: [{ size: 203 }, { size: 200 }] },
    noSizes: { orientation: 0, groups: [{}, {}] },
    zeroSizes: { orientation: 0, groups: [{ size: 0 }, { size: 0 }] },
    sizesAsText: { orientation: 0, groups: [{ size: "220" }, { size: "220" }] },
    oneSizeMissing: { orientation: 0, groups: [{ size: 220 }, {}] },
    nothing: undefined,
    notALayout: { orientation: 0 },
  }
  for (const [name, answer] of Object.entries(answers)) {
    const { editor, start } = starter(t, { tabs: [STOCK] })
    await start()
    editor.api.executeCommand = async (command) => {
      editor.calls.push([command])
      return answer
    }
    const before = editor.calls.length
    const tabs = layout(editor)
    await report(editor.panels[0], 220)
    assert.deepEqual(editor.calls.slice(before), [[LAYOUT]], name)
    assert.deepEqual(layout(editor), tabs, name)
    assert.equal(editor.panels.length, 1, name)
    assert.equal(editor.panels[0].disposed, false, name)
  }
})

test("the columns' sizes may come in pixels or in shares: two of one width, to a hundredth, are the split as the editor made it", async (t) => {
  for (const sizes of [[220, 220], [0.5, 0.5], [219, 221], [200, 202]]) {
    const { editor, start } = starter(t, { tabs: [STOCK] })
    await start()
    editor.api.executeCommand = async (command) => {
      editor.calls.push([command])
      return { orientation: 0, groups: sizes.map((size) => ({ size })) }
    }
    await report(editor.panels[0], 220)
    assert.deepEqual(layout(editor), [[1, ["index.html", "Preview"]]], String(sizes))
    assert.equal(editor.panels.length, 2, String(sizes))
  }
})

test("a tab somebody opens while the editor is asked for its layout keeps everything where it is", async (t) => {
  const { editor, start } = starter(t, { tabs: [STOCK] })
  await start()
  editor.api.executeCommand = async (command) => {
    editor.calls.push([command])
    editor.addTab(1, userTab("/elsewhere/notes.md"))
    return { orientation: 0, groups: [{ size: 0.5 }, { size: 0.5 }] }
  }
  const before = editor.calls.length
  await report(editor.panels[0], 220)
  assert.deepEqual(editor.calls.slice(before), [[LAYOUT]])
  assert.deepEqual(layout(editor), [[1, ["index.html", "notes.md"]], [2, ["Preview"]]])
  assert.equal(editor.panels.length, 1)
  assert.equal(editor.panels[0].disposed, false)
})

test("a limit on open tabs that is switched on while the editor is asked for its layout keeps the two columns too", async (t) => {
  const { editor, start } = starter(t, { tabs: [STOCK] })
  await start()
  editor.api.executeCommand = async (command) => {
    editor.calls.push([command])
    editor.api.setTabLimit(true)
    return { orientation: 0, groups: [{ size: 220 }, { size: 220 }] }
  }
  const before = editor.calls.length
  await report(editor.panels[0], 220)
  assert.deepEqual(editor.calls.slice(before), [[LAYOUT]])
  assert.deepEqual(layout(editor), [[1, ["index.html"]], [2, ["Preview"]]])
  assert.equal(editor.panels.length, 1)
  assert.equal(editor.panels[0].disposed, false)
})

test("an empty column anywhere, as in a second window beside the Preview, is not this view's two columns", async (t) => {
  // The editor counts the columns of all its windows in one list; its layout answers for the active window only.
  for (const viewColumn of [3, 2]) {
    const { editor, start } = starter(t, { tabs: [STOCK] })
    await start()
    if (viewColumn === 2) {
      // The Preview in a window of its own with an empty column beside it: index.html, the Preview, nothing.
      editor.api.tabGroups.all.push({ viewColumn: 3, tabs: [] })
    } else {
      editor.api.tabGroups.all.splice(1, 0, { viewColumn: 2, tabs: [] })
      editor.api.tabGroups.all[2].viewColumn = 3
      editor.api.tabGroups.all[1].viewColumn = 2
    }
    const before = editor.calls.length
    const tabs = layout(editor)
    await report(editor.panels[0], 220)
    assert.deepEqual(editor.calls.slice(before), [], String(viewColumn))
    assert.deepEqual(layout(editor), tabs, String(viewColumn))
    assert.equal(editor.panels.length, 1, String(viewColumn))
  }
})

test("with a limit on open tabs the two columns stay: a tab that is opened could close another", async (t) => {
  const home = tempDir(t)
  const workspace = path.join(home, "workspace")
  fs.mkdirSync(path.join(home, ".oyren"))
  fs.mkdirSync(workspace)
  fs.writeFileSync(path.join(workspace, "index.html"), "<h1>Build something great.</h1>")
  const editor = fakeEditor({ folder: workspace, tabs: [STOCK], tabLimit: true })
  const at = editor.api.now() / 1000 - 30
  fs.writeFileSync(path.join(home, ".oyren", "first-view.json"), JSON.stringify({ v: 1, layout: "web-starter", folder: workspace, open: "index.html", at }))
  await startWith(editor, { home, env: {} })
  const before = editor.calls.length
  await report(editor.panels[0], 220)
  assert.deepEqual(editor.calls.slice(before), [])
  assert.deepEqual(layout(editor), [[1, ["index.html"]], [2, ["Preview"]]])
  assert.equal(editor.panels.length, 1)
})

test("a layout the editor cannot give is logged, and the two columns stay", async (t) => {
  const logged = []
  t.mock.method(console, "error", (line) => void logged.push(line))
  const { editor, start } = starter(t, { tabs: [STOCK] })
  await start()
  editor.api.executeCommand = async () => { throw new Error("no such command") }
  await assert.doesNotReject(report(editor.panels[0], 220))
  assert.equal(logged.length, 1)
  assert.match(logged[0], /^oyren-welcome: .*no such command/)
  assert.deepEqual(layout(editor), [[1, ["index.html"]], [2, ["Preview"]]])
  assert.equal(editor.panels[0].disposed, false)
})

test("with no marker the start is today's, and nothing is written", async (t) => {
  const { home, editor, start } = starter(t, { text: null })
  await start()
  assert.deepEqual(editor.calls, await todays())
  assert.deepEqual(fs.readdirSync(path.join(home, ".oyren")), [])
})

test("a malformed marker, or one with a version or layout it does not know, is set aside unused", async (t) => {
  const cases = [
    { text: "not json" }, { text: "null" }, { text: "[1]" }, { marker: { v: 2 } }, { marker: { v: "1" } },
    { marker: { layout: "other" } }, { marker: { open: "main.html" } }, { marker: { folder: "." } },
    { marker: { folder: undefined } }, { marker: { at: "1798761600" } }, { marker: { at: undefined } },
  ]
  const cwd = process.cwd()
  t.after(() => process.chdir(cwd))
  for (const options of cases) {
    const { workspace, markerFile, done, editor, start } = starter(t, options)
    const written = fs.readFileSync(markerFile, "utf8")
    process.chdir(workspace) // a relative folder would name this one
    await start()
    assert.deepEqual(editor.calls, await todays(), written)
    assert.ok(!fs.existsSync(markerFile), written)
    assert.equal(fs.readFileSync(done, "utf8"), written)
  }
})

test("a marker 10 minutes old, or more than a minute ahead, is set aside; just inside is used", async (t) => {
  for (const [age, used] of [[599, true], [600, false], [86400, false], [-60, true], [-61, false]]) {
    const { markerFile, done, editor, start } = starter(t, { age })
    await start()
    assert.equal(editor.panels.length, used ? 1 : 0, `age ${age}`)
    if (!used) assert.deepEqual(editor.calls, await todays(), `age ${age}`)
    assert.ok(!fs.existsSync(markerFile) && fs.existsSync(done), `age ${age}`)
  }
})

test("a marker for another folder is set aside, whether or not that folder exists", async (t) => {
  for (const other of [() => "/somewhere/else", (home) => home]) {
    const { home, markerFile, done, editor, start } = starter(t)
    const content = { ...JSON.parse(fs.readFileSync(markerFile, "utf8")), folder: other(home) }
    fs.writeFileSync(markerFile, JSON.stringify(content))
    await start()
    assert.deepEqual(editor.calls, await todays(), content.folder)
    assert.ok(!fs.existsSync(markerFile) && fs.existsSync(done), content.folder)
  }
})

test("a marker that reaches this folder through a link is for this folder", async (t) => {
  const { home, workspace, markerFile, editor, start } = starter(t)
  const link = path.join(home, "link")
  fs.symlinkSync(workspace, link)
  const at = editor.api.now() / 1000
  fs.writeFileSync(markerFile, JSON.stringify({ v: 1, layout: "web-starter", folder: `${link}/`, open: "index.html", at }))
  await start()
  assert.equal(editor.panels.length, 1)
})

test("with no single folder open, the marker is left for the window it names", async (t) => {
  const { markerFile, done, editor, start } = starter(t, { folder: null })
  await start()
  assert.deepEqual(editor.calls, await todays())
  assert.ok(fs.existsSync(markerFile) && !fs.existsSync(done))
})

test("without an index.html file in the folder, nothing happens", async (t) => {
  for (const make of [() => {}, (file) => fs.mkdirSync(file)]) {
    const { workspace, markerFile, editor, start } = starter(t, { index: false })
    make(path.join(workspace, "index.html"))
    await start()
    assert.deepEqual(editor.calls, await todays())
    assert.ok(fs.existsSync(markerFile))
  }
})

test("beside any tab but VS Code's own welcome, nothing happens", async (t) => {
  const restored = { label: "Welcome", input: { viewType: "mainThreadWebview-oyren.welcome" } }
  for (const tabs of [[userTab()], [STOCK, userTab()], [restored]]) {
    const { markerFile, editor, start } = starter(t, { tabs })
    await start()
    assert.deepEqual(editor.calls, await todays({ tabs }))
    assert.ok(fs.existsSync(markerFile))
  }
})

test("a marker that cannot be renamed arranges nothing", async (t) => {
  const { markerFile, done, editor, start } = starter(t)
  fs.mkdirSync(path.join(done, "in-the-way"), { recursive: true })
  await start()
  assert.deepEqual(editor.calls, await todays())
  assert.ok(fs.existsSync(markerFile))
})

test("the marker is used once: the next start is today's", async (t) => {
  const first = starter(t)
  await first.start()
  assert.equal(first.editor.panels.length, 1)
  const next = fakeEditor({ folder: first.workspace })
  await startWith(next, { home: first.home, env: {} })
  assert.deepEqual(next.calls, await todays())
  assert.ok(fs.existsSync(first.done))
})

test("an error anywhere in the new step ends in today's start", async (t) => {
  const breakOnce = (object, key) => {
    const real = object[key]
    object[key] = () => {
      object[key] = real
      throw new Error(`${key} failed`)
    }
  }
  for (const method of ["folder", "now", "showTextDocument", "closeTabs", "createPanel"]) {
    const { editor, start } = starter(t, { tabs: method === "closeTabs" ? [STOCK] : [] })
    breakOnce(editor.api, method)
    await start()
    // With createPanel broken, index.html is already open, and today's start keeps the welcome page away.
    const opened = editor.calls.some(([call]) => call === "open welcome")
    assert.equal(opened, method !== "createPanel", method)
    assert.equal(editor.panels.length, 0, method)
  }
  const { editor, start } = starter(t)
  const tabGroups = editor.api.tabGroups
  let broken = true
  editor.api.tabGroups = {
    get all() {
      if (!broken) return tabGroups.all
      broken = false
      throw new Error("tabs failed")
    },
  }
  await start()
  assert.deepEqual(editor.calls.at(-1), ["open welcome"])
})

// ---- B: the new Lean Codespace ----

const LEAN = "leanprover.lean4"
const INFOVIEW = { label: "Lean InfoView", input: { viewType: "mainThreadWebview-lean4_infoview" } }

/** A temporary home holding the built-in Lean starter; `infoview` is what lean4.displayGoal does. */
function lean(t, options = {}) {
  const { text = HEALTH_CHECK, tabs = [], env = {}, extensions = [LEAN], workspace = "workspace" } = options
  const infoview = options.infoview ?? ((editor) => editor.addTab(2, INFOVIEW))
  const home = tempDir(t)
  const root = path.join(home, workspace, "lean")
  const basic = path.join(root, "LeanProject", "Basic.lean")
  const done = path.join(home, ".oyren", "lean-start.done")
  fs.mkdirSync(path.dirname(basic), { recursive: true })
  if (text !== null) fs.writeFileSync(basic, text)
  let asked = 0
  const commands = { "lean4.displayGoal": () => infoview(editor, ++asked) }
  const editor = fakeEditor({ folder: root, tabs, extensions, commands })
  return { home, root, basic, done, editor, start: () => startWith(editor, { home, env }) }
}

const leanTodays = (options = {}) => todays({ extensions: [LEAN], ...options })
const asked = (editor) => editor.calls.filter(([call]) => call === "lean4.displayGoal").length

test("the gate's constant is the sha256 of the health check's 13 lines", () => {
  assert.equal(HEALTH_CHECK.split("\n").length - 1, 13)
  assert.equal(HEALTH_CHECK_SHA256, crypto.createHash("sha256").update(HEALTH_CHECK).digest("hex"))
})

test("the Start here page walks through the health check's own lines of code", () => {
  const page = fs.readFileSync(path.join(__dirname, "media", "start-here.html"), "utf8")
  const walk = page.match(/<figure class="walk">([^]*?)<\/figure>/)[1]
  const shown = [...walk.matchAll(/<pre><code[^>]*>([^]*?)<\/code><\/pre>/g)]
    .flatMap(([, block]) => block.replace(/<[^>]+>/g, "").split("\n"))
  const code = HEALTH_CHECK.replace(/^\/-[^]*?-\/\n/, "").split("\n").filter((line) => line && !line.startsWith("--"))
  assert.deepEqual(shown, code)
})

test("a new Lean Codespace: Basic.lean, the Infoview, the done file, then Start here in front of the Infoview", async (t) => {
  const { basic, done, editor, start } = lean(t, { tabs: [STOCK] })
  const doneWhenShown = []
  const create = editor.api.createPanel
  editor.api.createPanel = (...args) => {
    doneWhenShown.push(fs.existsSync(done))
    return create(...args)
  }
  await start()
  assert.deepEqual(editor.calls.slice(1), [
    ["show", basic, 1, false],
    ["lean4.displayGoal"],
    ["close", STOCK.label],
    ["panel", "Start here", 2, true],
    ["show", basic, 1, false], // the cursor back in the proof
  ])
  assert.deepEqual(doneWhenShown, [true], "recorded before it is shown")
  assert.ok(fs.existsSync(done))
  assert.match(editor.panels[0].webview.html, /Prove something great\./)
})

test("without any one of its conditions the Lean start is today's, with no page and no done file", async (t) => {
  /** Moves `file` away and leaves a link to it where it was. */
  const linked = (home, file) => {
    fs.renameSync(file, path.join(home, "moved"))
    fs.symlinkSync(path.join(home, "moved"), file)
  }
  const cases = [
    ["another folder", {}, ({ editor, root }) => { editor.api.folder = () => path.dirname(root) }],
    ["a repository", { env: { REPO_FULL_NAME: "owner/repo" } }],
    ["several repositories", { env: { REPO_FULL_NAMES: "owner/a,owner/b" } }],
    ["one byte more in Basic.lean", { text: `${HEALTH_CHECK} ` }],
    ["no Basic.lean", { text: null }],
    ["no Lean extension", { extensions: [] }],
    ["another file open", { tabs: [userTab()] }],
    ["a diff open", { tabs: [{ label: "diff", input: { original: fileUri("/a"), modified: fileUri("/b") } }] }],
    ["a merge open", { tabs: [{ label: "merge", input: { base: fileUri("/a"), input1: fileUri("/b"), input2: fileUri("/c"), result: fileUri("/d") } }] }],
    ["a list of diffs open", { tabs: [{ label: "changes", input: { textDiffs: [{ original: fileUri("/a"), modified: fileUri("/b") }] } }] }],
    ["a list of diffs whose files the editor does not name", { tabs: [{ label: "changes", input: { textDiffs: [] } }] }],
    ["a tab the editor says nothing about", { tabs: [{ label: "settings.json", input: undefined }] }],
    ["Basic.lean is a link", {}, ({ home, basic }) => linked(home, basic)],
    ["LeanProject is a link", {}, ({ home, basic }) => linked(home, path.dirname(basic))],
    ["lean is a link", {}, ({ home, root }) => linked(home, root)],
  ]
  for (const [name, options, arrange] of cases) {
    const run = lean(t, options)
    arrange?.(run)
    await run.start()
    assert.deepEqual(run.editor.calls, await leanTodays({ tabs: options.tabs, extensions: options.extensions ?? [LEAN] }), name)
    assert.ok(!fs.existsSync(run.done), name)
  }
})

test("Basic.lean is read only when it has the health check's length and the view was not shown before", async (t) => {
  const reads = []
  const read = fs.readFileSync
  fs.readFileSync = (file, ...rest) => {
    reads.push(String(file))
    return read(file, ...rest)
  }
  t.after(() => { fs.readFileSync = read })
  assert.equal(Buffer.byteLength(HEALTH_CHECK), HEALTH_CHECK_BYTES)

  const longer = lean(t, { text: `${HEALTH_CHECK}${"x".repeat(1000)}` })
  await longer.start()
  assert.ok(!reads.includes(longer.basic), "another length: not read")

  const shown = lean(t)
  fs.mkdirSync(path.dirname(shown.done), { recursive: true })
  fs.writeFileSync(shown.done, "{}\n")
  await shown.start()
  assert.ok(!reads.includes(shown.basic), "shown before: not read")
  assert.equal(shown.editor.panels.length, 0)

  const other = lean(t, { text: HEALTH_CHECK.replace("norm_num", "norm_nun") })
  await other.start()
  assert.ok(reads.includes(other.basic), "the same length: read")
  assert.equal(other.editor.panels.length, 0)
  assert.ok(!fs.existsSync(other.done))
})

test("a link where the done file goes keeps the page away, and nothing is written through it", async (t) => {
  const { home, done, editor, start } = lean(t)
  const target = path.join(home, "elsewhere.txt")
  fs.mkdirSync(path.dirname(done), { recursive: true })
  fs.symlinkSync(target, done) // leads nowhere
  await start()
  assert.equal(editor.panels.length, 0)
  assert.ok(!fs.existsSync(target))
  assert.ok(fs.lstatSync(done).isSymbolicLink())
})

test("where the showing cannot be recorded there is no page, at this start and at the next", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root writes anywhere")
  const first = lean(t)
  const folder = path.dirname(first.done)
  fs.mkdirSync(folder, { recursive: true })
  fs.chmodSync(folder, 0o500) // can be looked into, cannot be written to
  const said = t.mock.method(console, "error", () => {})
  try {
    await first.start()
    assert.equal(first.editor.panels.length, 0)
    assert.equal(said.mock.callCount(), 1, "one line says why the page is missing")
    assert.match(said.mock.calls[0].arguments[0], /^oyren-welcome: no Start here page, its showing cannot be recorded: /)
    const next = fakeEditor({ folder: first.root, extensions: [LEAN], commands: { "lean4.displayGoal": () => next.addTab(2, INFOVIEW) } })
    await startWith(next, { home: first.home, env: {} })
    assert.equal(next.panels.length, 0)
    assert.ok(!fs.existsSync(first.done))
  } finally {
    fs.chmodSync(folder, 0o700)
  }
})

test("the done file is only ever created: what is there when it is written stays as it is, and no page is shown", async (t) => {
  const { done, editor, start } = lean(t, {
    infoview: (fake) => {
      // Something appears where the done file goes while Lean loads, after the gate has looked.
      fs.mkdirSync(path.dirname(done), { recursive: true })
      fs.writeFileSync(done, "somebody else's\n")
      fake.addTab(2, INFOVIEW)
    },
  })
  const said = t.mock.method(console, "error", () => {})
  await start()
  assert.equal(editor.panels.length, 0)
  assert.equal(fs.readFileSync(done, "utf8"), "somebody else's\n")
  assert.equal(said.mock.callCount(), 0, "something already there needs no line")
})

test("once the page has been shown, the done file keeps it away", async (t) => {
  const first = lean(t)
  await first.start()
  const written = fs.readFileSync(first.done, "utf8")
  const next = fakeEditor({ folder: first.root, extensions: [LEAN] })
  await startWith(next, { home: first.home, env: {} })
  assert.deepEqual(next.calls, await leanTodays())
  assert.equal(fs.readFileSync(first.done, "utf8"), written)
})

test("the workspace is the Lean starter extension's: OYREN_WORKSPACE_DIR when it is set", async (t) => {
  const options = { workspace: "elsewhere", env: {} }
  const { home, editor, start } = lean(t, options)
  options.env.OYREN_WORKSPACE_DIR = path.join(home, "elsewhere")
  await start()
  assert.equal(editor.panels.length, 1)
})

test("a diff of Basic.lean against another file is another file, on either side; against itself it is not", async (t) => {
  const diff = (run, original, modified) => run.editor.addTab(1, { label: "diff", input: { original: fileUri(original), modified: fileUri(modified) } })
  const left = lean(t)
  diff(left, "/elsewhere/Old.lean", left.basic)
  await left.start()
  assert.equal(left.editor.panels.length, 0, "another file on the original side")
  assert.ok(!fs.existsSync(left.done))

  const right = lean(t)
  diff(right, right.basic, "/elsewhere/New.lean")
  await right.start()
  assert.equal(right.editor.panels.length, 0, "another file on the modified side")

  const merge = lean(t)
  merge.editor.addTab(1, { label: "merge", input: { base: fileUri(merge.basic), input1: fileUri(merge.basic), input2: fileUri("/elsewhere/Theirs.lean"), result: fileUri(merge.basic) } })
  await merge.start()
  assert.equal(merge.editor.panels.length, 0, "another file in a merge")

  const second = lean(t)
  diff(second, second.basic, second.basic)
  diff(second, second.basic, "/elsewhere/New.lean")
  await second.start()
  assert.equal(second.editor.panels.length, 0, "another file in a second diff")

  const listed = lean(t)
  listed.editor.addTab(1, { label: "changes", input: { textDiffs: [{ original: fileUri(listed.basic), modified: fileUri(listed.basic) }] } })
  await listed.start()
  assert.equal(listed.editor.panels.length, 0, "a list of diffs, whatever it names")

  const own = lean(t)
  diff(own, own.basic, own.basic)
  await own.start()
  assert.equal(own.editor.panels.length, 1, "Basic.lean against itself")
})

test("a Basic.lean tab the Lean starter extension already opened is not another file", async (t) => {
  const { basic, editor, start } = lean(t)
  editor.addTab(1, { label: "Basic.lean", input: { uri: fileUri(basic) } })
  await start()
  assert.equal(editor.panels.length, 1)
})

test("while Lean is still loading, its command is asked again until the Infoview is there", async (t) => {
  const { editor, done, start } = lean(t, {
    infoview: (fake, attempt) => {
      if (attempt < 4) throw new Error("command 'lean4.displayGoal' not found")
      fake.addTab(2, INFOVIEW)
    },
  })
  await start()
  assert.equal(asked(editor), 4)
  assert.equal(editor.panels.length, 1)
  assert.ok(fs.existsSync(done))
})

/** A few turns of the event loop: as long as the start's loop takes for a few polls. */
const turns = async (count) => {
  for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}

test("the Infoview is asked for once at a time, and the page waits for that ask to end", async (t) => {
  const slow = lean(t, {
    infoview: async (fake) => {
      await turns(5)
      fake.addTab(2, INFOVIEW)
    },
  })
  await slow.start()
  assert.equal(asked(slow.editor), 1)
  assert.equal(slow.editor.panels.length, 1)

  const events = []
  const early = lean(t, {
    infoview: async (fake) => {
      fake.addTab(2, INFOVIEW)
      await turns(5)
      events.push("ask ended")
    },
  })
  const create = early.editor.api.createPanel
  early.editor.api.createPanel = (...args) => {
    events.push("page")
    return create(...args)
  }
  await early.start()
  assert.deepEqual(events, ["ask ended", "page"])
})

test("when no Infoview comes within a minute, the start is today's: no page, no done file", { timeout: 10_000 }, async (t) => {
  for (const infoview of [() => {}, () => new Promise(() => {})]) {
    const { editor, done, start } = lean(t, { infoview })
    const before = editor.api.now()
    await start()
    const waited = editor.api.now() - before
    assert.ok(waited >= 60_000 && waited <= 61_000, `waited ${waited} ms`)
    assert.equal(editor.panels.length, 0)
    assert.ok(!fs.existsSync(done))
    assert.ok(!editor.calls.some(([call]) => call === "open welcome"), "Basic.lean is open, as today")
  }
})

test("when the minute is over, an Infoview whose ask has not ended does not get the page", { timeout: 10_000 }, async (t) => {
  const { editor, done, start } = lean(t, {
    infoview: (fake) => {
      fake.addTab(2, INFOVIEW)
      return new Promise(() => {})
    },
  })
  await start()
  assert.equal(asked(editor), 1)
  assert.equal(editor.panels.length, 0)
  assert.ok(!fs.existsSync(done))
})

test("once another file is open, the Infoview is asked for no more", async (t) => {
  const { editor, done, start } = lean(t, {
    infoview: (fake, attempt) => {
      if (attempt > 1) return fake.addTab(2, INFOVIEW)
      fake.addTab(1, userTab())
      throw new Error("command 'lean4.displayGoal' not found")
    },
  })
  await start()
  assert.equal(asked(editor), 1)
  assert.equal(editor.panels.length, 0)
  assert.ok(!fs.existsSync(done))
})

test("a file opened while Lean was loading keeps the page away", async (t) => {
  const { editor, done, start } = lean(t, {
    infoview: (fake) => {
      fake.addTab(1, userTab())
      fake.addTab(2, INFOVIEW)
    },
  })
  await start()
  assert.equal(editor.panels.length, 0)
  assert.ok(!fs.existsSync(done))
})

test("an Infoview that opened in column one does not get the page on top of Basic.lean", async (t) => {
  const { editor, start } = lean(t, { infoview: (fake) => fake.addTab(1, INFOVIEW) })
  await start()
  assert.deepEqual(editor.calls.at(-2), ["panel", "Start here", 2, true])
})

test("a failure in the Lean start is today's start; where the done file's place cannot be looked at, no page is shown", async (t) => {
  // The record is made before the page: a page that cannot be opened is not tried again at every start.
  const failing = lean(t)
  failing.editor.api.createPanel = () => { throw new Error("no webview") }
  await failing.start()
  assert.ok(fs.existsSync(failing.done))
  assert.ok(!failing.editor.calls.some(([call]) => call === "open welcome"), "Basic.lean is open, as today")

  // With a file where the folder goes, nobody can say that the page was not shown before, and no done file
  // could be written after it: rather no page than one at every start.
  const blocked = lean(t)
  fs.writeFileSync(path.dirname(blocked.done), "a file where the folder goes")
  await blocked.start()
  assert.equal(blocked.editor.panels.length, 0)
  assert.deepEqual(blocked.editor.calls, await leanTodays())
})
