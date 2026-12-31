// The first views' own tab: a thin bar with a reload button and an address, over a page in a frame that
// may run scripts and nothing else. The frame has an origin of its own, so the page cannot reach the
// editor or its API, and the policy loads nothing from anywhere. A frame written as srcdoc has no folder
// to load files from, so the page's local stylesheet and script travel inside it, as data: addresses.
const fs = require("fs")
const path = require("path")
const { esc } = require("./page")

// Bounds, so that reading, encoding and scanning a page can never hold up the editor's extensions: a page
// larger than a hand-written index.html is not rendered, and a carried file, and all of them together, are
// capped. What is over a bound stays as written, and the policy keeps it from loading.
const MAX_PAGE_BYTES = 1024 * 1024
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_CARRIED_BYTES = 8 * 1024 * 1024
// An opening tag longer than this is taken for text: it bounds the look ahead in a broken page.
const MAX_TAG_CHARS = 1024
// What may be carried, by the file's own name: a stylesheet for a <link>, a script for a <script>. Nothing
// else in the folder can be pulled into the page, where its script could read it.
const CARRIED = Object.freeze({ link: Object.freeze([".css"]), script: Object.freeze([".js", ".mjs"]) })
const TOO_LARGE = '<!doctype html><meta charset="utf-8"><p style="font: 14px system-ui, sans-serif; padding: 16px">index.html is larger than 1 MB, so it is not shown here.</p>'

// The frame inherits this policy, so it has to admit what the page runs inline or carries.
const CSP = "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:"

const PAGES = Object.freeze({
  // "browser": a page with no colours of its own is shown on white, as a browser shows it.
  preview: Object.freeze({ viewType: "oyren.firstView.preview", title: "Preview", address: "index.html", frameClass: "browser" }),
  // The clipboard is for the Copy buttons of the extension's own page; a workspace's page does not get it.
  startHere: Object.freeze({ viewType: "oyren.firstView.startHere", title: "Start here", address: "start page", allow: "clipboard-write" }),
})

const options = () => ({ enableScripts: true, enableForms: false, enableCommandUris: false, localResourceRoots: [] })

const STYLE = `
html, body { height: 100%; margin: 0; padding: 0; }
body { display: flex; flex-direction: column; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
header { display: flex; flex: none; align-items: center; gap: 8px; padding: 4px 8px; border-bottom: 1px solid var(--vscode-editorGroup-border, transparent); }
button { display: grid; place-items: center; flex: none; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--vscode-icon-foreground); cursor: pointer; }
button:hover { background: var(--vscode-toolbar-hoverBackground); }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.address { display: flex; flex: 1; min-width: 0; align-items: center; gap: 6px; height: 24px; padding: 0 8px; border: 1px solid var(--vscode-input-border, var(--vscode-editorGroup-border, transparent)); border-radius: 4px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); }
.address span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
svg { flex: none; width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.2; }
iframe { flex: 1; width: 100%; min-height: 0; border: 0; }
.browser { background: #fff; }
`

const RELOAD_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.89M12.5 1.5v3h-3"/></svg>'
const GLOBE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><ellipse cx="8" cy="8" rx="2.75" ry="6"/><path d="M2 8h12"/></svg>'

