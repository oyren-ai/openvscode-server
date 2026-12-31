// The first views' own tab (framedPage.js): a bar with reload and an address over a sandboxed frame. The
// Preview is the folder's index.html with its local stylesheet and script carried inside it; "Start
// here" is media/start-here.html. Real files in a temporary folder; the editor is faked.
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { renderFramedPage, inlineLocal, openFramedPage, restoreFramedPages, MAX_PAGE_BYTES, MAX_FILE_BYTES, MAX_CARRIED_BYTES, MAX_TAG_CHARS } = require("./framedPage")
const { fakeEditor, fakePanel } = require("./fakeEditor")

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" }
const unescape = (text) => text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ENTITIES[name])
/** The document the frame shows. */
const framed = (html) => unescape(html.match(/ srcdoc="([^"]*)"/)[1])
/** The frame's own tag, without the document it carries. */
const frameTag = (html) => html.match(/<iframe [^>]*>/)[0].replace(/ srcdoc="[^"]*"/, "")
const data = (type, text) => `data:${type};charset=utf-8;base64,${Buffer.from(text).toString("base64")}`

function folderWith(t, files) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "framed-page-")))
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true })
    fs.writeFileSync(path.join(folder, name), text)
  }
  return folder
}

function opened(kind, folder = null) {
  const editor = fakeEditor({ folder })
  openFramedPage(editor.api, kind, 2)
  return { editor, panel: editor.panels[0] }
}

test("the policy admits the page's inline and carried scripts and styles, and nothing from anywhere else", () => {
  const html = renderFramedPage({ title: "Preview", address: "index.html", page: "", render: 1 })
  const policies = [...html.matchAll(/http-equiv="Content-Security-Policy" content="([^"]*)"/g)].map((found) => found[1])
  assert.deepEqual(policies, ["default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:"])
  for (const later of ["<style>", "<iframe", "<script"]) assert.ok(html.indexOf("Content-Security-Policy") < html.indexOf(later), later)
})

test("the frame may run scripts and nothing else; only Start here may write the clipboard", () => {
  const preview = opened("preview")
  const start = opened("startHere")
  for (const { panel } of [preview, start]) {
    assert.equal(panel.webview.html.match(/<iframe\b/g).length, 1)
    assert.match(frameTag(panel.webview.html), / sandbox="allow-scripts"/)
    assert.ok(!panel.webview.html.includes("allow-same-origin"))
    assert.deepEqual(panel.webview.options, { enableScripts: true, enableForms: false, enableCommandUris: false, localResourceRoots: [] })
  }
  assert.doesNotMatch(frameTag(preview.panel.webview.html), / allow=/)
  assert.match(frameTag(start.panel.webview.html), / allow="clipboard-write"/)
})

test("whatever the page holds stays inside the frame's own document", () => {
  const page = `<p title="a">"></iframe><script>parent.evil()</script>&amp;'</p>`
  const html = renderFramedPage({ title: "Preview", address: "index.html", page, render: 1 })
  assert.equal(html.match(/<iframe\b/g).length, 1)
  assert.equal(html.match(/<script\b/g).length, 1)
  assert.equal(framed(html), page)
})

test("each tab has its name, its address, a globe icon and a reload button that asks for a reload, and says how wide it is", () => {
  for (const [kind, title, address] of [["preview", "Preview", "index.html"], ["startHere", "Start here", "start page"]]) {
    const { editor, panel } = opened(kind)
    assert.deepEqual(editor.calls, [["panel", title, 2, true]])
    assert.match(panel.webview.html, new RegExp(`<span>${address}</span>`))
    assert.match(panel.webview.html, /<button type="button" id="reload" title="Reload" aria-label="Reload">/)
    for (const theme of ["light", "dark"]) assert.ok(fs.existsSync(panel.iconPath[theme].fsPath), theme)

    const posted = []
    const clicks = []
    const script = panel.webview.html.match(/<script>([^]*?)<\/script>/)[1]
    const button = { addEventListener: (event, listener) => event === "click" && clicks.push(listener) }
    new Function("document", "acquireVsCodeApi", script)(
      { getElementById: (id) => (id === "reload" ? button : null), documentElement: { clientWidth: 412 } },
      () => ({ postMessage: (message) => posted.push(message) }),
    )
    // The width first, as soon as the tab is there; the reload only on a click.
    assert.deepEqual(posted, [{ type: "width", value: 412 }])
    clicks.forEach((click) => click())
    assert.deepEqual(posted, [{ type: "width", value: 412 }, { type: "reload" }])
  }
})

