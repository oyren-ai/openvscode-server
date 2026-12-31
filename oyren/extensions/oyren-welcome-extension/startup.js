// What the editor does as it starts, in order (owner, 2026-11-27):
//   1. Hide the built-in Chat view, unless the Oyren Agent chat is switched back on.
//   2. On a workspace's first start, open the side bar's default tool: Claude Code, else Codex.
//   3. Arrange a first view where one is due (firstView.js). If it shows one, step 4 is left out;
//      if it has nothing to show, or fails, step 4 runs as if this step were not there.
//   4. Open the welcome page into an empty editor area, unless the user switched that off.
//
// 1 uses the core context key chatSetupHidden. The Chat view's when clause (this fork's
// src/vs/workbench/contrib/chat/browser/chatParticipant.contribution.ts) shows the view unless chat
// setup is hidden or disabled, or shows it anyway while a default participant is registered. Our
// product has no defaultChatAgent, so ChatEntitlementService returns before it binds those keys and
// nothing else writes chatSetupHidden. Setting it through the public setContext command hides the view
// and the chat entry points keyed on it; with the Oyren participant gated off (oyren-agent-extension),
// the view's container (hideIfEmpty) leaves the secondary side bar. The extension activates on "*"
// so this lands as early as the extension host allows; until then the workbench may show the view.
const { SIDE_BAR_DEFAULTS, editorApp } = require("./editorApps")

const CHAT_HIDDEN = "chatSetupHidden"
// The agent extension's switch (oyren-agent-extension/agentChatGate.js; startup.test.js keeps the two
// spellings the same).
const AGENT_CHAT_SECTION = "oyren"
const AGENT_CHAT_KEY = "agentChat.enabled"
const AGENT_CHAT_SETTING = `${AGENT_CHAT_SECTION}.${AGENT_CHAT_KEY}`
// Workspace-scoped: a fresh Codespace defaults once, and a later pick of another tool is kept.
const SIDE_BAR_LATCH = "oyren.welcome.sideBarDefaulted"

/** Run the first step that succeeds; a command that is missing or throws moves on to the next. */
async function runFirst(api, steps) {
  for (const { command, args = [] } of steps) {
    try {
      await api.executeCommand(command, ...args)
      return command
    } catch {
      // not registered on this build or version: try the next step
    }
  }
  return null
}

function hideBuiltInChat(api) {
  return api.executeCommand("setContext", CHAT_HIDDEN, !api.agentChatEnabled())
}

async function defaultSideBar(api) {
  if (api.agentChatEnabled() || api.workspaceState.get(SIDE_BAR_LATCH)) return null
  for (const id of SIDE_BAR_DEFAULTS) {
    const app = editorApp(id)
    if (!api.hasExtension(app.extension)) continue
    if (await runFirst(api, app.run)) {
      await api.workspaceState.update(SIDE_BAR_LATCH, true)
      return id
    }
  }
  return null
}

// The stock Welcome page, or the "Setup VS Code Web" walkthrough it turns into on a fresh browser. The
// web workbench opens it at first paint, before the remote settings that say startupEditor "none"
// have arrived (seen on dev, 2026-11-27: open at 4.7 s, before any extension ran). It has no tab input
// the extension API can name; only English labels are recognised, elsewhere it simply stays open.
const isStockWelcome = (tab) => tab.input === undefined && /^(Welcome|Walkthrough: )/.test(tab.label)

/** Open the page into an empty editor area, replacing the stock Welcome page; the user's own editors win. */
async function openOnStartup(api, openWelcome) {
  if (!api.showOnStartup()) return
  const tabs = api.tabGroups.all.flatMap((group) => group.tabs)
  const stock = tabs.filter(isStockWelcome)
  if (tabs.length > stock.length) return
  if (stock.length) await api.closeTabs(stock)
  await openWelcome()
}

/** `firstView(api)` resolves true when it has shown its own layout. */
async function runStartup(api, openWelcome, firstView = async () => false) {
  await hideBuiltInChat(api)
  await defaultSideBar(api)
  try {
    if (await firstView(api)) return
  } catch (err) {
    console.error(`oyren-welcome: first view failed, starting as usual: ${err && err.message}`)
  }
  await openOnStartup(api, openWelcome)
}

/** The slice of the vscode API the start needs, so the tests can hand in a fake. */
function apiFrom(vscode, context) {
  return {
    executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
    hasExtension: (id) => Boolean(vscode.extensions.getExtension(id)),
    /** Whether the editor limits the number of open tabs: with a limit, a tab that is opened can close another. */
    tabLimit: () => vscode.workspace.getConfiguration("workbench.editor.limit").get("enabled") === true,
    agentChatEnabled: () => vscode.workspace.getConfiguration(AGENT_CHAT_SECTION).get(AGENT_CHAT_KEY, false) === true,
    showOnStartup: () => vscode.workspace.getConfiguration("oyren.welcome").get("showOnStartup", true) !== false,
    tabGroups: vscode.window.tabGroups,
    closeTabs: (tabs) => vscode.window.tabGroups.close(tabs),
    visibleTextEditors: () => vscode.window.visibleTextEditors,
    showTextDocument: (target, options) => vscode.window.showTextDocument(target, options),
    /** The next editor that becomes active and passes `wanted`, or null after `ms`. */
    nextActiveTextEditor: (wanted, ms) => new Promise((resolve) => {
      const done = (editor) => { clearTimeout(timer); subscription.dispose(); resolve(editor) }
      const subscription = vscode.window.onDidChangeActiveTextEditor((editor) => { if (editor && wanted(editor)) done(editor) })
      const timer = setTimeout(() => done(null), ms)
    }),
    workspaceState: context.workspaceState,
    /** The window's one folder, or null. */
    folder: () => {
      const folders = vscode.workspace.workspaceFolders
      return folders?.length === 1 ? folders[0].uri.fsPath : null
    },
    fileUri: (file) => vscode.Uri.file(file),
    mediaUri: (name) => vscode.Uri.joinPath(context.extensionUri, "media", name),
    createPanel: (viewType, title, where, options) => vscode.window.createWebviewPanel(viewType, title, where, options),
    registerSerializer: (viewType, serializer) => vscode.window.registerWebviewPanelSerializer(viewType, serializer),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  }
}

module.exports = { runStartup, runFirst, hideBuiltInChat, apiFrom, isStockWelcome, SIDE_BAR_LATCH, AGENT_CHAT_SETTING }
