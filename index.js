import { appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'

export const name = 'dsh-badge'

/**
 * Two halves, two different windows onto the same event.
 *
 * The browser half draws the tab icon and plays the chime, because the favicon
 * and the audio device belong to the page.
 *
 * The desktop half draws the taskbar overlay. Electron's setOverlayIcon is out
 * of reach here: the host runs in its own process and the window with the
 * taskbar button belongs to another one. Windows still lets any process paint
 * that overlay through ITaskbarList3 given the HWND, so this half spawns
 * taskbar.ps1, feeds it turn events, and lets it own the count and the
 * foreground rule.
 *
 * Every default here is mirrored in client.js. The client reads the raw patch
 * config and applies its own fallbacks, because a client bundle can load
 * before the host ever validates the schema.
 *
 * Only `volatile()` fields reach the settings service: the Host serves a
 * namespace for this entry only while at least one field is volatile, and the
 * settings card binds to that namespace.
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(true)
    .description('Turn the whole plugin on or off.'),
  badge: Schema.boolean().default(true)
    .description('Draw the unread count on the tab icon (favicon).'),
  titlePrefix: Schema.boolean().default(true)
    .description('Prefix the document title with "(N) " while there are unread turns.'),
  sound: Schema.boolean().default(true).volatile()
    .description('Play a chime when a turn finishes.'),
  soundPreset: Schema.string().default('chime').volatile()
    .description('Built-in tone: "chime" (two-note bell), "beep" (single square blip) or "rise" (three ascending notes).'),
  soundUrl: Schema.string().default('')
    .description('Optional audio URL. When set, it replaces the built-in tone.'),
  volume: Schema.number().default(0.5).volatile()
    .description('Chime volume, 0 to 1.'),
  minTurnDurationMs: Schema.number().default(1000).volatile()
    .description('Ignore turns shorter than this, so quick replies stay silent.'),
  clearOnFocus: Schema.boolean().default(true).volatile()
    .description('Reset the unread count when the tab regains focus.'),
  errorSound: Schema.boolean().default(false)
    .description('Play a lower two-tone alert when a turn fails.'),
  badgeColor: Schema.string().default('#f5455c').volatile()
    .description('Hex colour of the badge disc, for example #f5455c.'),
  badgePosition: Schema.string().default('br').volatile()
    .description('Corner the badge sits in: "br" bottom-right, "tr" top-right.'),
  desktopBadge: Schema.boolean().default(true).volatile()
    .description('Windows only: paint the count on the app taskbar button through taskbar.ps1.'),
  desktopBadgeWindow: Schema.string().default('DeepSeek Harness')
    .description('Process name whose window carries the taskbar button.'),
  desktopBadgeClearOnFocus: Schema.boolean().default(true).volatile()
    .description('Clear the unread taskbar count when the window comes to the foreground.'),
  debugLog: Schema.string().default('')
    .description('Optional file path. When set, the host appends one line every time this plugin loads, which is how you tell a missing badge apart from a plugin that never mounted.'),
})

/* ------------------------------------------------------------------ taskbar */

// A helper that dies right after it starts — PowerShell blocked by policy, a
// missing script — would otherwise be respawned by the next tick, twice a
// second, forever. Three quick deaths park the helper for five minutes.
const SPAWN_FAILURE_WINDOW_MS = 5000
const SPAWN_FAILURE_LIMIT = 3
const SPAWN_PARK_MS = 5 * 60 * 1000
const BROWSER_ASK_EXPIRY_MS = 2 * 60 * 1000
function helperScript() {
  return fileURLToPath(new URL('./taskbar.ps1', import.meta.url))
}

// A volatile field does not arrive as a plain value: the loader hands the
// plugin a reference with get(). Reading it directly yields the object, and
// every colour check silently fell back to the default.
function readConfigValue(config, name, fallback) {
  if (!config) return fallback
  const raw = config[name]
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'object' && typeof raw.get === 'function') {
    try {
      const resolved = raw.get()
      return resolved === undefined ? fallback : resolved
    } catch {
      return fallback
    }
  }
  return raw
}

function badgeColorOf(config) {
  const value = String(readConfigValue(config, 'badgeColor', '') || '')
  return /^#[0-9a-f]{3,8}$/i.test(value) ? value : '#f5455c'
}

// The browser half skips child sessions; the host sees the same fact on the
// agent's session header. A subagent carries origin "subagent", and any child
// session — an Agent Team teammate included — carries `parentSession` and a
// delegation depth above zero. The header uses those names, not the summary's
// `parentSessionId`.
function isChildHeader(header) {
  if (!header) return false
  if (header.origin === 'subagent') return true
  if (header.parentSession) return true
  if (header.parentSessionId) return true
  if (header.parentId) return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  return false
}

function isChildAgent(agent) {
  try {
    return isChildHeader(agent && agent.session && agent.session.header)
  } catch {
    return false
  }
}

