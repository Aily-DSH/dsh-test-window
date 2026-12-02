/**
 * dsh-test-window — host half.
 *
 * Lets the user pin a display in Settings → 测试窗口, then starts a test program
 * (a Godot game, a preview server window, an editor …) and moves its window onto
 * that display, so a window the agent opens never lands on top of the dsh window.
 *
 * Two PowerShell helpers do the Windows work:
 *   - `displays.ps1`     enumerates the physical monitors (DPI-aware, physical pixels)
 *   - `watch-window.ps1` waits for the spawned process' window, moves it, maximizes
 *                        it, and keeps re-asserting the rectangle while the app
 *                        settles (engines restore their own saved geometry)
 *
 * Everything is exposed twice: as loopback-only JSON routes (the settings page)
 * and as the `open_test_window` tool (the agent), so a single choice in Settings
 * governs both paths.
 *
 * @module dsh-test-window
 */

import { execFile, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Plugin name used by the loader row. */
export const name = 'dsh-test-window'

/** Services this plugin needs mounted before its body runs. */
export const inject = ['webServer', 'tools']

/** Route prefix of the host API. */
const API_PREFIX = '/api/dsh-test-window'

/** Bumped whenever the persisted config shape changes. */
const CONFIG_VERSION = 1

/** Directory holding the two PowerShell helpers. */
const SCRIPT_DIR = join(dirname(fileURLToPath(import.meta.url)), 'scripts')

/** Defaults used until the user saves something else. */
const DEFAULT_CONFIG = {
  version: CONFIG_VERSION,
  displayIndex: 0,
  device: '',
  maximize: true,
  topMost: false,
  // Who gets the keyboard when the window appears. `idle` is the only default
  // that never interrupts typing: the window is raised only when the user has
  // not touched keyboard or mouse for a moment.
  focus: 'idle',
  focusIdleMs: 1500,
  timeoutMs: 20000,
  // How long the watcher keeps re-asserting the rectangle after the window
  // appears. Editors such as Godot 4 restore their own saved geometry for a few
  // hundred milliseconds, so one placement is not enough.
  settleMs: 6000,
  lastCommand: '',
  lastCwd: '',
}

/** Values the `focus` setting accepts. */
const FOCUS_POLICIES = ['never', 'idle', 'always']

/**
 * Decide who gets the keyboard for this launch.
 * @param {object} input per-call overrides
 * @param {object} config persisted settings
 * @returns {string} one of FOCUS_POLICIES
 */
function resolveFocus(input, config) {
  if (typeof input.focus === 'string' && FOCUS_POLICIES.includes(input.focus)) return input.focus
  // `foreground` predates the policy: true meant "always", false "never".
  if (typeof input.foreground === 'boolean') return input.foreground ? 'always' : 'never'
  const stored = String(config.focus ?? '')
  return FOCUS_POLICIES.includes(stored) ? stored : 'idle'
}

/** Resolve the DSH home directory. */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dsh')
}

/** Directory holding this plugin's persisted state. */
function stateDir() {
  const dir = join(dshHome(), 'dsh-test-window')
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Marker written on mount so an outside health check can see the host half is live. */
function markerPath() {
  return join(stateDir(), 'applied.json')
}

/**
 * Best-effort mount marker: diagnostic only, never fatal.
 * @param {string} stage where the host half currently is
 * @param {object} [extra] extra diagnostics
 */
function writeMarker(stage, extra = {}) {
  try {
    writeFileSync(markerPath(), JSON.stringify({
      pid: process.pid,
      at: new Date().toISOString(),
      version: '0.2.1',
      stage,
      node: process.versions.node,
      ...extra,
    }, null, 2))
  } catch {
    // Diagnostic only.
  }
}

/** Where the selected display and the launch defaults are stored. */
function configPath() {
  return join(stateDir(), 'config.json')
}

/** Read the persisted config, falling back to the defaults. */
function readConfig() {
  try {
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'))
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_CONFIG }
    return { ...DEFAULT_CONFIG, ...raw, version: CONFIG_VERSION }
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

/**
 * Merge a patch into the persisted config.
 * @param {object} patch partial config
 * @returns {object} the stored config
 */
function writeConfig(patch) {
  const next = { ...readConfig(), ...patch, version: CONFIG_VERSION }
  writeFileSync(configPath(), JSON.stringify(next, null, 2))
  return next
}

/** Full path of the bundled Windows PowerShell, falling back to PATH. */
function powershellExe() {
  const root = process.env.SystemRoot || 'C:\\Windows'
  const full = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return full
}

/**
 * Run one PowerShell helper and parse its single JSON line.
 * @param {string} script file name inside `scripts/`
 * @param {string[]} args helper arguments
 * @param {number} timeoutMs hard limit for the helper process
 * @returns {Promise<object>} parsed helper output
 */
function runHelper(script, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(SCRIPT_DIR, script), ...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const text = String(stdout || '').trim()
        const lastLine = text.split(/\r?\n/).filter(line => line.trim() !== '').pop() || ''
        let parsed = null
        if (lastLine.startsWith('{') || lastLine.startsWith('[')) {
          try {
            parsed = JSON.parse(lastLine)
          } catch {
            parsed = null
          }
        }
        if (parsed) {
          resolve(parsed)
          return
        }
        if (error) {
          reject(new Error(`helper ${script} failed: ${error.message}${stderr ? ` :: ${String(stderr).slice(0, 400)}` : ''}`))
          return
        }
        reject(new Error(`helper ${script} returned no JSON: ${text.slice(0, 400)}`))
      },
    )
  })
}

