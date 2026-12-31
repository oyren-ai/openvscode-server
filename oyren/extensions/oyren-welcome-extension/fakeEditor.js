// For the tests: the slice of the editor that the start and the first views use (startup.js apiFrom),
// faked. Its tab model grows with showTextDocument and createPanel and shrinks with closeTabs, every
// call is logged in order, and its clock moves only when something sleeps. A panel can be moved to another
// column, as the editor's own (reveal); a column left empty goes, as the editor closes it.
const path = require("path")

const fileUri = (file) => ({ scheme: "file", fsPath: file, path: file })

function fakePanel(viewType) {
  const handlers = []
  return {
    viewType,
    iconPath: undefined,
    disposed: false,
    webview: { html: "", options: undefined, onDidReceiveMessage: (handler) => void handlers.push(handler) },
    /** What the page's script posts. */
    receive: (message) => handlers.forEach((handler) => handler(message)),
    dispose() { this.disposed = true },
  }
}

function fakeEditor({ folder = null, tabs = [], extensions = [], commands = {} } = {}) {
  const calls = []
  const panels = []
  const serializers = new Map()
  const groups = [{ viewColumn: 1, tabs: [...tabs] }]
  const latches = new Map()
  let clock = Date.UTC(2027, 0, 1)

  const addTab = (viewColumn, tab) => {
    let group = groups.find((candidate) => candidate.viewColumn === viewColumn)
    if (!group) groups.push((group = { viewColumn, tabs: [] }))
    group.tabs.push(tab)
  }

  const api = {
    executeCommand: async (command, ...args) => {
      calls.push([command, ...args])
      if (commands[command]) return commands[command](...args)
    },
    hasExtension: (id) => extensions.includes(id),
    agentChatEnabled: () => false,
    showOnStartup: () => true,
    tabGroups: { get all() { return groups } },
    closeTabs: async (closed) => {
      calls.push(["close", ...closed.map((tab) => tab.label)])
      for (const group of groups) group.tabs = group.tabs.filter((tab) => !closed.includes(tab))
    },
    showTextDocument: async (uri, options) => {
      calls.push(["show", uri.fsPath, options.viewColumn, options.preview])
      const open = groups.some((group) => group.tabs.some((tab) => tab.input?.uri?.fsPath === uri.fsPath))
      if (!open) addTab(options.viewColumn, { label: path.basename(uri.fsPath), input: { uri } })
    },
    workspaceState: { get: (key) => latches.get(key), update: async (key, value) => void latches.set(key, value) },
    folder: () => folder,
    fileUri,
    mediaUri: (name) => fileUri(path.join(__dirname, "media", name)),
    createPanel: (viewType, title, where, options) => {
      calls.push(["panel", title, where.viewColumn, where.preserveFocus])
      const panel = fakePanel(viewType)
      panel.webview.options = options
      panels.push(panel)
      const tab = { label: title, input: { viewType: `mainThreadWebview-${viewType}` } }
      addTab(where.viewColumn, tab)
      panel.reveal = (viewColumn, preserveFocus) => {
        calls.push(["reveal", title, viewColumn, preserveFocus])
        if (panel.disposed) throw new Error("Webview is disposed")
        for (const group of groups) group.tabs = group.tabs.filter((other) => other !== tab)
        for (let at = groups.length - 1; at > 0; at--) if (!groups[at].tabs.length) groups.splice(at, 1)
        addTab(viewColumn, tab)
      }
      return panel
    },
    registerSerializer: (viewType, serializer) => {
      serializers.set(viewType, serializer)
      return { dispose() {} }
    },
    sleep: (ms) => {
      clock += ms
      return new Promise((resolve) => setImmediate(resolve))
    },
    now: () => clock,
  }
  return { api, calls, panels, serializers, addTab }
}

module.exports = { fakeEditor, fakePanel, fileUri }