test("the Preview is index.html with its local stylesheet and script inside it", (t) => {
  const folder = folderWith(t, {
    "index.html": '<!doctype html><link rel="stylesheet" href="style.css"><h1>Hi</h1><script src="script.js"></script>',
    "style.css": "h1 { color: lime }",
    "script.js": 'document.title = "ran"',
  })
  const { panel } = opened("preview", folder)
  assert.equal(framed(panel.webview.html),
    `<!doctype html><link rel="stylesheet" href="${data("text/css", "h1 { color: lime }")}"><h1>Hi</h1>`
    + `<script src="${data("text/javascript", 'document.title = "ran"')}"></script>`)
})

test("a byte order mark at the head of index.html does not reach the frame", (t) => {
  const folder = folderWith(t, { "index.html": `${String.fromCharCode(0xfeff)}<!doctype html><p>x</p>` })
  assert.equal(framed(opened("preview", folder).panel.webview.html), "<!doctype html><p>x</p>")
})

test("each local reference keeps its tag as written, with the file's bytes in the address", (t) => {
  const folder = folderWith(t, { "style.css": "p{}", "js/app.js": "go()", "my style.css": "i{}" })
  const inline = (html) => inlineLocal(html, folder)
  assert.equal(inline(`<script defer type="module" src='./js/app.js?v=2#top'></script>`),
    `<script defer type="module" src="${data("text/javascript", "go()")}"></script>`)
  assert.equal(inline("<LINK href=my%20style.css REL='Stylesheet' media=print />"),
    `<LINK href="${data("text/css", "i{}")}" REL='Stylesheet' media=print />`)
  assert.equal(inline('<link data-note="a>b" rel="stylesheet" href=" style.css ">'),
    `<link data-note="a>b" rel="stylesheet" href="${data("text/css", "p{}")}">`)
  assert.equal(inline("<script src=js/app.js></script>"), `<script src="${data("text/javascript", "go()")}"></script>`)
})

test("a tag that is only text, in a comment, a script or a style, is left as written", (t) => {
  const folder = folderWith(t, { "x.js": "go()", "x.css": "p{}" })
  const text = [
    `<script>const tag = "<script src='x.js'>"</script>`,
    `<script type="text/plain"><link rel="stylesheet" href="x.css"></script >`,
    `<!-- <script src="x.js"></script> <link rel="stylesheet" href="x.css"> -->`,
    `<STYLE>/* <link rel="stylesheet" href="x.css"> */</STYLE>`,
  ].join("\n")
  assert.equal(inlineLocal(text, folder), text)
  assert.equal(inlineLocal(`${text}\n<script src="x.js"></script>`, folder), `${text}\n<script src="${data("text/javascript", "go()")}"></script>`)
})

