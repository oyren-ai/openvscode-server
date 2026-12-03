// Terminal image paste, extension-host half (runs in the sandbox, next to the shell and the agents).
//
// The patched workbench (src/vs/workbench/contrib/terminalContrib/clipboard/) reads an image off the
// BROWSER's clipboard on paste and calls PASTE_IMAGE_COMMAND with { base64, mime, sessionId }. We
// write it into a 0700 per-session subdirectory of a private store and return
// { path }; the workbench types that path into the terminal, the same way a file dropped onto the
// terminal arrives. Claude Code (and other CLI agents) attach an image whose path is pasted into
// their prompt — the sandbox has no access to the user's own clipboard, so this is the only way a
// screenshot reaches them.
//
// Threat model & mitigations:
// - Every process in a Codespace sandbox (including the terminal shell and Claude Code that read the
//   pasted file path) runs as the same Unix UID, so POSIX 0700/0600 modes isolate against other OS
//   users, not against same-UID processes inside the same sandbox.
// - To bound how long a screenshot lingers on disk and prevent temporary storage exhaustion:
//   1. Each terminal instance uses an unguessable 128-bit hex `sessionId` subdirectory (`0700`) and
//      each paste uses a 128-bit random filename (`paste-<32-hex>.<ext>`, `0600`, `wx`).
//   2. Closing the terminal invokes CLEANUP_PASTE_SESSION_COMMAND to delete that terminal session's
//      subdirectory immediately.
//   3. Every paste sweeps expired files older than PASTE_TTL_MS (1 hour default), schedules an
//      unref'd timer to delete the file after PASTE_TTL_MS, and enforces an aggregate per-user
//      directory quota (MAX_PASTE_FILES = 32 files, MAX_PASTE_DIR_BYTES = 50 MiB) by evicting the
//      oldest pasted files first.
// - Everything from the client is untrusted: only the bytes are used, the type comes from magic
//   bytes (allowlist, no SVG), `sessionId` is restricted to 32-64 lowercase hex chars, and both the
//   store and session directories must be private, owned by us and marked at creation.
//   A configured parent may also contain unrelated files or pastes from older versions.
const fs = require("fs")
const os = require("os")
const path = require("path")
const crypto = require("crypto")

const PASTE_IMAGE_COMMAND = "oyren.terminal.pasteImage"
const CLEANUP_PASTE_SESSION_COMMAND = "oyren.terminal.cleanupPasteSession"

// Keep MAX_PASTE_BYTES and sniffImageType in sync with TERMINAL_PASTE_IMAGE_MAX_BYTES and
// sniffImageMime in src/vs/workbench/contrib/terminalContrib/clipboard/common/terminalImagePaste.ts.
const MAX_PASTE_BYTES = 10 * 1024 * 1024
const MAX_PASTE_DIR_BYTES = 50 * 1024 * 1024
const MAX_PASTE_FILES = 32
const PASTE_TTL_MS = 60 * 60 * 1000
const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp"])
const STORE_NAME = ".oyren-terminal-pastes-v1"
const OWNER_MARKER = ".oyren-terminal-paste-owner-v1"
const PASTE_FILE_RE = /^paste-[0-9a-f]{32}\.(png|jpg|gif|webp|bmp)$/
const SESSION_ID_RE = /^[0-9a-f]{32,64}$/

function sniffImageType(buf) {
  if (!buf || buf.length < 4) return undefined
  const at = (offset, bytes) => buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b)
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png"
  if (at(0, [0xff, 0xd8, 0xff])) return "jpg"
  if (at(0, [0x47, 0x49, 0x46, 0x38])) return "gif" // GIF8
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return "webp" // RIFF....WEBP
  if (at(0, [0x42, 0x4d])) return "bmp" // BM
  return undefined
}

function defaultPasteDir() {
  return process.env.OYREN_TERMINAL_PASTE_DIR || path.join(os.tmpdir(), `oyren-terminal-pastes-${os.userInfo().username}`)
}

function directoryIdentity(st) {
  return `${st.dev}:${st.ino}\n`
}

// Cleanup in another extension host can remove an entry between its stat and the next operation.
function ifPresent(operation) {
  try {
    return operation()
  } catch (err) {
    if (err.code !== "ENOENT") throw err
  }
}

function managedDir(dir, uid) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!st?.isDirectory() || st.uid !== uid || (st.mode & 0o777) !== 0o700) return false
  const markerPath = path.join(dir, OWNER_MARKER)
  const marker = fs.lstatSync(markerPath, { throwIfNoEntry: false })
  const identity = directoryIdentity(st)
  return marker?.isFile() && marker.uid === uid && (marker.mode & 0o777) === 0o600
    && marker.size === identity.length && ifPresent(() => fs.readFileSync(markerPath, "utf8")) === identity
}

