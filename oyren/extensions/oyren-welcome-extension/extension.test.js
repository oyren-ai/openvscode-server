// activate() against a fake vscode: the first view is wired into the start and its tabs are registered
// for a window reload, and a Codespace with no marker gets the welcome page as before.
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
const Module = require("module")
const { fileUri } = require("./fakeEditor")

let calls = []
let folder
const disposable = () => ({ dispose() {} })
const fakePanel = () => ({
  webview: { html: "", options: {}, cspSource: "test:", asWebviewUri: (uri) => uri.fsPath, onDidReceiveMessage: disposable, postMessage: async () => true },
  onDidDispose: disposable,
  reveal() {},
  dispose() {},
})
const fakeVscode = {
  ViewColumn: { One: 1, Two: 2 },
  Uri: { file: fileUri, joinPath: (base, ...parts) => fileUri(path.join(base.fsPath, ...parts)) },
  commands: { registerCommand: disposable, executeCommand: async (command) => void calls.push([command]) },
  extensions: { getExtension: () => undefined },
  workspace: {
    get workspaceFolders() { return [{ uri: fileUri(folder) }] },
    getConfiguration: () => ({ get: (key, fallback) => fallback }),
    onDidChangeConfiguration: disposable,
  },
  window: {
    tabGroups: { all: [{ viewColumn: 1, tabs: [] }] },
    registerWebviewPanelSerializer: (viewType) => (calls.push(["serializer", viewType]), disposable()),
    createWebviewPanel: (viewType, title, where) => (calls.push(["panel", title, where.viewColumn ?? where]), fakePanel()),
    showTextDocument: async (uri, options) => void calls.push(["show", uri.fsPath, options.viewColumn]),
  },
}

const resolve = Module._resolveFilename
Module._resolveFilename = function (request, ...rest) {
  return request === "vscode" ? "vscode" : resolve.call(this, request, ...rest)
}
require.cache.vscode = { id: "vscode", filename: "vscode", loaded: true, exports: fakeVscode }
const { activate } = require("./extension")

/** Runs activate() in a temporary home, and waits for the start's last step: a tab of its own. */
async function start(t, { marker }) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "activate-")))
  const previous = process.env.HOME
  t.after(() => {
    process.env.HOME = previous
    fs.rmSync(home, { recursive: true, force: true })
  })
  process.env.HOME = home
  folder = path.join(home, "workspace")
  fs.mkdirSync(folder)
  fs.mkdirSync(path.join(home, ".oyren"))
  fs.writeFileSync(path.join(folder, "index.html"), "<h1>Hi</h1>")
  if (marker) {
    const content = { v: 1, layout: "web-starter", folder, open: "index.html", at: Date.now() / 1000 }
    fs.writeFileSync(path.join(home, ".oyren", "first-view.json"), JSON.stringify(content))
  }
  calls = []
  activate({ subscriptions: [], extensionUri: fileUri(__dirname), workspaceState: { get: () => undefined, update: async () => {} } })
  for (let turn = 0; turn < 200 && !calls.some(([call]) => call === "panel"); turn += 1) {
    await new Promise((done) => setImmediate(done))
  }
  return { home, calls }
}

const serializers = ["oyren.welcome", "oyren.firstView.preview", "oyren.firstView.startHere"].map((type) => ["serializer", type])

test("with a marker, activate() arranges index.html and its Preview, and opens no welcome page", async (t) => {
  const { home, calls } = await start(t, { marker: true })
  assert.deepEqual(calls, [
    ...serializers,
    ["setContext"],
    ["show", path.join(home, "workspace", "index.html"), 1],
    ["panel", "Preview", 2],
  ])
})

test("without a marker, activate() opens the welcome page as before", async (t) => {
  const { calls } = await start(t, { marker: false })
  assert.deepEqual(calls, [...serializers, ["setContext"], ["panel", "Welcome", 1]])
})