test("a remote, root or data address is left as written, and so is a file that is not there", (t) => {
  // The last two are files a remote and a data address would name if they were taken for paths.
  const folder = folderWith(t, { "style.css": "p{}", "sub/other.css": "", "https:/example.com/lib.js": "local", "data:text/javascript,1": "local" })
  for (const tag of [
    '<script src="https://example.com/lib.js"></script>',
    '<script src="//example.com/lib.js"></script>',
    '<script src="data:text/javascript,1"></script>',
    '<link rel="stylesheet" href="/style.css">',
    '<link rel="stylesheet" href="gone.css">',
    '<link rel="stylesheet" href="sub">',
    '<link rel="stylesheet" href="">',
    '<link rel="stylesheet" href="%E0%A4%A.css">',
    '<link rel="stylesheet" href="%00.css">',
    '<link rel="icon" href="style.css">',
    '<link rel="alternate stylesheet" href="style.css">',
    '<a href="style.css">style</a>',
    '<script-loader src="style.css"></script-loader>',
    '<link-card rel="stylesheet" href="style.css"></link-card>',
    "<script>run()</script>",
  ]) assert.equal(inlineLocal(tag, folder), tag)
})

test("a path that leaves the folder is refused, by dots or by a link", (t) => {
  const home = folderWith(t, { "secret.js": "token", "site/inside.js": "ok", "site/js/a.js": "" })
  const folder = path.join(home, "site")
  fs.symlinkSync(path.join(home, "secret.js"), path.join(folder, "linked.js"))
  fs.symlinkSync(home, path.join(folder, "up"))
  for (const src of ["../secret.js", "%2e%2e/secret.js", "js/../../secret.js", "linked.js", "up/secret.js"]) {
    const tag = `<script src="${src}"></script>`
    assert.equal(inlineLocal(tag, folder), tag, src)
  }
  assert.equal(inlineLocal('<script src="js/../inside.js"></script>', folder), `<script src="${data("text/javascript", "ok")}"></script>`)

  fs.symlinkSync(path.join(home, "secret.js"), path.join(folder, "index.html"))
  assert.equal(framed(opened("preview", folder).panel.webview.html), "")
})

test("reload reads the files again, and renders anew even when nothing changed", (t) => {
  const folder = folderWith(t, { "index.html": "<h1>one</h1>" })
  const { panel } = opened("preview", folder)
  fs.writeFileSync(path.join(folder, "index.html"), "<h1>two</h1>")
  panel.receive({ type: "reload" })
  assert.equal(framed(panel.webview.html), "<h1>two</h1>")

  const before = panel.webview.html
  panel.receive({ type: "reload" })
  assert.notEqual(panel.webview.html, before, "the editor ignores the same HTML, so the frame would not restart")
  assert.equal(framed(panel.webview.html), "<h1>two</h1>")

  const settled = panel.webview.html
  for (const other of [undefined, null, "reload", { type: "open" }]) panel.receive(other)
  assert.equal(panel.webview.html, settled)

  fs.rmSync(folder, { recursive: true })
  panel.receive({ type: "reload" })
  assert.equal(framed(panel.webview.html), "")
})

test("an error on reload is logged, not thrown", (t) => {
  const folder = folderWith(t, { "index.html": "<h1>one</h1>" })
  const { editor, panel } = opened("preview", folder)
  editor.api.folder = () => { throw new Error("no folder") }
  panel.receive({ type: "reload" })
  assert.equal(framed(panel.webview.html), "<h1>one</h1>")
})

test("a page that cannot be rendered leaves no empty tab behind", () => {
  const editor = fakeEditor()
  editor.api.folder = () => { throw new Error("no folder") }
  assert.throws(() => openFramedPage(editor.api, "preview", 2), /no folder/)
  assert.ok(editor.panels[0].disposed)
})

test("Start here is the extension's own page, word for word", () => {
  const page = fs.readFileSync(path.join(__dirname, "media", "start-here.html"), "utf8")
  assert.equal(framed(opened("startHere").panel.webview.html), page)
  for (const words of ["Prove something great.", "Check that it works", "What each file is for", "Try next"]) {
    assert.ok(page.includes(words), words)
  }
})

