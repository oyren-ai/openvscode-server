// Terminal image paste: the extension-host half. The workbench reads an image off the browser
// clipboard and hands it here as base64; this side writes it into a private per-user directory in
// the sandbox and returns the absolute path, which the workbench types into the terminal (so a CLI
// agent like Claude Code can attach it). Tests run against a real temp directory, no fs fakes.
const test = require("node:test")
const assert = require("node:assert")
const fs = require("fs")
const os = require("os")
const path = require("path")

const {
  saveTerminalPaste,
  cleanupPasteSession,
  registerTerminalPaste,
  sniffImageType,
  MAX_PASTE_BYTES,
  PASTE_IMAGE_COMMAND,
  CLEANUP_PASTE_SESSION_COMMAND,
} = require("./terminalPaste")

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.alloc(32, 1)])
const JPEG = Buffer.concat([Buffer.from("ffd8ffe000104a464946", "hex"), Buffer.alloc(32, 2)])
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(32, 3)])
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32, 4)])
const BMP = Buffer.concat([Buffer.from("BM"), Buffer.alloc(32, 5)])
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
const SESSION_A = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
const SESSION_B = "f0e1d2c3b4a5968778695a4b3c2d1e0f"

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oyren-paste-test-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
const mode = (p) => fs.statSync(p).mode & 0o777

test("sniffImageType recognises the allowlisted formats by their magic bytes only", () => {
  assert.strictEqual(sniffImageType(PNG), "png")
  assert.strictEqual(sniffImageType(JPEG), "jpg")
  assert.strictEqual(sniffImageType(GIF), "gif")
  assert.strictEqual(sniffImageType(WEBP), "webp")
  assert.strictEqual(sniffImageType(BMP), "bmp")
  assert.strictEqual(sniffImageType(SVG), undefined)
  assert.strictEqual(sniffImageType(Buffer.from("RIFF\0\0\0\0WAVEfmt ")), undefined)
  assert.strictEqual(sniffImageType(Buffer.alloc(0)), undefined)
})

test("writes the image 0600 into a 0700 per-session subdirectory and returns its absolute path", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const res = saveTerminalPaste({ base64: PNG.toString("base64"), mime: "image/png", sessionId: SESSION_A }, { dir })
  assert.ok(res.path, `expected a path, got ${JSON.stringify(res)}`)
  assert.ok(path.isAbsolute(res.path))
  const sessionDir = path.dirname(res.path)
  assert.strictEqual(path.basename(sessionDir), SESSION_A)
  const store = path.dirname(sessionDir)
  assert.strictEqual(path.dirname(store), dir)
  assert.strictEqual(mode(store), 0o700)
  assert.match(path.basename(res.path), /^paste-[0-9a-f]{32}\.png$/)
  assert.deepStrictEqual(fs.readFileSync(res.path), PNG)
  assert.strictEqual(mode(res.path), 0o600)
  assert.strictEqual(mode(sessionDir), 0o700)
  assert.strictEqual(mode(dir), 0o700)
})

test("assigns an unguessable 0700 session subdirectory when sessionId is omitted", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const res = saveTerminalPaste({ base64: PNG.toString("base64"), mime: "image/png" }, { dir })
  assert.ok(res.path)
  const sessionDir = path.dirname(res.path)
  assert.strictEqual(path.dirname(path.dirname(sessionDir)), dir)
  assert.match(path.basename(sessionDir), /^[0-9a-f]{32}$/)
  assert.strictEqual(mode(sessionDir), 0o700)
})

test("rejects malformed or path-traversal sessionId values", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  for (const badSession of ["", "short", "../escape", "a/b/c", "A1B2C3D4E5F60718293A4B5C6D7E8F90", 123, {}]) {
    const res = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: badSession }, { dir })
    assert.ok(res.error, `expected error for sessionId ${JSON.stringify(badSession)}`)
  }
})

test("the extension comes from the bytes, not from the client's mime", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const res = saveTerminalPaste({ base64: JPEG.toString("base64"), mime: "image/png", sessionId: SESSION_A }, { dir })
  assert.match(res.path, /\.jpg$/)
  // mime is optional: Chrome's async clipboard always reports image/png, the bytes decide.
  assert.match(saveTerminalPaste({ base64: GIF.toString("base64"), sessionId: SESSION_A }, { dir }).path, /\.gif$/)
})

test("each paste gets its own file", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const a = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  const b = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  assert.notStrictEqual(a, b)
  assert.ok(fs.existsSync(a))
  assert.ok(fs.existsSync(b))
})