function createTaskbarWriter(config) {
  let child = null
  let stopping = null
  let completed = 0
  let acknowledged = 0
  let asking = false
  let sent = ''
  let color
  let scheduled = false
  let disposed = false
  let failures = 0
  let parkedUntil = 0

  const enabled = () => readConfigValue(config, 'desktopBadge', true) !== false
  const needed = () => completed > acknowledged || asking

  function terminate(helper) {
    try {
      helper.kill()
    } catch {
      // The helper may have exited between a pipe failure and cleanup.
    }
  }

  function noteFailure(started) {
    if (Date.now() - started > SPAWN_FAILURE_WINDOW_MS) {
      failures = 0
    } else if (++failures >= SPAWN_FAILURE_LIMIT) {
      parkedUntil = Date.now() + SPAWN_PARK_MS
      failures = 0
    }
  }

  function start() {
    if (stopping || Date.now() < parkedUntil) return
    const started = Date.now()
    color = badgeColorOf(config)
    let helper
    try {
      helper = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', helperScript(),
        '-WindowMatch', config.desktopBadgeWindow || 'DeepSeek Harness',
        '-BadgeColor', color, '-ParentPid', String(process.pid),
      ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    } catch {
      noteFailure(started)
      return
    }

    child = helper
    sent = ''
    log(`helper-spawn badgeColor=${color} pid=${helper.pid}\n`)
    let remaining = ''
    helper.stdout.on('data', (chunk) => {
      const text = String(chunk)
      log(text)
      if (child !== helper) return
      const lines = (remaining + text).split('\n')
      remaining = lines.pop()
      for (const line of lines) {
        const cleared = /^state=acknowledged through=(\d+)\s*$/.exec(line)
        if (cleared) acknowledged = Math.max(acknowledged, Math.min(completed, Number(cleared[1])))
        if (line.startsWith('state=error ')) sent = ''
      }
    })
    const failed = () => {
      if (child !== helper) return
      child = null
      noteFailure(started)
    }
    helper.on('error', failed)
    helper.on('exit', () => {
      if (stopping === helper) stopping = null
      failed()
    })
    helper.on('close', () => {
      if (stopping === helper) stopping = null
    })
    // A write may fail asynchronously after the child closes its pipe.
    helper.stdin.on('error', () => {
      if (child !== helper) return
      failed()
      terminate(helper)
    })
    helper.stdin.on('drain', flush)
  }

  function log(text) {
    if (!config.debugLog) return
    try {
      appendFileSync(config.debugLog, text)
    } catch {
      // Diagnostics must not interrupt notifications.
    }
  }

  function write(command) {
    const helper = child
    if (!helper || helper.stdin.writableNeedDrain) return false
    try {
      helper.stdin.write(command + '\n')
      return true
    } catch {
      if (child === helper) {
        child = null
        noteFailure(Date.now())
        terminate(helper)
      }
      return false
    }
  }

  function flush() {
    if (disposed || !enabled()) return
    if (!child && needed()) start()
    if (!child) return

    const nextColor = badgeColorOf(config)
    if (color !== nextColor && write('color ' + nextColor)) color = nextColor

    // A replacement helper gets the full state. The two monotonic counts let
    // a foreground clear acknowledge only the turns it had seen at that point.
    const snapshot = `sync ${completed} ${acknowledged} ${asking ? 1 : 0}`
    if (snapshot !== sent && write(snapshot)) sent = snapshot
  }

  function schedule() {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      flush()
    })
  }

  function stop() {
    const helper = child
    child = null
    if (!helper) return
    stopping = helper
    const timer = setTimeout(() => terminate(helper), 1500)
    timer.unref?.()
    helper.once('exit', () => clearTimeout(timer))
    helper.once('close', () => clearTimeout(timer))
    // This also closes stdin if the helper exits before reading quit.
    try {
      helper.stdin.end('quit\n')
    } catch {
      // The timeout reaps a helper whose stdin closed early.
    }
  }

  return {
    complete() {
      if (disposed || !enabled()) return
      completed += 1
      schedule()
    },
    setAsking(next) {
      if (asking === next) return
      asking = next
      schedule()
    },
    tick() {
      if (!enabled()) {
        acknowledged = completed
        stop()
        return
      }
      flush()
      if (needed()) {
        const clearOnFocus = readConfigValue(config, 'desktopBadgeClearOnFocus', true) !== false
        write(clearOnFocus ? 'tick' : 'tick keep-count')
      }
    },
    dispose() {
      disposed = true
      stop()
    },
  }
}