test("after a window reload both tabs come back, read afresh", async (t) => {
  const folder = folderWith(t, { "index.html": "<h1>again</h1>" })
  const editor = fakeEditor({ folder })
  restoreFramedPages(editor.api)
  assert.deepEqual([...editor.serializers.keys()], ["oyren.firstView.preview", "oyren.firstView.startHere"])
  for (const [viewType, words] of [["oyren.firstView.preview", "<h1>again</h1>"], ["oyren.firstView.startHere", "Prove something great."]]) {
    const panel = fakePanel(viewType)
    await editor.serializers.get(viewType).deserializeWebviewPanel(panel)
    assert.ok(framed(panel.webview.html).includes(words), viewType)
    assert.equal(panel.webview.options.enableScripts, true)
  }
})

test("a tab that cannot be restored is closed, and a failed registration stops nothing", async () => {
  const editor = fakeEditor()
  restoreFramedPages(editor.api)
  const panel = fakePanel("oyren.firstView.preview")
  editor.api.folder = () => { throw new Error("no folder") }
  await editor.serializers.get("oyren.firstView.preview").deserializeWebviewPanel(panel)
  assert.ok(panel.disposed)

  const broken = fakeEditor()
  broken.api.registerSerializer = () => { throw new Error("already registered") }
  assert.deepEqual(restoreFramedPages(broken.api), [])
})

// ---- what may be carried, and how much ----

test("only a stylesheet and a script are carried, by the file's own name; a dot name never is", (t) => {
  const folder = folderWith(t, {
    ".env": "SECRET=1",
    "notes.txt": "private notes",
    "data.json": '{"k":1}',
    ".hidden/app.js": "hidden()",
    "style.css": "body{}",
    "app.mjs": "run()",
    "sub/deep.js": "deep()",
  })
  fs.symlinkSync(path.join(folder, ".env"), path.join(folder, "linked.js"))
  const written = [
    '<script src=".env"></script>',
    '<script src="notes.txt"></script>',
    '<link rel="stylesheet" href="data.json">',
    '<script src=".hidden/app.js"></script>',
    '<script src="linked.js"></script>', // a script by name, a dot file by what it is
    '<link rel="stylesheet" href="app.mjs">', // a script's file for a stylesheet
    '<script src="style.css"></script>', // a stylesheet's file for a script
    '<link rel="stylesheet" href="./style.css">',
    '<script type="module" src="sub/../app.mjs"></script>',
    '<script src="sub/deep.js"></script>',
  ]
  const shown = inlineLocal(written.join("\n"), folder).split("\n")
  assert.deepEqual(shown.slice(0, 7), written.slice(0, 7))
  assert.equal(shown[7], `<link rel="stylesheet" href="${data("text/css", "body{}")}">`)
  assert.equal(shown[8], `<script type="module" src="${data("text/javascript", "run()")}"></script>`)
  assert.equal(shown[9], `<script src="${data("text/javascript", "deep()")}"></script>`)
  for (const kept of ["SECRET=1", "private notes", '{"k":1}', "hidden()"]) {
    assert.ok(!shown.join("\n").includes(Buffer.from(kept).toString("base64")), kept)
  }
})

test("a file over its bound is not carried, and all carried files together stay under theirs", (t) => {
  const files = { "big.js": "x".repeat(MAX_FILE_BYTES + 1), "edge.js": "y".repeat(MAX_FILE_BYTES) }
  for (const part of [1, 2, 3, 4]) files[`part${part}.js`] = String(part).repeat(MAX_FILE_BYTES - 1)
  const folder = folderWith(t, files)
  const written = Object.keys(files).map((name) => `<script src="${name}"></script>`)
  const shown = inlineLocal(written.join("\n"), folder).split("\n")
  const carried = shown.map((line) => line.includes("data:text/javascript"))
  // big.js is over a file's bound; edge.js is exactly at it; with three parts the sum is 3 bytes under the
  // bound for all of them, so the fourth part stays as written.
  assert.deepEqual(carried, [false, true, true, true, true, false])
  assert.equal(shown[0], written[0])
  assert.equal(shown[5], written[5])
  assert.equal(MAX_FILE_BYTES + 3 * (MAX_FILE_BYTES - 1), MAX_CARRIED_BYTES - 3)
})