test("rejects SVG and other non-image payloads, whatever mime the client claims", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  assert.ok(saveTerminalPaste({ base64: SVG.toString("base64"), mime: "image/svg+xml" }, { dir }).error)
  assert.ok(saveTerminalPaste({ base64: SVG.toString("base64"), mime: "image/png" }, { dir }).error)
  assert.ok(saveTerminalPaste({ base64: PNG.toString("base64"), mime: "image/svg+xml" }, { dir }).error)
  assert.ok(saveTerminalPaste({ base64: PNG.toString("base64"), mime: "text/html" }, { dir }).error)
  assert.ok(!fs.existsSync(dir) || fs.readdirSync(dir).length === 0)
})

test("rejects missing or malformed arguments without throwing", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  for (const bad of [undefined, null, {}, { base64: "" }, { base64: 42 }, "iVBORw0KGgo="]) {
    const res = saveTerminalPaste(bad, { dir })
    assert.ok(res.error, `expected an error for ${JSON.stringify(bad)}`)
  }
})

test("rejects images over 10 MiB before decoding them", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const big = Buffer.concat([PNG, Buffer.alloc(MAX_PASTE_BYTES)])
  const res = saveTerminalPaste({ base64: big.toString("base64"), mime: "image/png" }, { dir })
  assert.match(res.error, /10 MB/)
  assert.ok(!fs.existsSync(dir) || fs.readdirSync(dir).length === 0)
  // exactly at the limit is fine
  const atLimit = Buffer.concat([PNG, Buffer.alloc(MAX_PASTE_BYTES - PNG.length)])
  assert.ok(saveTerminalPaste({ base64: atLimit.toString("base64") }, { dir }).path)
})

test("ignores any path or name the client sends", (t) => {
  const root = tmpRoot(t)
  const dir = path.join(root, "pastes")
  const res = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A, path: path.join(root, "evil.png"), name: "../../evil.png", dir: root }, { dir })
  assert.strictEqual(path.basename(path.dirname(res.path)), SESSION_A)
  assert.strictEqual(path.dirname(path.dirname(path.dirname(res.path))), dir)
  assert.ok(!fs.existsSync(path.join(root, "evil.png")))
})

test("uses a private child without changing permissions on an existing configured directory", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  fs.mkdirSync(dir, { mode: 0o755 })
  fs.chmodSync(dir, 0o755)
  const paste = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir })
  assert.ok(paste.path)
  assert.strictEqual(mode(dir), 0o755)
  assert.strictEqual(mode(path.dirname(paste.path)), 0o700)
})

test("sweeping preserves root files, unowned session directories and unrelated files alongside a paste", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const args = { base64: PNG.toString("base64"), sessionId: SESSION_A }
  const first = saveTerminalPaste(args, { dir }).path
  const otherSession = path.join(path.dirname(path.dirname(first)), SESSION_B)
  fs.mkdirSync(otherSession, { mode: 0o700 })
  const keep = [
    path.join(dir, "notes.txt"),
    path.join(path.dirname(path.dirname(first)), path.basename(first)),
    path.join(otherSession, path.basename(first)),
    path.join(path.dirname(first), "keep.png"),
  ]
  for (const file of keep) {
    fs.writeFileSync(file, "keep")
    fs.utimesSync(file, 1, 1)
  }
  const second = saveTerminalPaste(args, { dir, maxFiles: 1 })
  assert.ok(second.path)
  assert.ok(!fs.existsSync(first), "the old paste was evicted")
  for (const file of keep) assert.strictEqual(fs.readFileSync(file, "utf8"), "keep")
})

test("closing a session removes only its paste files and leaves unknown session directories alone", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const first = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  const keep = path.join(path.dirname(first), "notes.txt")
  fs.writeFileSync(keep, "keep")
  const otherSession = path.join(path.dirname(path.dirname(first)), SESSION_B)
  fs.mkdirSync(otherSession, { mode: 0o700 })
  const other = path.join(otherSession, path.basename(first))
  fs.writeFileSync(other, "keep")
  cleanupPasteSession({ sessionId: SESSION_B }, { dir })
  cleanupPasteSession({ sessionId: SESSION_A }, { dir })
  assert.ok(!fs.existsSync(first))
  assert.strictEqual(fs.readFileSync(keep, "utf8"), "keep")
  assert.strictEqual(fs.readFileSync(other, "utf8"), "keep")
})

test("an expiry timer skips a session directory that has been replaced", async (t) => {
  const root = tmpRoot(t)
  const dir = path.join(root, "pastes")
  const first = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir, ttlMs: 30, scheduleCleanup: true }).path
  const session = path.dirname(first)
  fs.renameSync(session, path.join(root, "moved"))
  fs.mkdirSync(session, { mode: 0o700 })
  fs.writeFileSync(first, "keep")
  await new Promise((resolve) => setTimeout(resolve, 70))
  assert.strictEqual(fs.readFileSync(first, "utf8"), "keep")
})

test("a sweep leaves an empty marked session available for its first write", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const first = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  fs.unlinkSync(first)
  const session = path.dirname(first)
  const second = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir })
  assert.ok(second.path)
  assert.ok(fs.existsSync(session))
})