/**
 * Enumerate the physical displays.
 * @returns {Promise<object[]>} normalized display records
 */
async function listDisplays() {
  const raw = await runHelper('displays.ps1', [], 20000)
  const items = Array.isArray(raw) ? raw : [raw]
  return items
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      index: Number(item.index) || 0,
      device: String(item.device || ''),
      primary: Boolean(item.primary),
      x: Number(item.x) || 0,
      y: Number(item.y) || 0,
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      workX: Number(item.workX) || 0,
      workY: Number(item.workY) || 0,
      workWidth: Number(item.workWidth) || 0,
      workHeight: Number(item.workHeight) || 0,
    }))
    .sort((a, b) => a.index - b.index)
}

/** Windows still running from this plugin, keyed by watchId or pid. */
const running = new Map()

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i

/** Reject non-loopback, cross-origin/cross-site, or non-JSON POST requests. */
function rejectUntrusted(ctx, req, res, { requireJson = false } = {}) {
  const headers = req?.headers || {}
  if (headers['x-forwarded-for'] || headers.forwarded || headers['cf-connecting-ip'] || headers['x-real-ip']) {
    writeJson(res, 403, { ok: false, error: 'forbidden: proxy headers not allowed' })
    return true
  }
  const remote = req?.socket?.remoteAddress
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
    writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
    return true
  }
  let conn = null
  try { conn = ctx?.get?.('connection') } catch { conn = null }
  if (conn && typeof conn.requestRejection === 'function') {
    const status = conn.requestRejection(req)
    if (status !== undefined) {
      writeJson(res, status, { ok: false, error: status === 401 ? 'unauthorized' : 'forbidden' })
      return true
    }
  } else {
    const host = String(headers.host || '')
    const hostMatch = LOOPBACK_HOST.exec(host)
    if (!hostMatch) {
      writeJson(res, 403, { ok: false, error: 'forbidden: unexpected host' })
      return true
    }
    if (headers['sec-fetch-site'] === 'cross-site') {
      writeJson(res, 403, { ok: false, error: 'forbidden: cross-site request' })
      return true
    }
    const effectivePort = (match, protocol) => match[1] || (protocol === 'https:' ? '443' : '80')
    const checkOriginUrl = (raw) => {
      if (raw === 'null') return false
      let parsed = null
      try { parsed = new URL(String(raw)) } catch { return false }
      if (parsed.protocol === 'dsh-app:') return true
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
      const m = LOOPBACK_HOST.exec(parsed.host)
      if (!m) return false
      return effectivePort(hostMatch, 'http:') === effectivePort(m, parsed.protocol)
    }
    if (headers.origin !== undefined && !checkOriginUrl(headers.origin)) {
      writeJson(res, 403, { ok: false, error: 'forbidden: untrusted origin' })
      return true
    }
    if (headers.referer !== undefined && !checkOriginUrl(headers.referer)) {
      writeJson(res, 403, { ok: false, error: 'forbidden: untrusted referer' })
      return true
    }
  }
  if (requireJson) {
    const ct = String(headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
    if (ct !== 'application/json') {
      writeJson(res, 415, { ok: false, error: 'content-type must be application/json' })
      return true
    }
  }
  return false
}