test("a file over its bound is not read at all, and neither is an index.html over its own", (t) => {
  const folder = folderWith(t, { "big.js": "x".repeat(MAX_FILE_BYTES + 1), "ok.js": "run()" })
  const large = folderWith(t, { "index.html": "a".repeat(MAX_PAGE_BYTES + 1) })
  const reads = []
  const read = fs.readFileSync
  fs.readFileSync = (file, ...rest) => {
    reads.push(String(file))
    return read(file, ...rest)
  }
  t.after(() => { fs.readFileSync = read })
  inlineLocal('<script src="big.js"></script><script src="ok.js"></script>', folder)
  opened("preview", large)
  assert.deepEqual(reads.filter((file) => file.startsWith(folder) || file.startsWith(large)), [path.join(folder, "ok.js")])
})

test("an empty comment is a whole comment", (t) => {
  const folder = folderWith(t, { "style.css": "body{}" })
  const sheet = `<link rel="stylesheet" href="${data("text/css", "body{}")}">`
  const link = '<link rel="stylesheet" href="style.css">'
  for (const comment of ["<!-->", "<!--->", "<!---->", "<!-- a -->"]) {
    assert.equal(inlineLocal(`${comment}${link}`, folder), `${comment}${sheet}`, comment)
  }
  assert.equal(inlineLocal(`<!-- never closed ${link}`, folder), `<!-- never closed ${link}`)
})

test("an index.html over 1 MB is not rendered; one of exactly 1 MB is", (t) => {
  const page = (bytes) => `<p>${"a".repeat(bytes - 7)}</p>`
  const over = opened("preview", folderWith(t, { "index.html": page(MAX_PAGE_BYTES + 1) }))
  const told = framed(over.panel.webview.html)
  assert.match(told, /index\.html is larger than 1 MB, so it is not shown here\./)
  assert.ok(told.length < 400)
  const at = opened("preview", folderWith(t, { "index.html": page(MAX_PAGE_BYTES) }))
  assert.equal(framed(at.panel.webview.html), page(MAX_PAGE_BYTES))
})

test("the scan counts everything it looks at", () => {
  const steps = (html) => {
    const work = { steps: 0 }
    inlineLocal(html, "/nowhere", work)
    return work.steps
  }
  // "a<b>c": 1 character passed to the "<", 1 stop, 2 passed to the next ">", 3 of the tag looked at, 1 passed to the end.
  assert.equal(steps("a<b>c"), 1 + 1 + 2 + 3 + 1)
  // "<script>x</script>": 1 stop, 7 passed to ">", 8 of the tag, 1 passed to "</script"; then 1 stop, 8 passed to ">", 9 of the closing tag.
  assert.equal(steps("<script>x</script>"), 1 + 7 + 8 + 1 + 1 + 8 + 9)
  // Text alone is passed once.
  assert.equal(steps("plain text"), 10)
})

test("the scan's work grows with the page, not with its square, whatever the page holds", { timeout: 120_000 }, (t) => {
  const folder = folderWith(t, { "style.css": "body{}" })
  const megabyte = 1024 * 1024 // its own number: the page's bound may move, this proof must not shrink with it
  assert.ok(megabyte <= MAX_PAGE_BYTES)
  // The work is counted, not timed: a clock would make this depend on the machine and on what else it does.
  const scan = (html) => {
    const work = { steps: 0 }
    return { shown: inlineLocal(html, folder, work), steps: work.steps }
  }
  const pieces = ["<link ", '<link "', "<script ", "<script>", "<!--", "<style>", "<", "<a ", "<a>", "</a>", "</a ", '<a">"', '<a title=">" ', '<link rel="stylesheet" href="style.css" ', "</script", "<LINK\n", "<p title='<script>'>", "x"]
  for (const piece of pieces) {
    const quarter = scan(piece.repeat(Math.floor(megabyte / 4 / piece.length)))
    const whole = scan(piece.repeat(Math.floor(megabyte / piece.length)))
    assert.equal(whole.shown, piece.repeat(Math.floor(megabyte / piece.length)), JSON.stringify(piece))
    assert.ok(quarter.steps >= megabyte / 4 - piece.length, `${JSON.stringify(piece)}: every character is counted at least once`)
    // Four times the page is four times the work, give or take the page's end: a tag that opens within the
    // last look ahead of a page has less of the page left to look at, and four quarters have four such ends.
    const ends = 2 * MAX_TAG_CHARS * MAX_TAG_CHARS
    assert.ok(whole.steps <= 4 * quarter.steps + ends, `${JSON.stringify(piece)}: ${quarter.steps} steps for a quarter, ${whole.steps} for the whole`)
    // At most: each character passed twice (to the next "<" and to the next ">"), and a look ahead for each stop.
    assert.ok(whole.steps <= megabyte * (MAX_TAG_CHARS + 3), JSON.stringify(piece))
  }
})