test("quota eviction rechecks a candidate if the file changed after the directory scan", (t) => {
  const root = tmpRoot(t)
  const dir = path.join(root, "pastes")
  const first = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  const lstat = fs.lstatSync
  let changed = false
  t.mock.method(fs, "lstatSync", (file, ...args) => {
    const result = lstat(file, ...args)
    if (file === first && !changed) {
      fs.renameSync(first, path.join(root, "old"))
      fs.writeFileSync(first, "replacement")
      changed = true
    }
    return result
  })
  const result = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir, maxFiles: 1 })
  assert.ok(changed)
  assert.strictEqual(fs.readFileSync(first, "utf8"), "replacement")
  assert.match(result.error, /quota/i)
})

test("a paste continues when another window has already evicted the quota candidate", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const first = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  const unlink = fs.unlinkSync
  let evicted = false
  t.mock.method(fs, "unlinkSync", (file) => {
    if (file === first && !evicted) {
      unlink(first)
      evicted = true
    }
    return unlink(file)
  })
  const second = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir, maxFiles: 1 })
  assert.ok(evicted)
  assert.ok(second.path, second.error)
  assert.deepStrictEqual(fs.readFileSync(second.path), PNG)
})

test("a sweep continues when another window closes a session before it can be listed", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const first = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  const session = path.dirname(first)
  const readdir = fs.readdirSync
  let closed = false
  t.mock.method(fs, "readdirSync", (directory, ...args) => {
    if (directory === session && !closed) {
      closed = true
      assert.deepStrictEqual(cleanupPasteSession({ sessionId: SESSION_A }, { dir }), { removed: true })
    }
    return readdir(directory, ...args)
  })
  const second = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir, maxFiles: 1 })
  assert.ok(closed)
  assert.ok(second.path, second.error)
})

test("a sweep continues when another window finishes removing the empty session", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const first = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  const session = path.dirname(first)
  const unlink = fs.unlinkSync
  let closed = false
  t.mock.method(fs, "unlinkSync", (file) => {
    if (path.dirname(file) === session && file !== first && !closed) {
      closed = true
      assert.deepStrictEqual(cleanupPasteSession({ sessionId: SESSION_A }, { dir }), { removed: true })
    }
    return unlink(file)
  })
  const second = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir, maxFiles: 1 })
  assert.ok(closed)
  assert.ok(second.path, second.error)
})

test("a copy of a session does not inherit its ownership marker", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const first = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  const copy = path.join(path.dirname(path.dirname(first)), SESSION_B)
  fs.cpSync(path.dirname(first), copy, { recursive: true })
  assert.deepStrictEqual(cleanupPasteSession({ sessionId: SESSION_B }, { dir }), { removed: false })
  assert.deepStrictEqual(fs.readFileSync(path.join(copy, path.basename(first))), PNG)
})

test("refuses a paste directory or session subdirectory that is a symlink", (t) => {
  const root = tmpRoot(t)
  const target = path.join(root, "elsewhere")
  fs.mkdirSync(target, { mode: 0o700 })
  const dir = path.join(root, "pastes")
  fs.symlinkSync(target, dir)
  const res = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir })
  assert.ok(res.error)
  assert.strictEqual(fs.readdirSync(target).length, 0)

  fs.unlinkSync(dir)
  fs.mkdirSync(dir, { mode: 0o700 })
  const baseline = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir })
  const store = path.dirname(path.dirname(baseline.path))
  fs.symlinkSync(target, path.join(store, SESSION_A))
  const resSub = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir })
  assert.ok(resSub.error)
  assert.strictEqual(fs.readdirSync(target).length, 0)
})

test("refuses a paste directory owned by someone else", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  fs.mkdirSync(dir, { mode: 0o700 })
  const res = saveTerminalPaste({ base64: PNG.toString("base64") }, { dir, uid: os.userInfo().uid + 1 })
  assert.ok(res.error)
  assert.strictEqual(fs.readdirSync(dir).length, 0)
})

test("prunes expired files and empty session directories past TTL, and timer deletes after TTL", async (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const first = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir, ttlMs: 1000, now: 10_000 }).path
  const oldSec = 5
  fs.utimesSync(first, oldSec, oldSec)
  assert.ok(fs.existsSync(first))

  // Next paste at t=10_000 (5000ms > ttlMs=1000ms) prunes the expired file and its empty session dir.
  const second = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir, ttlMs: 1000, now: 10_000 }).path
  assert.ok(!fs.existsSync(first))
  assert.ok(!fs.existsSync(path.dirname(first)))
  assert.ok(fs.existsSync(second))

  // Timer-driven cleanup removes a file automatically when scheduleCleanup is enabled.
  const timed = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir, ttlMs: 40, scheduleCleanup: true }).path
  assert.ok(fs.existsSync(timed))
  await new Promise((r) => setTimeout(r, 90))
  assert.ok(!fs.existsSync(timed))
})