function watchTurnsForTaskbar(ctx, config) {
  const taskbar = createTaskbarWriter(config)
  const startedAt = new Map()

  // Two sources can mean "the user is being asked something": an approval, which
  // the host sees as a session event pair, and anything the browser knows about
  // — a question card, for instance — which the host cannot see at all.
  const approvalSessions = new Set()
  const askingBrowsers = new Map()
  let legacyBrowserAsking = false

  function publishAsking() {
    taskbar.setAsking(legacyBrowserAsking || askingBrowsers.size > 0 || approvalSessions.size > 0)
  }

  ctx.on('session/event', (session, event) => {
    const type = event && event.type
    if (type !== 'approval/asked' && type !== 'approval/decided') return
    const sessionId = session && session.header && session.header.id
    if (!sessionId) return
    if (isChildHeader(session.header)) return

    if (type === 'approval/asked') approvalSessions.add(sessionId)
    else approvalSessions.delete(sessionId)
    publishAsking()
  })

  // The browser half posts the aggregate here. It is the only channel from the
  // page to this process, and a question never reaches the host any other way.
  function watchBrowserAsking(browserCtx) {
    if (!browserCtx || typeof browserCtx.inject !== 'function') return
    try {
      browserCtx.inject(['webServer'], (child) => {
        const server = child && child.webServer
        if (!server || typeof server.register !== 'function') return
        const dispose = server.register({
          kind: 'exact',
          path: '/dsh-badge/api/asking',
          handler: (req, res) => {
            const peer = req.socket && req.socket.remoteAddress
            const sameSite = req.headers['sec-fetch-site'] !== 'cross-site'
            const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1'
            if (req.method !== 'POST' || !sameSite || !loopback) {
              res.writeHead(req.method === 'POST' ? 403 : 405)
              res.end()
              return
            }
            let body = ''
            req.on('data', (chunk) => {
              body += chunk
              // The payload is one boolean; anything larger is not us.
              if (body.length > 512) req.destroy()
            })
            req.on('end', () => {
              try {
                const { asking, source } = JSON.parse(body)
                if (typeof asking !== 'boolean') throw new Error('Expected a boolean')
                if (source === undefined) {
                  legacyBrowserAsking = asking
                } else {
                  if (typeof source !== 'string' || !/^[a-z0-9-]{1,64}$/.test(source)) {
                    throw new Error('Invalid browser source')
                  }
                  if (asking) askingBrowsers.set(source, Date.now() + BROWSER_ASK_EXPIRY_MS)
                  else askingBrowsers.delete(source)
                }
              } catch {
                res.writeHead(400)
                res.end()
                return
              }
              publishAsking()
              res.writeHead(204)
              res.end()
            })
          },
        })
        browserCtx.effect(() => () => dispose())
      })
    } catch {
      // No web server in this deployment: the tab still shows the question mark.
    }
  }

  ctx.on('agent/status', ({ agent, status }) => {
    // A subagent's turn is internal work the user never sees as a session, and
    // the browser half already skips those rows. Counting them here made the
    // taskbar number run ahead of the tab number.
    if (isChildAgent(agent)) return

    if (status === 'running') {
      if (!startedAt.has(agent)) startedAt.set(agent, Date.now())
      return
    }
    const started = startedAt.get(agent)
    startedAt.delete(agent)
    // Failed turns also transition to idle. Count the terminal transition once.
    if (started == null) return
    const duration = Number(readConfigValue(config, 'minTurnDurationMs', 1000))
    const minDuration = Number.isFinite(duration) ? duration : 1000
    if (Date.now() - started < minDuration) return
    taskbar.complete()
  })

  ctx.on('agent/disposed', ({ agent }) => {
    startedAt.delete(agent)
    // A turn can be disposed while an approval is still open; the session id
    // must not sit in the set forever.
    const sessionId = agent && agent.session && agent.session.header && agent.session.header.id
    if (sessionId && approvalSessions.delete(sessionId)) publishAsking()
  })

  const tick = setInterval(() => {
    if (askingBrowsers.size > 0) {
      const now = Date.now()
      for (const [source, expiry] of askingBrowsers) {
        if (expiry <= now) askingBrowsers.delete(source)
      }
      publishAsking()
    }
    taskbar.tick()
  }, 800)
  tick.unref?.()
  ctx.effect(() => () => {
    clearInterval(tick)
    taskbar.dispose()
  })

  watchBrowserAsking(ctx)
}

/* -------------------------------------------------------------------- apply */

export function apply(ctx, config) {
  // Log once at debug level so a plugin inventory page can show that the
  // config reached this half.
  try {
    ctx?.logger?.debug?.('dsh-badge: loaded with %o', config)
  } catch {
    // A logger must never take the plugin down.
  }

  // Load marker: an install that silently did not mount looks exactly like a
  // browser that refused the favicon or the audio. One appended line tells
  // the two apart.
  try {
    if (config?.debugLog) {
      appendFileSync(
        config.debugLog,
        `loaded ${new Date().toISOString()} pid=${process.pid} badgeColor=${String(readConfigValue(config, 'badgeColor', ''))} keys=${Object.keys(config).join('|')}\n`,
      )
    }
  } catch {
    // A diagnostic must never take the plugin down either.
  }

  if (process.platform !== 'win32') return
  // `desktopBadge` is not checked here on purpose: it is volatile, and the
  // watch has to exist to notice it being switched back on.
  if (config?.enabled === false) return

  try {
    watchTurnsForTaskbar(ctx, config || {})
  } catch (error) {
    try {
      ctx?.logger?.warn?.('dsh-badge: taskbar badge unavailable: %s', error?.message)
    } catch {
      // Nothing left to report to.
    }
  }
}