test("a script's and a style's text end only at their own closing tag", (t) => {
  const folder = folderWith(t, { "app.js": "run()", "style.css": "body{}" })
  const script = `<script src="${data("text/javascript", "run()")}"></script>`
  const sheet = `<link rel="stylesheet" href="${data("text/css", "body{}")}">`
  const next = '<script src="app.js"></script>'
  const link = '<link rel="stylesheet" href="style.css">'
  // </script-loader> does not close a script, so the <style> in the string is text, and the script after it is found.
  const inString = "<script>const s = '</script-loader><style>'</script>"
  assert.equal(inlineLocal(`${inString}${next}`, folder), `${inString}${script}`)
  const inStyle = "<style>a::after { content: '</style-sheet><script>' }</style>"
  assert.equal(inlineLocal(`${inStyle}${link}`, folder), `${inStyle}${sheet}`)
  // A no-break space is part of a name to HTML, not its end: "</script\u00a0>" closes nothing.
  const noBreak = "<script>const s = '</script\u00a0><style>'</script>"
  assert.equal(inlineLocal(`${noBreak}${next}`, folder), `${noBreak}${script}`)
  assert.equal(inlineLocal(`<script\u00a0>${link}`, folder), `<script\u00a0>${sheet}`, "<script\\u00a0> is another element")
  // A closing tag may carry white space and a slash, in any case of letters.
  for (const close of ["</SCRIPT >", "</script\n>", "</script/>", "</Script\t>"]) {
    assert.equal(inlineLocal(`<script>a${close}${next}`, folder), `<script>a${close}${script}`, JSON.stringify(close))
  }
  // The style's own opening tag is not where its closing tag is looked for: were it, the "<script>" in the
  // style's text would be taken for a tag, and the link after it lost.
  const titled = `<style title="</style >">a::after { content: "<script>" }</style>`
  assert.equal(inlineLocal(`${titled}${link}`, folder), `${titled}${sheet}`)
  // A closing tag is stepped over whole: what stands in it is not a tag.
  const closed = `<script>a</script x="<style>">`
  assert.equal(inlineLocal(`${closed}${link}`, folder), `${closed}${sheet}`)
  assert.equal(inlineLocal(`<p>a</p title='<script>'>${link}`, folder), `<p>a</p title='<script>'>${sheet}`)
})

test("what stands in another tag's attribute, or in an element that holds only text, is not a tag", (t) => {
  const folder = folderWith(t, { "app.js": "run()", "style.css": "body{}" })
  const sheet = `<link rel="stylesheet" href="${data("text/css", "body{}")}">`
  const link = '<link rel="stylesheet" href="style.css">'
  for (const before of [
    '<p title="<script>">Hi</p>',
    "<input placeholder='<style>'>",
    '<a href="x" data-note="<!-- not a comment">a</a>',
    "<title>How to write <script> tags</title>",
    "<textarea><style>p{}</textarea>",
    "<TEXTAREA><script></TEXTAREA>",
    "<noscript><script src=\"app.js\"></noscript>",
    "1 < 2 and <3 and </p>",
  ]) {
    assert.equal(inlineLocal(`${before}${link}`, folder), `${before}${sheet}`, before)
  }
  // Inside a text element nothing is carried either.
  const inside = '<textarea><link rel="stylesheet" href="style.css"></textarea>'
  assert.equal(inlineLocal(inside, folder), inside)
})