/** The tab's document. `render` differs each time: the editor ignores HTML it already shows. */
function renderFramedPage({ title, address, page, allow, frameClass, render }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}</style></head>
<body data-render="${render}">
<header><button type="button" id="reload" title="Reload" aria-label="Reload">${RELOAD_ICON}</button><div class="address">${GLOBE_ICON}<span>${esc(address)}</span></div></header>
<iframe sandbox="allow-scripts"${allow ? ` allow="${allow}"` : ""}${frameClass ? ` class="${frameClass}"` : ""} title="${esc(address)}" srcdoc="${esc(page)}"></iframe>
<script>const vscode = acquireVsCodeApi()
document.getElementById("reload").addEventListener("click", () => vscode.postMessage({ type: "reload" }))</script>
</body></html>`
}

const ATTRIBUTE = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g

/** A relative reference's file path, without query and fragment; null when it has a scheme or starts at a root. */
function localPath(href) {
  const value = href.trim()
  if (/^([a-z][a-z0-9+.-]*:|[\\/])/i.test(value)) return null
  try {
    return decodeURIComponent(value.split(/[?#]/)[0]) || null
  } catch {
    return null
  }
}

/** No folder or file on the way starts with a dot, and the file's name ends as one of `endings`. */
function carriable(inside, endings) {
  if (inside.split(path.sep).some((part) => part.startsWith("."))) return false
  return endings.includes(path.extname(inside).toLowerCase())
}

/**
 * The bytes of a file inside `folder`, links followed; null when it is missing, not a file, outside, larger
 * than `limit`, or, where `endings` is given, not a file that may be carried. The name that decides is the
 * file's own, after links: a link called style.css to a file of another kind is not carried either.
 */
function readInside(folder, relative, limit, endings) {
  try {
    const root = fs.realpathSync(folder)
    const file = fs.realpathSync(path.resolve(root, relative))
    if (!file.startsWith(root + path.sep)) return null
    if (endings && !carriable(path.relative(root, file), endings)) return null
    const found = fs.statSync(file)
    if (!found.isFile() || found.size > limit) return null
    const bytes = fs.readFileSync(file)
    return bytes.length > limit ? null : bytes
  } catch {
    return null
  }
}

function inlineTag(tag, name, folder, budget) {
  const attributes = new Map()
  const start = name.length + 1
  for (const found of tag.slice(start).matchAll(ATTRIBUTE)) {
    const key = found[1].toLowerCase()
    const value = found[2] ?? found[3] ?? found[4] ?? ""
    if (!attributes.has(key)) attributes.set(key, { value, from: start + found.index, length: found[0].length })
  }
  const link = name.toLowerCase() === "link"
  const rel = (attributes.get("rel")?.value ?? "").toLowerCase().split(/\s+/)
  if (link && (!rel.includes("stylesheet") || rel.includes("alternate"))) return tag
  const key = link ? "href" : "src"
  const reference = attributes.get(key)
  const relative = reference && localPath(reference.value)
  const bytes = relative && readInside(folder, relative, Math.min(MAX_FILE_BYTES, budget.left), CARRIED[link ? "link" : "script"])
  if (!bytes) return tag
  budget.left -= bytes.length
  const type = link ? "text/css" : "text/javascript"
  const address = `data:${type};charset=utf-8;base64,${bytes.toString("base64")}`
  return `${tag.slice(0, reference.from)}${key}="${address}"${tag.slice(reference.from + reference.length)}`
}

/**
 * `html` with its local stylesheets and scripts carried inside it. Only the address in the tag changes,
 * so defer, module and media keep their meaning. Anything remote, missing or outside the folder stays as
 * written, and the policy keeps it from loading.
 */
function inlineLocal(html, folder) {
  const budget = { left: MAX_CARRIED_BYTES }
  let out = ""
  let at = 0
  // One pass, each character looked at a bounded number of times, whatever the page holds.
  for (;;) {
    const open = html.indexOf("<", at)
    if (open === -1) break
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4)
      if (end === -1) break // the rest is one comment
      at = copyTo(end + 3)
    } else if (isTag(html, open, "style")) {
      const end = indexOfClosing(html, "style", open)
      if (end === -1) break // the rest is this style's text
      at = copyTo(end)
    } else if (isTag(html, open, "script") || isTag(html, open, "link")) {
      const name = isTag(html, open, "link") ? "link" : "script"
      const end = tagEnd(html, open)
      if (end === -1) {
        at = copyTo(open + 1) // no end in reach: only text
        continue
      }
      out += html.slice(at, open) + inlineTag(html.slice(open, end), name, folder, budget)
      at = end
      if (name === "script") {
        const close = indexOfClosing(html, "script", at)
        if (close === -1) break // the rest is this script's text
        at = copyTo(close)
      }
    } else {
      at = copyTo(open + 1)
    }
  }
  return out + html.slice(at)

  function copyTo(end) {
    out += html.slice(at, end)
    return end
  }
}

/** `<name` at `open`, the name ending there: <script-loader> is another element. */
function isTag(html, open, name) {
  if (html.substr(open + 1, name.length).toLowerCase() !== name) return false
  return /[\s/>]/.test(html.charAt(open + 1 + name.length))
}

/** Just past the ">" that ends the tag opening at `open` (a quoted value may hold ">"), or -1 when none is in reach. */
function tagEnd(html, open) {
  const limit = Math.min(html.length, open + MAX_TAG_CHARS)
  let quote = ""
  for (let i = open; i < limit; i += 1) {
    const char = html[i]
    if (quote) {
      if (char === quote) quote = ""
    } else if (char === '"' || char === "'") quote = char
    else if (char === ">") return i + 1
  }
  return -1
}

/** Where the next `</name` starts at or after `from`, in any case of letters; -1 when there is none. */
function indexOfClosing(html, name, from) {
  const closing = new RegExp(`</${name}`, "gi")
  closing.lastIndex = from
  const found = closing.exec(html)
  return found ? found.index : -1
}

/** The folder's index.html as it is now, or an empty page. */
function previewPage(folder) {
  if (folder && tooLarge(folder)) return TOO_LARGE
  const index = folder ? readInside(folder, "index.html", MAX_PAGE_BYTES) : null
  if (!index) return ""
  const html = index.toString("utf8")
  return inlineLocal(html.charCodeAt(0) === 0xfeff ? html.slice(1) : html, folder)
}

/** An index.html that is there, inside the folder, and over the page's bound. */
function tooLarge(folder) {
  try {
    const root = fs.realpathSync(folder)
    const file = fs.realpathSync(path.join(root, "index.html"))
    return file.startsWith(root + path.sep) && fs.statSync(file).size > MAX_PAGE_BYTES
  } catch {
    return false
  }
}

const startHerePage = () => fs.readFileSync(path.join(__dirname, "media", "start-here.html"), "utf8")

/** Gives a panel, new or restored, its page, and reads the files again when the page asks for a reload. */
function adopt(api, panel, kind) {
  let renders = 0
  const render = () => {
    const page = kind === "preview" ? previewPage(api.folder()) : startHerePage()
    renders += 1
    panel.webview.html = renderFramedPage({ ...PAGES[kind], page, render: renders })
  }
  panel.iconPath = { light: api.mediaUri("globe-light.svg"), dark: api.mediaUri("globe-dark.svg") }
  panel.webview.options = options()
  panel.webview.onDidReceiveMessage((message) => {
    if (message?.type !== "reload") return
    try {
      render()
    } catch (err) {
      console.error(`oyren-welcome: reload failed: ${err && err.message}`)
    }
  })
  render()
}

/** Shows the page `kind` ("preview" or "startHere") in a new tab in `column`, leaving the focus alone. */
function openFramedPage(api, kind, column) {
  const { viewType, title } = PAGES[kind]
  const panel = api.createPanel(viewType, title, { viewColumn: column, preserveFocus: true }, options())
  try {
    adopt(api, panel, kind)
  } catch (err) {
    panel.dispose()
    throw err
  }
}

/** Brings these tabs back after a window reload. The extension activates on "*", so it is there to do it. */
function restoreFramedPages(api) {
  return Object.entries(PAGES).flatMap(([kind, { viewType }]) => {
    const deserializeWebviewPanel = async (panel) => {
      try {
        adopt(api, panel, kind)
      } catch (err) {
        console.error(`oyren-welcome: cannot restore the ${kind} tab: ${err && err.message}`)
        panel.dispose()
      }
    }
    try {
      return [api.registerSerializer(viewType, { deserializeWebviewPanel })]
    } catch (err) {
      console.error(`oyren-welcome: cannot register the ${kind} tab: ${err && err.message}`)
      return []
    }
  })
}

module.exports = { renderFramedPage, inlineLocal, openFramedPage, restoreFramedPages, MAX_PAGE_BYTES, MAX_FILE_BYTES, MAX_CARRIED_BYTES }