test("enforces aggregate file-count and byte quotas by evicting oldest pastes first", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const p1 = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir, maxFiles: 2, now: 100_000 }).path
  fs.utimesSync(p1, 10, 10)
  const p2 = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir, maxFiles: 2, now: 100_000 }).path
  fs.utimesSync(p2, 20, 20)
  const p3 = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir, maxFiles: 2, now: 100_000 }).path
  assert.ok(!fs.existsSync(p1), "oldest paste p1 should be evicted when maxFiles=2 is exceeded")
  assert.ok(fs.existsSync(p2))
  assert.ok(fs.existsSync(p3))

  // Byte quota: allow only 2 * PNG.length bytes total, so a third PNG evicts p2.
  const p4 = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir, maxBytes: PNG.length * 2, now: 100_000 }).path
  assert.ok(!fs.existsSync(p2), "oldest remaining paste p2 should be evicted when maxBytes is exceeded")
  assert.ok(fs.existsSync(p3))
  assert.ok(fs.existsSync(p4))

  // Refuses when the incoming image alone exceeds maxBytes.
  const overQuota = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir, maxBytes: PNG.length - 1 })
  assert.match(overQuota.error, /quota/i)
})

test("cleanupPasteSession removes only the closed terminal's session directory", (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const a = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_A }, { dir }).path
  const b = saveTerminalPaste({ base64: PNG.toString("base64"), sessionId: SESSION_B }, { dir }).path
  assert.ok(fs.existsSync(a))
  assert.ok(fs.existsSync(b))

  const res = cleanupPasteSession({ sessionId: SESSION_A }, { dir })
  assert.strictEqual(res.removed, true)
  assert.ok(!fs.existsSync(a))
  assert.ok(!fs.existsSync(path.dirname(a)))
  assert.ok(fs.existsSync(b))

  // Rejects invalid session ids without touching remaining sessions.
  assert.ok(cleanupPasteSession({ sessionId: "../escape" }, { dir }).error)
  assert.ok(fs.existsSync(b))
})

test("the default directory is per-user under the OS temp dir", (t) => {
  const prev = process.env.OYREN_TERMINAL_PASTE_DIR
  delete process.env.OYREN_TERMINAL_PASTE_DIR
  t.after(() => { if (prev === undefined) delete process.env.OYREN_TERMINAL_PASTE_DIR; else process.env.OYREN_TERMINAL_PASTE_DIR = prev })
  const { defaultPasteDir } = require("./terminalPaste")
  assert.strictEqual(defaultPasteDir(), path.join(os.tmpdir(), `oyren-terminal-pastes-${os.userInfo().username}`))
  process.env.OYREN_TERMINAL_PASTE_DIR = "/somewhere/else"
  assert.strictEqual(defaultPasteDir(), "/somewhere/else")
})

test("registerTerminalPaste wires both paste and session-cleanup commands", async (t) => {
  const dir = path.join(tmpRoot(t), "pastes")
  const registered = {}
  const fakeVscode = { commands: { registerCommand: (id, fn) => { registered[id] = fn; return { dispose() {} } } } }
  const context = { subscriptions: [] }
  registerTerminalPaste(context, fakeVscode, { dir })
  assert.strictEqual(PASTE_IMAGE_COMMAND, "oyren.terminal.pasteImage")
  assert.strictEqual(CLEANUP_PASTE_SESSION_COMMAND, "oyren.terminal.cleanupPasteSession")
  assert.strictEqual(typeof registered[PASTE_IMAGE_COMMAND], "function")
  assert.strictEqual(typeof registered[CLEANUP_PASTE_SESSION_COMMAND], "function")
  const res = await registered[PASTE_IMAGE_COMMAND]({ base64: PNG.toString("base64"), mime: "image/png", sessionId: SESSION_A })
  assert.strictEqual(path.basename(path.dirname(res.path)), SESSION_A)
  assert.strictEqual(path.dirname(path.dirname(path.dirname(res.path))), dir)
  const clean = await registered[CLEANUP_PASTE_SESSION_COMMAND]({ sessionId: SESSION_A })
  assert.strictEqual(clean.removed, true)
  assert.ok(!fs.existsSync(res.path))
})

test("extension.js registers the paste command on activation", () => {
  // activate() pulls in the whole chat stack; checking the wiring statically keeps this test
  // free of a fake for every chat/lm API.
  const src = fs.readFileSync(path.join(__dirname, "extension.js"), "utf8")
  assert.match(src, /require\("\.\/terminalPaste"\)/)
  assert.match(src, /registerTerminalPaste\(context, vscode\)/)
})