test("a tag with no end in reach is text, and the tags after it are still found", (t) => {
  const folder = folderWith(t, { "style.css": "body{}" })
  const carried = `<link rel="stylesheet" href="${data("text/css", "body{}")}">`
  const long = `<link rel="stylesheet" href="style.css" data-x="${"z".repeat(2000)}">`
  const ok = '<link rel="stylesheet" href="style.css">'
  assert.equal(inlineLocal(`${long}\n${ok}`, folder), `${long}\n${carried}`)
  // An opening tag left open runs on to the next ">", as a browser reads it: one tag, its first address carried.
  const [first, second] = inlineLocal(`<link rel="stylesheet" href="style.css"\n${ok}`, folder).split("\n")
  assert.equal(first, carried.slice(0, -1))
  assert.equal(second, ok)
})

// The tab's width, for the opener that asks (the starter's Preview does, to leave a narrow window one column).
test("the first width a new tab reports goes to its opener, with the panel; later ones do not", () => {
  const editor = fakeEditor()
  const asked = []
  openFramedPage(editor.api, "preview", 2, { onWidth: (panel, width) => asked.push([panel, width]) })
  const [panel] = editor.panels
  panel.receive({ type: "width", value: 220 })
  // A reload renders the page again, and its script reports again: nobody is asked twice.
  panel.receive({ type: "reload" })
  panel.receive({ type: "width", value: 900 })
  assert.deepEqual(asked, [[panel, 220]])
})

test("a width that is not a positive number is not passed on, and uses up the one report", () => {
  for (const value of [0, -5, NaN, Infinity, "220", null, undefined]) {
    const editor = fakeEditor()
    const asked = []
    openFramedPage(editor.api, "preview", 2, { onWidth: (panel, width) => asked.push(width) })
    editor.panels[0].receive({ type: "width", value })
    editor.panels[0].receive({ type: "width", value: 220 })
    assert.deepEqual(asked, [], String(value))
  }
})

test("a tab nobody asks about, and one that came back after a window reload, report to nobody: nothing is opened, moved or closed", async () => {
  const { editor: first, panel } = opened("preview")
  const firstCalls = [...first.calls]
  panel.receive({ type: "width", value: 220 })
  assert.deepEqual(first.calls, firstCalls)
  assert.equal(first.panels.length, 1)
  assert.equal(panel.disposed, false)

  const editor = fakeEditor()
  restoreFramedPages(editor.api)
  const restored = fakePanel("oyren.firstView.preview")
  // Anything the handler could do to the tab is counted: a restored panel must not be touched at all.
  const touched = []
  restored.reveal = (...args) => void touched.push(["reveal", ...args])
  restored.dispose = () => void touched.push(["dispose"])
  await editor.serializers.get("oyren.firstView.preview").deserializeWebviewPanel(restored)
  const html = restored.webview.html
  restored.receive({ type: "width", value: 220 })
  assert.deepEqual(touched, [])
  assert.deepEqual(editor.calls, [])
  assert.equal(editor.panels.length, 0)
  assert.equal(restored.webview.html, html)
})

test("an opener that throws on the width is logged, not thrown", (t) => {
  const logged = []
  t.mock.method(console, "error", (line) => void logged.push(line))
  const editor = fakeEditor()
  openFramedPage(editor.api, "preview", 2, { onWidth: () => { throw new Error("boom") } })
  assert.doesNotThrow(() => editor.panels[0].receive({ type: "width", value: 220 }))
  assert.equal(logged.length, 1)
  assert.match(logged[0], /^oyren-welcome: .*boom/)
})