/** Write one JSON response. */
function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(payload)
}

/**
 * Read a JSON request body.
 * @param {object} req incoming request
 * @param {number} [limit] maximum accepted size in bytes
 * @returns {Promise<object>} parsed body
 */
function readJsonBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(new Error(`invalid JSON body: ${error instanceof Error ? error.message : String(error)}`))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Pick the display a launch should use.
 * @param {object[]} displays known displays
 * @param {object} config persisted config
 * @param {number|undefined} requested explicit index from the caller
 * @returns {object|undefined} the display to use
 */
function pickDisplay(displays, config, requested) {
  if (displays.length === 0) return undefined
  // Display indices are 1-based (that is what Settings shows and the tool
  // documents), so 0 or a negative number means "not specified".
  const wanted = Number.isFinite(requested) && Number(requested) >= 1
    ? Number(requested)
    : Number(config.displayIndex)
  const byIndex = displays.find(item => item.index === wanted)
  if (byIndex) return byIndex
  const byDevice = displays.find(item => item.device === config.device)
  if (byDevice) return byDevice
  return displays.find(item => item.primary) || displays[0]
}

/**
 * Poll until a path exists (used for the watcher's ready handshake).
 * @param {string} path file to wait for
 * @param {number} timeoutMs max wait
 * @returns {Promise<boolean>} true when the file showed up
 */
function waitForFile(path, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      if (existsSync(path)) {
        resolve(true)
        return
      }
      if (Date.now() >= deadline) {
        resolve(false)
        return
      }
      setTimeout(tick, 20)
    }
    tick()
  })
}

/**
 * Read the JSON the watcher writes once it placed the window.
 * @param {string} path result file
 * @param {number} timeoutMs max wait
 * @returns {Promise<object>} parsed result
 */
function readWatcherResult(path, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      if (existsSync(path)) {
        try {
          const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim()
          const parsed = JSON.parse(text)
          if (parsed && typeof parsed === 'object') {
            resolve(parsed)
            return
          }
        } catch { /* still being written */ }
      }
      if (Date.now() >= deadline) {
        resolve({ ok: false, reason: 'watcher-timeout' })
        return
      }
      setTimeout(tick, 40)
    }
    tick()
  })
}

/**
 * Wait for the watcher to report the pid of the command it started.
 * @param {string} path spawn file
 * @param {number} timeoutMs max wait
 * @returns {Promise<object|null>} `{ ok: true, pid }`, `{ ok: false, error }`, or null when it never appeared
 */
function readSpawn(path, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      if (existsSync(path)) {
        try {
          const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim())
          if (parsed && typeof parsed === 'object' && parsed.ok !== undefined) {
            resolve(parsed)
            return
          }
        } catch { /* still being written */ }
      }
      if (Date.now() >= deadline) {
        resolve(null)
        return
      }
      setTimeout(tick, 30)
    }
    tick()
  })
}

/**
 * Add engine hints so the window is created on the target display instead of
 * being moved there after its first paint (which is what causes the flash).
 * @param {string} command shell command
 * @param {object} display display descriptor
 * @param {unknown} enabled per-call override
 * @returns {string} command, possibly with extra flags
 */
function withDisplayHint(command, display, enabled) {
  if (enabled === false) return command
  const trimmed = String(command || '').trim()
  if (trimmed === '') return command
  // Skip shell chains/pipelines where extra flags could attach to the wrong command.
  const withoutLeadAmp = trimmed.replace(/^&\s+/, '')
  if (/&&|\|\||[|;]/.test(withoutLeadAmp) || /\s&\s/.test(withoutLeadAmp)) return command
  if (/--headless\b/i.test(withoutLeadAmp)) return command

  const tokenMatch = withoutLeadAmp.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/)
  const firstToken = tokenMatch ? (tokenMatch[1] || tokenMatch[2] || tokenMatch[3] || '') : ''
  const exeName = basename(firstToken.replace(/\\/g, '/'))
  if (!/^godot(?:[._-].*)?(?:\.exe)?$/i.test(exeName)) return command

  const extras = []
  if (!/--position\b/.test(trimmed)) extras.push(`--position "${display.workX},${display.workY}"`)
  if (!/--resolution\b/.test(trimmed)) extras.push(`--resolution "${display.workWidth}x${display.workHeight}"`)
  if (extras.length === 0) return command

  const sepIdx = trimmed.indexOf(' -- ')
  if (sepIdx >= 0) {
    return `${trimmed.slice(0, sepIdx)} ${extras.join(' ')}${trimmed.slice(sepIdx)}`
  }
  return `${trimmed} ${extras.join(' ')}`
}