function createManagedDir(dir, uid) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
    fs.writeFileSync(path.join(dir, OWNER_MARKER), directoryIdentity(fs.lstatSync(dir)), { flag: "wx", mode: 0o600 })
  } catch (err) {
    if (err.code !== "EEXIST") throw err
  }
  if (!managedDir(dir, uid)) throw new Error(`unrecognized or non-private paste directory: ${dir}`)
}

function pasteStore(parent, uid, create) {
  if (create) fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(parent, { throwIfNoEntry: false })
  if (!st) return undefined
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o022) !== 0) {
    throw new Error(`unsafe paste storage parent: ${parent}`)
  }
  const store = path.join(parent, STORE_NAME)
  if (create) createManagedDir(store, uid)
  return managedDir(store, uid) ? store : undefined
}

function pasteFiles(sessionDir, uid) {
  const files = []
  for (const name of ifPresent(() => fs.readdirSync(sessionDir)) ?? []) {
    if (!PASTE_FILE_RE.test(name)) continue
    const filePath = path.join(sessionDir, name)
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (st?.isFile() && st.uid === uid) files.push({ filePath, stat: st })
  }
  return files
}

/** Another window can close or replace a session after a sweep has listed its files. */
function unlinkPaste({ filePath, stat }, uid) {
  const sessionDir = path.dirname(filePath)
  const store = path.dirname(sessionDir)
  if (pasteStore(path.dirname(store), uid, false) !== store || !managedDir(sessionDir, uid)) return false
  const current = fs.lstatSync(filePath, { throwIfNoEntry: false })
  if (!current?.isFile() || current.uid !== uid || current.dev !== stat.dev || current.ino !== stat.ino) return false
  return ifPresent(() => {
    fs.unlinkSync(filePath)
    return true
  }) ?? false
}

function removeEmptySession(sessionDir, uid) {
  if (!managedDir(sessionDir, uid)) return false
  const entries = ifPresent(() => fs.readdirSync(sessionDir))
  if (entries?.length !== 1 || entries[0] !== OWNER_MARKER) return false
  const original = fs.lstatSync(sessionDir, { throwIfNoEntry: false })
  if (!original) return false
  const marker = path.join(sessionDir, OWNER_MARKER)
  try {
    fs.unlinkSync(marker)
    fs.rmdirSync(sessionDir)
    return true
  } catch (err) {
    if (err.code === "ENOENT") return false
    // A second extension host can finish writing a paste between the listing and rmdir.
    if (err.code !== "ENOTEMPTY") throw err
    const current = fs.lstatSync(sessionDir, { throwIfNoEntry: false })
    if (current?.dev === original.dev && current.ino === original.ino) {
      ifPresent(() => fs.writeFileSync(marker, directoryIdentity(original), { flag: "wx", mode: 0o600 }))
    }
    return false
  }
}

/** Expire old pastes and evict the oldest remaining pastes to make room for the new file. */
function prunePasteDir(store, uid, { ttlMs, maxFiles, maxBytes, incomingBytes, now }) {
  if (incomingBytes > maxBytes || maxFiles < 1) return "paste storage quota exceeded"
  const files = []
  for (const name of fs.readdirSync(store)) {
    if (!SESSION_ID_RE.test(name)) continue
    const sessionDir = path.join(store, name)
    if (!managedDir(sessionDir, uid)) continue
    let expired = false
    for (const file of pasteFiles(sessionDir, uid)) {
      if (now - file.stat.mtimeMs >= ttlMs && unlinkPaste(file, uid)) expired = true
      else files.push(file)
    }
    if (expired) removeEmptySession(sessionDir, uid)
  }
  files.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.filePath.localeCompare(b.filePath))
  let totalBytes = files.reduce((sum, file) => sum + file.stat.size, 0)
  let count = files.length
  for (const file of files) {
    if (count + 1 <= maxFiles && totalBytes + incomingBytes <= maxBytes) break
    const removed = unlinkPaste(file, uid)
    if (removed || !fs.lstatSync(file.filePath, { throwIfNoEntry: false })) {
      count--
      totalBytes -= file.stat.size
      if (removed) removeEmptySession(path.dirname(file.filePath), uid)
    }
  }
  if (count + 1 > maxFiles || totalBytes + incomingBytes > maxBytes) return "paste storage quota exceeded"
}

function scheduleFileExpiry(filePath, uid, ttlMs) {
  if (!(ttlMs > 0)) return
  const sessionDir = path.dirname(filePath)
  const file = { filePath, stat: fs.lstatSync(filePath) }
  const timer = setTimeout(() => {
    try {
      if (unlinkPaste(file, uid)) removeEmptySession(sessionDir, uid)
    } catch {
      // A concurrent clean-up may have already removed this paste or session.
    }
  }, ttlMs)
  if (typeof timer.unref === "function") timer.unref()
}

/**
 * @param {{ base64?: unknown, mime?: unknown, sessionId?: unknown }} args from the workbench (untrusted)
 * @param {{ dir?: string, uid?: number, ttlMs?: number, maxFiles?: number, maxBytes?: number, now?: number, scheduleCleanup?: boolean }} [opts]
 * @returns {{ path: string } | { error: string }}
 */