/** Remove stale watch artifacts so the watch directory never grows unboundedly. */
function pruneWatchDir(dir, keepWatchIds = 30, maxAgeMs = 24 * 60 * 60 * 1000) {
  try {
    const entries = readdirSync(dir)
    const now = Date.now()
    const groups = new Map()
    for (const name of entries) {
      const m = /^(\d+-\d+)\./.exec(name)
      const full = join(dir, name)
      let st = null
      try { st = statSync(full) } catch { continue }
      if (!m) {
        if (now - st.mtimeMs > maxAgeMs) { try { rmSync(full, { force: true }) } catch {} }
        continue
      }
      const id = m[1]
      const g = groups.get(id) || { id, mtimeMs: st.mtimeMs, files: [] }
      if (st.mtimeMs > g.mtimeMs) g.mtimeMs = st.mtimeMs
      g.files.push(full)
      groups.set(id, g)
    }
    const sorted = [...groups.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (let i = 0; i < sorted.length; i += 1) {
      const g = sorted[i]
      if (i >= keepWatchIds || now - g.mtimeMs > maxAgeMs) {
        for (const f of g.files) { try { rmSync(f, { force: true }) } catch {} }
      }
    }
  } catch {
    // Best-effort cleanup only.
  }
}

function isPidAlive(pid) {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return Boolean(err && err.code === 'EPERM')
  }
}

function activeRunning() {
  for (const [key, record] of running.entries()) {
    if (!isPidAlive(record.launcherPid) && !isPidAlive(record.windowPid)) {
      running.delete(key)
    }
  }
  return [...running.values()]
}

/**
 * Start a command and move its window onto the configured display.
 * @param {object} input launch options
 * @returns {Promise<object>} launch result
 */
async function launch(input) {
  const config = readConfig()
  const explicitCommand = String(input.command || '').trim()
  const command = explicitCommand || String(config.lastCommand || '').trim()
  if (command === '') throw new Error('command is required: pass the program or shell command that opens the test window')
  const explicitCwd = String(input.cwd || '').trim()
  if (explicitCwd !== '' && !existsSync(explicitCwd)) {
    throw new Error(`cwd does not exist: ${explicitCwd}`)
  }
  const cwd = explicitCwd !== ''
    ? explicitCwd
    : (explicitCommand === '' && config.lastCwd && existsSync(config.lastCwd) ? String(config.lastCwd).trim() : '')
  const displays = await listDisplays()
  const display = pickDisplay(displays, config, input.displayIndex)
  if (!display) throw new Error('no display found on this machine')

  const maximize = input.maximize === undefined ? Boolean(config.maximize) : Boolean(input.maximize)
  const topMost = input.topMost === undefined ? Boolean(config.topMost) : Boolean(input.topMost)
  const focus = resolveFocus(input, config)
  const focusIdleMs = Math.max(0, Math.min(
    Number.isFinite(Number(input.focusIdleMs)) ? Number(input.focusIdleMs) : Number(config.focusIdleMs ?? 1500),
    60000,
  ))
  const timeoutMs = input.timeoutMs !== undefined && input.timeoutMs !== null && input.timeoutMs !== '' && Number.isFinite(Number(input.timeoutMs))
    ? Number(input.timeoutMs)
    : Number(config.timeoutMs)
  const settleMs = input.settleMs !== undefined && input.settleMs !== null && input.settleMs !== '' && Number.isFinite(Number(input.settleMs))
    ? Math.max(0, Math.min(Number(input.settleMs), 15000))
    : Math.max(0, Math.min(Number(config.settleMs ?? 6000), 15000))
  const titleContains = String(input.titleContains || '')

  const watchDir = join(stateDir(), 'watch')
  mkdirSync(watchDir, { recursive: true })
  pruneWatchDir(watchDir)
  const watchId = `${Date.now()}-${Math.round(Math.random() * 1e6)}`
  const outFile = join(watchDir, `${watchId}.result.json`)
  const spawnFile = join(watchDir, `${watchId}.spawn.json`)
  const specFile = join(watchDir, `${watchId}.spec.json`)
  const logFile = join(watchDir, `${watchId}.log`)
  const readyFile = `${outFile}.ready`
  for (const path of [outFile, spawnFile, specFile, readyFile]) {
    try { rmSync(path, { force: true }) } catch { /* ignore */ }
  }

  const finalCommand = withDisplayHint(command, display, input.displayHint)
  const clampedTimeoutMs = Math.max(1000, Math.min(timeoutMs, 120000))
  const spec = {
    outFile,
    spawnFile,
    command: finalCommand,
    cwd,
    titleContains,
    x: display.workX,
    y: display.workY,
    w: display.workWidth,
    h: display.workHeight,
    maximize,
    topMost,
    focus,
    idleMs: Math.round(focusIdleMs),
    timeoutMs: clampedTimeoutMs,
    settleMs: Math.round(settleMs),
    includeChildren: true,
  }
  writeFileSync(specFile, JSON.stringify(spec), 'utf8')

  const logFd = openSync(logFile, 'a')
  let watcher
  try {
    watcher = spawn(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(SCRIPT_DIR, 'watch-window.ps1'), '-SpecFile', specFile],
      { windowsHide: true, stdio: ['ignore', logFd, logFd] },
    )
    watcher.unref()
  } finally {
    try { closeSync(logFd) } catch { /* ignore */ }
  }
  const helperReady = await waitForFile(readyFile, 8000)
  const launched = helperReady ? await readSpawn(spawnFile, 8000) : null
  if (!helperReady) {
    throw new Error(`the window helper did not start; check ${logFile}`)
  }
  if (launched && launched.ok === false) {
    throw new Error(`the command could not be started: ${launched.error || 'unknown error'}`)
  }
  const launcherPid = launched && Number.isFinite(Number(launched.pid)) ? Number(launched.pid) : NaN

  const startedAt = new Date().toISOString()
  const record = {
    watchId,
    launcherPid,
    windowPid: NaN,
    command: finalCommand,
    cwd,
    startedAt,
    displayIndex: display.index,
    device: display.device,
    window: null,
  }

  let window = null
  try {
    window = await readWatcherResult(outFile, Math.max(20000, clampedTimeoutMs + Math.round(settleMs) + 25000))
  } catch (error) {
    window = { ok: false, reason: 'helper-failed', error: error instanceof Error ? error.message : String(error) }
  }

  if (window && window.ok) {
    record.window = window
    record.windowPid = Number.isFinite(Number(window.pid)) ? Number(window.pid) : NaN
    running.set(watchId, record)
  }

  writeConfig({
    lastCommand: command,
    lastCwd: cwd,
    displayIndex: display.index,
    device: display.device,
  })

  const notes = []
  if (window && window.ok && window.maximizeFellBack) {
    notes.push(`窗口已经摆在显示器 ${display.index} 内，但这个程序会覆盖自己保存的最大化状态，所以用的是铺满工作区的普通窗口（${window.width}×${window.height} @ ${window.x},${window.y}）。`)
  }
  if (window && window.ok && window.console) {
    notes.push(`只找到了启动它的控制台窗口，已经摆到显示器 ${display.index}。如果程序自己打开了界面窗口，用 titleContains 指定那个窗口的标题。`)
  }
  if (window && window.ok && window.userMoved) {
    notes.push('你自己拖动过这个窗口，插件已经停手，位置以你拖的为准。')
  }
  if (window && window.ok && focus !== 'never' && window.focusGiven === false && window.focus === 'idle') {
    notes.push('窗口已就位，但你刚才正在用键盘/鼠标，所以没有抢焦点——需要时点它一下即可。')
  }

  return {
    ok: Boolean(window && window.ok),
    launcherPid,
    command: finalCommand,
    cwd,
    startedAt,
    display,
    focus,
    window,
    note: notes.length > 0 ? notes.join(' ') : undefined,
    hint: window && window.ok
      ? undefined
      : window && window.reason === 'spawn-failed'
        ? `命令没能启动：${window.error || '未知错误'}。检查一下命令路径、工作目录和权限。`
        : window && window.reason === 'command-failed'
          ? `命令立刻就退出了（退出码 ${window.exitCode}），没有打开任何窗口——通常是路径写错、脚本里某行报错，或者程序自己启动失败。先手动跑一遍看它输出什么。`
          : window && window.reason === 'outside-target-display'
          ? `窗口已经打开，但没能在显示器 ${display.index} 内摆正（实际矩形 ${window.width}×${window.height} @ ${window.x},${window.y}，目标 ${display.workX},${display.workY} ${display.workWidth}×${display.workHeight}）。这个程序会覆盖自己保存的窗口位置；可以试试把设置里的「最大化」关掉，或换用 titleContains 命中它真正的主窗口。`
          : window && window.reason === 'window-closed'
            ? '窗口出现过，但随即关闭了——通常是程序启动失败或自己退出；可以先手动跑一遍这条命令看它报什么错。'
            : window && window.reason === 'watcher-timeout'
              ? `监听进程没有在 ${Math.round((timeoutMs + 15000) / 1000)} 秒内回报结果，可能是 PowerShell 被安全软件拦住。先手动跑一遍这条命令，看窗口是不是根本没起来。`
              : `命令已经启动，但在 ${Math.round(timeoutMs / 1000)} 秒内没有出现可见窗口。启动脚本（.bat / npm / steam:// 之类）常常在几秒后才拉起真正的程序，可以把 timeoutMs 调大；如果窗口的进程不属于这条命令（例如交给 explorer 打开），用 titleContains 按标题命中它。`,
  }
}