function saveTerminalPaste(args, opts = {}) {
  if (!args || typeof args !== "object" || typeof args.base64 !== "string" || args.base64.length === 0) {
    return { error: "no image data" }
  }
  if (args.mime !== undefined && !ALLOWED_MIMES.has(String(args.mime).toLowerCase())) {
    return { error: `unsupported image type ${String(args.mime)}` }
  }
  let sessionId
  if (args.sessionId === undefined) {
    sessionId = crypto.randomBytes(16).toString("hex")
  } else if (typeof args.sessionId === "string" && SESSION_ID_RE.test(args.sessionId)) {
    sessionId = args.sessionId
  } else {
    return { error: "invalid terminal paste session id" }
  }
  // 4 base64 chars per 3 bytes: refuse oversized payloads before allocating the decoded buffer.
  if (args.base64.length > Math.ceil(MAX_PASTE_BYTES / 3) * 4 + 4) {
    return { error: "image is larger than 10 MB" }
  }
  const buf = Buffer.from(args.base64, "base64")
  if (buf.length > MAX_PASTE_BYTES) return { error: "image is larger than 10 MB" }
  const ext = sniffImageType(buf)
  if (!ext) return { error: "not a PNG, JPEG, GIF, WebP or BMP image" }

  const rootDir = opts.dir || defaultPasteDir()
  const uid = opts.uid !== undefined ? opts.uid : os.userInfo().uid
  const ttlMs = opts.ttlMs !== undefined ? opts.ttlMs : PASTE_TTL_MS
  const maxFiles = opts.maxFiles !== undefined ? opts.maxFiles : MAX_PASTE_FILES
  const maxBytes = opts.maxBytes !== undefined ? opts.maxBytes : MAX_PASTE_DIR_BYTES
  const now = opts.now !== undefined ? opts.now : Date.now()
  try {
    const store = pasteStore(rootDir, uid, true)
    const quotaError = prunePasteDir(store, uid, { ttlMs, maxFiles, maxBytes, incomingBytes: buf.length, now })
    if (quotaError) return { error: quotaError }
    const sessionDir = path.join(store, sessionId)
    createManagedDir(sessionDir, uid)
    const dest = path.join(sessionDir, `paste-${crypto.randomBytes(16).toString("hex")}.${ext}`)
    fs.writeFileSync(dest, buf, { mode: 0o600, flag: "wx" })
    if (opts.scheduleCleanup) scheduleFileExpiry(dest, uid, ttlMs)
    return { path: dest }
  } catch (err) {
    return { error: `cannot save the image: ${err.message}` }
  }
}

/**
 * Remove all pasted images belonging to a closed terminal's `sessionId`.
 * @param {{ sessionId?: unknown }} args
 * @param {{ dir?: string, uid?: number }} [opts]
 */
function cleanupPasteSession(args, opts = {}) {
  if (!args || typeof args !== "object" || typeof args.sessionId !== "string" || !SESSION_ID_RE.test(args.sessionId)) {
    return { error: "invalid terminal paste session id" }
  }
  const rootDir = opts.dir || defaultPasteDir()
  const uid = opts.uid !== undefined ? opts.uid : os.userInfo().uid
  try {
    const store = pasteStore(rootDir, uid, false)
    if (!store) return { removed: false }
    const sessionDir = path.join(store, args.sessionId)
    if (!managedDir(sessionDir, uid)) return { removed: false }
    let removed = false
    for (const file of pasteFiles(sessionDir, uid)) {
      if (unlinkPaste(file, uid)) removed = true
    }
    return { removed: removeEmptySession(sessionDir, uid) || removed }
  } catch (err) {
    return { error: `cannot remove terminal pastes: ${err.message}` }
  }
}

function registerTerminalPaste(context, vscode, opts) {
  const runtimeOpts = { scheduleCleanup: true, ...opts }
  context.subscriptions.push(
    vscode.commands.registerCommand(PASTE_IMAGE_COMMAND, async (args) => {
      const res = saveTerminalPaste(args, runtimeOpts)
      if (res.error) console.error(`oyren-agent: terminal image paste failed: ${res.error}`)
      return res
    }),
    vscode.commands.registerCommand(CLEANUP_PASTE_SESSION_COMMAND, async (args) => {
      return cleanupPasteSession(args, opts)
    }),
  )
}

module.exports = {
  PASTE_IMAGE_COMMAND,
  CLEANUP_PASTE_SESSION_COMMAND,
  MAX_PASTE_BYTES,
  MAX_PASTE_DIR_BYTES,
  MAX_PASTE_FILES,
  PASTE_TTL_MS,
  sniffImageType,
  defaultPasteDir,
  saveTerminalPaste,
  cleanupPasteSession,
  registerTerminalPaste,
}