/**
 * Stop every window this plugin started.
 * @returns {Promise<object>} stop result
 */
async function stopAll() {
  const stopped = []
  const pids = new Set()
  for (const [key, record] of running.entries()) {
    running.delete(key)
    for (const pid of [record.windowPid, record.launcherPid]) {
      const n = Number(pid)
      if (Number.isFinite(n) && n > 0) pids.add(n)
    }
  }
  for (const pid of pids) {
    await new Promise((resolve) => {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve())
    })
    stopped.push(pid)
  }
  return { ok: true, stopped }
}

/** Current state for the settings page. */
async function state() {
  const config = readConfig()
  let displays = []
  let error = null
  try {
    displays = await listDisplays()
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  if (displays.length > 0 && !displays.some(item => item.index === config.displayIndex)) {
    const fallback = displays.find(item => item.primary) || displays[0]
    config.displayIndex = fallback.index
    config.device = fallback.device
  }
  const live = activeRunning()
  return {
    ok: error === null,
    error,
    config,
    displays,
    running: live,
  }
}

/** The `/state` route. */
function stateRoute(ctx) {
  return {
    kind: 'exact',
    path: API_PREFIX + '/state',
    handler: async (req, res) => {
      if (rejectUntrusted(ctx, req, res)) return
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        writeJson(res, 405, { ok: false, error: 'GET or HEAD required' })
        return
      }
      try {
        writeJson(res, 200, await state())
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }
}

/** The `/config` route. */
function configRoute(ctx) {
  return {
    kind: 'exact',
    path: API_PREFIX + '/config',
    handler: async (req, res) => {
      if (rejectUntrusted(ctx, req, res, { requireJson: req.method === 'POST' })) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      try {
        const body = await readJsonBody(req)
        const patch = {}
        const isNum = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))
        if (isNum(body.displayIndex)) patch.displayIndex = Number(body.displayIndex)
        if (typeof body.device === 'string') patch.device = body.device
        if (typeof body.maximize === 'boolean') patch.maximize = body.maximize
        if (typeof body.topMost === 'boolean') patch.topMost = body.topMost
        if (typeof body.focus === 'string' && FOCUS_POLICIES.includes(body.focus)) patch.focus = body.focus
        // Older settings pages only knew the boolean.
        if (typeof body.foreground === 'boolean') patch.focus = body.foreground ? 'always' : 'never'
        if (isNum(body.focusIdleMs)) patch.focusIdleMs = Math.max(0, Math.min(Number(body.focusIdleMs), 60000))
        if (isNum(body.timeoutMs)) patch.timeoutMs = Math.max(1000, Math.min(Number(body.timeoutMs), 120000))
        if (isNum(body.settleMs)) patch.settleMs = Math.max(0, Math.min(Number(body.settleMs), 15000))
        if (typeof body.lastCommand === 'string') patch.lastCommand = body.lastCommand
        if (typeof body.lastCwd === 'string') patch.lastCwd = body.lastCwd
        writeJson(res, 200, { ok: true, config: writeConfig(patch) })
      } catch (error) {
        writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }
}

/** The `/launch` route. */
function launchRoute(ctx) {
  return {
    kind: 'exact',
    path: API_PREFIX + '/launch',
    handler: async (req, res) => {
      if (rejectUntrusted(ctx, req, res, { requireJson: req.method === 'POST' })) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      try {
        const body = await readJsonBody(req)
        const result = await launch(body)
        writeJson(res, 200, { ...result, running: activeRunning() })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }
}

/** The `/stop` route. */
function stopRoute(ctx) {
  return {
    kind: 'exact',
    path: API_PREFIX + '/stop',
    handler: async (req, res) => {
      if (rejectUntrusted(ctx, req, res, { requireJson: req.method === 'POST' })) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      try {
        writeJson(res, 200, await stopAll())
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }
}

/** The `open_test_window` tool definition handed to the agent runtime. */
function openTestWindowTool() {
  return {
    name: 'open_test_window',
    description: 'Start a program and put its window on the display the user picked in dsh Settings → 测试窗口. This is the ONLY way to open a visible window on this machine: do not launch windows with the shell (`start`, `cmd /c`, `npm run dev`, `powershell -Command Start-Process`) — those land on the primary display, over the dsh window, flash a console and steal the keyboard. Use it for any game, editor, engine, preview, GUI tool or long-running app the user wants to look at (打开测试窗口 / 跑起来看看 / 启动游戏 / 打开某某程序 / 预览界面). The console is created hidden, so nothing flashes; focus follows the user setting unless overridden. Display, maximize, topmost, focus policy and timeout come from the user settings unless you pass them. Returns the display and the real window rectangle, or a hint when no window appeared.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Program or shell command that opens the window, for example "godot --path D:/GC/MyGame", "npm run dev" or "C:/tmp/run_game.cmd".',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory for the command.',
        },
        displayIndex: {
          type: 'number',
          description: 'Optional display index that overrides the user setting (1-based, as shown in Settings).',
        },
        titleContains: {
          type: 'string',
          description: 'Optional substring of the window title, needed when the command hands the window to another process (a browser opened through the shell).',
        },
        maximize: {
          type: 'boolean',
          description: 'Optional override: maximize the window after moving it.',
        },
        topMost: {
          type: 'boolean',
          description: 'Optional override: keep the window above other windows (always-on-top) after moving it.',
        },
        focus: {
          type: 'string',
          enum: FOCUS_POLICIES,
          description: 'Optional override of the focus policy: "never", "idle" (raise only when the user is not typing) or "always". Leave it out to use the user setting.',
        },
        foreground: {
          type: 'boolean',
          description: 'Deprecated alias for focus: true → "always", false → "never". Prefer `focus`.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Optional override: how long to wait for the window to appear, in milliseconds.',
        },
        settleMs: {
          type: 'number',
          description: 'Optional override: how long to keep correcting the window rectangle after it appears, in milliseconds (default 6000). Raise it for slow engines that restore their own window geometry.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => {
        const win = value && value.window ? value.window : null
        const display = value && value.display ? value.display : null
        if (win && win.userMoved) {
          return [{
            type: 'text',
            text: `窗口已打开，你手动拖过它，插件就不再校正位置了（当前 ${win.width}×${win.height} @ ${win.x},${win.y}）。${value && value.note ? value.note : ''}`,
          }]
        }
        if (win && win.ok) {
          const where = display
            ? `显示器 ${display.index}（${display.width}×${display.height} @ ${display.x},${display.y}）`
            : '目标显示器'
          const shape = win.zoomed
            ? '已最大化'
            : win.maximizeFellBack
              ? '已铺满工作区（最大化被程序覆盖）'
              : '普通窗口'
          const fit = win.inside === false ? '，但没能完全落在屏内' : '，已完全落在屏内'
          return [{
            type: 'text',
            text: `已在${where}打开「${win.title || '窗口'}」，${shape}，窗口矩形 ${win.width}×${win.height} @ ${win.x},${win.y}，进程 ${win.pid}${fit}${win.attempts > 1 ? `（校正 ${win.attempts} 次）` : ''}。`,
          }]
        }
        const reason = win && win.reason
        const why = reason === 'outside-target-display'
          ? '窗口起来了，但程序把自己的位置又改回去了。'
          : reason === 'window-closed'
            ? '窗口出现过又立刻关闭了，多半是程序自己启动失败。'
            : reason === 'command-failed'
              ? `命令立刻退出（退出码 ${win.exitCode}），没有窗口。`
              : reason === 'spawn-failed'
                ? '命令没能启动。'
                : reason === 'no-window' || reason === 'watcher-timeout'
                  ? '命令跑起来了，但没有等到可见窗口。'
                  : ''
        return [{
          type: 'text',
          text: `没能把窗口摆到目标显示器。${why}${value && value.hint ? ` ${value.hint}` : ''}`,
        }]
      },
    },
    execute: async (args) => {
      const result = await launch(args || {})
      // The runtime rejects tool output that is not lossless JSON, and an
      // `undefined` field (our `hint` when the window did appear) is exactly
      // what a JSON round-trip drops. Round-trip deliberately.
      return JSON.parse(JSON.stringify(result))
    },
    presentCall: (args) => ({
      card: 'generic',
      kind: 'write',
      title: `Open test window: ${args && args.command ? args.command : 'command'}`,
    }),
  }
}

/**
 * Host body: mount the JSON routes and the agent tool, then remember the shell
 * command so the settings page can offer it again.
 * @param {object} ctx host root context
 */
export function apply(ctx) {
  writeMarker('apply-start')
  let disposers = []
  try {
    disposers = [stateRoute(ctx), configRoute(ctx), launchRoute(ctx), stopRoute(ctx)].map(route => ctx.webServer.register(route))
  } catch (error) {
    writeMarker('register-failed', { error: error instanceof Error ? error.stack : String(error) })
    throw error
  }
  writeMarker('routes-registered')

  let toolDisposer = null
  try {
    if (ctx.tools && typeof ctx.tools.register === 'function') {
      toolDisposer = ctx.tools.register(openTestWindowTool())
      writeMarker('tool-registered')
    }
  } catch (error) {
    // The settings page still works without the tool; record why it is missing.
    writeMarker('tool-register-failed', { error: error instanceof Error ? error.stack : String(error) })
  }

  // A standing line in every session's system prompt. Without it the agent only
  // reaches for this tool when the user spells it out; with it, "跑起来看看"
  // already lands on the right display instead of over the dsh window.
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['systemPrompt'], promptCtx => {
        promptCtx.effect(() => promptCtx.systemPrompt.section({
          name: 'dsh-test-window/launching-windows',
          order: 62,
          interpolate: false,
          text: [
            '## 打开窗口 / 启动程序（dsh-test-window）',
            '用户要在这台机器上看东西时（游戏、引擎、编辑器、预览、GUI 工具、长时间运行的程序），用 `open_test_window` 启动，不要让 shell 去开窗口（`start`、`cmd /c`、`npm run dev`、`Start-Process` 之类）——那样窗口会盖在 DSH 上、落在主屏，还会闪一下控制台并抢走键盘焦点。',
            '显示器、是否最大化、置顶、焦点策略、超时都取用户在「设置 → 测试窗口」里的选择，不必显式传参；只有用户明确指定某块屏时才传 `displayIndex`。',
            '命令在后台启动、控制台默认隐藏；工具会返回窗口实际所在的显示器与矩形，失败时给出原因，按提示调整 `titleContains` / `timeoutMs` / `settleMs` 再试。',
          ].join('\n'),
        }), 'dsh-test-window: window launching guidance')
      })
      writeMarker('prompt-section-registered')
    }
  } catch (error) {
    writeMarker('prompt-section-failed', { error: error instanceof Error ? error.stack : String(error) })
  }

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // Route already gone.
      }
    }
    if (typeof toolDisposer === 'function') {
      try {
        toolDisposer()
      } catch {
        // Tool already gone.
      }
    }
  }, 'dsh-test-window: routes and tool')
}
