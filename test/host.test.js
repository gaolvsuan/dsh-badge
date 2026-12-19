import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const indexPath = path.join(here, '..', 'index.js')

// Exercise the helper's real PowerShell protocol without a live DSH window.
function applyIsolated(mod, ctx, config) {
  mod.apply(ctx, { ...config, desktopBadgeWindow: `dsh-badge-test-${process.pid}` })
}

function createCtx() {
  const handlers = new Map()
  const disposers = []
  const routes = []
  return {
    routes,
    // The browser channel is an HTTP route on this deployment's web server.
    inject(deps, fn) {
      if (!deps.includes('webServer')) return
      fn({
        webServer: {
          register(route) {
            routes.push(route)
            return () => {}
          },
        },
      })
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    emit(event, ...payload) {
      for (const fn of handlers.get(event) || []) fn(...payload)
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    dispose() {
      while (disposers.length) disposers.pop()()
    },
    logger: { debug() {}, warn() {} },
  }
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return predicate()
}

test('the sound and focus-clear switches are writable by the settings form', async () => {
  const { Config } = await import(pathToFileURL(indexPath).href)
  for (const key of ['sound', 'clearOnFocus']) {
    assert.equal(Config.dict[key].meta.volatile, true, key)
    assert.equal(Config.dict[key].meta.default, true, key)
  }
})

test('a finished turn reaches the taskbar helper', { skip: process.platform !== 'win32' }, async (t) => {
  let mod
  try {
    mod = await import(pathToFileURL(indexPath).href)
  } catch (error) {
    t.skip(`host half needs @deepseek-ai/schemastery: ${error.message}`)
    return
  }

  const logPath = path.join(os.tmpdir(), `dsh-badge-host-${process.pid}.log`)
  fs.rmSync(logPath, { force: true })

  const ctx = createCtx()
  const agent = {}

  applyIsolated(mod, ctx, {
    minTurnDurationMs: 0,
    debugLog: logPath,
    desktopBadgeClearOnFocus: false,
    // The loader hands volatile fields over as references with get().
    badgeColor: { get: () => '#3b82f6' },
  })

  try {
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/status', { agent, status: 'idle' })

    const shown = await waitFor(() => {
      try {
        return fs.readFileSync(logPath, 'utf8').includes('state=no-window count=1 asking=0')
      } catch {
        return false
      }
    }, 20_000)

    assert.ok(shown, `helper never accepted the completed turn; log:\n${readLog(logPath)}`)
    assert.ok(
      readLog(logPath).includes('helper-spawn badgeColor=#3b82f6'),
      `helper started without the configured colour; log:\n${readLog(logPath)}`,
    )
  } finally {
    ctx.dispose()
    fs.rmSync(logPath, { force: true })
  }
})

test('short successful and failed turns stay below the taskbar threshold', { skip: process.platform !== 'win32' }, async (t) => {
  let mod
  try {
    mod = await import(pathToFileURL(indexPath).href)
  } catch (error) {
    t.skip(`host half needs @deepseek-ai/schemastery: ${error.message}`)
    return
  }

  const logPath = path.join(os.tmpdir(), `dsh-badge-skip-${process.pid}.log`)
  fs.rmSync(logPath, { force: true })

  const ctx = createCtx()
  const agent = {}

  applyIsolated(mod, ctx, {
    minTurnDurationMs: 60_000,
    debugLog: logPath,
    desktopBadgeClearOnFocus: false,
  })

  try {
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/status', { agent, status: 'idle' })
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/error', { agent, error: new Error('failed immediately') })
    ctx.emit('agent/status', { agent, status: 'idle' })

    await new Promise((resolve) => setTimeout(resolve, 3000))
    assert.ok(!readLog(logPath).includes('helper-spawn'), 'short turns must stay quiet')
  } finally {
    ctx.dispose()
    fs.rmSync(logPath, { force: true })
  }
})

test('subagent turns never raise the taskbar badge', { skip: process.platform !== 'win32' }, async (t) => {  let mod
  try {
    mod = await import(pathToFileURL(indexPath).href)
  } catch (error) {
    t.skip(`host half needs @deepseek-ai/schemastery: ${error.message}`)
    return
  }

  const logPath = path.join(os.tmpdir(), `dsh-badge-subagent-${process.pid}.log`)
  fs.rmSync(logPath, { force: true })

  const ctx = createCtx()
  const subagent = { session: { header: { origin: 'subagent' } } }
  // An Agent Team teammate has no origin: the header carries parentSession.
  const teammate = { session: { header: { parentSession: 'session-49afb6c6', delegationDepth: 1 } } }

  applyIsolated(mod, ctx, {
    minTurnDurationMs: 0,
    debugLog: logPath,
    desktopBadgeClearOnFocus: false,
  })

  try {
    ctx.emit('agent/status', { agent: subagent, status: 'running' })
    ctx.emit('agent/status', { agent: subagent, status: 'idle' })
    ctx.emit('agent/status', { agent: teammate, status: 'running' })
    ctx.emit('agent/status', { agent: teammate, status: 'idle' })

    await new Promise((resolve) => setTimeout(resolve, 2500))
    assert.ok(!readLog(logPath).includes('helper-spawn'), 'a child turn must not start the helper')
  } finally {
    ctx.dispose()
    fs.rmSync(logPath, { force: true })
  }
})

test('a colour change reaches a running helper without a reload', { skip: process.platform !== 'win32' }, async (t) => {
  let mod
  try {
    mod = await import(pathToFileURL(indexPath).href)
  } catch (error) {
    t.skip(`host half needs @deepseek-ai/schemastery: ${error.message}`)
    return
  }

  const logPath = path.join(os.tmpdir(), `dsh-badge-recolour-${process.pid}.log`)
  fs.rmSync(logPath, { force: true })

  const ctx = createCtx()
  const agent = {}
  let colour = '#3b82f6'

  applyIsolated(mod, ctx, {
    minTurnDurationMs: 0,
    debugLog: logPath,
    desktopBadgeClearOnFocus: false,
    badgeColor: { get: () => colour },
  })

  try {
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/status', { agent, status: 'idle' })
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/status', { agent, status: 'idle' })

    const painted = await waitFor(() => readLog(logPath).includes('state=no-window count=2 asking=0'), 20_000)
    assert.ok(painted, `helper never received the count; log:\n${readLog(logPath)}`)

    colour = '#10b981'
    const repainted = await waitFor(
      () => (readLog(logPath).match(/state=no-window count=2 asking=0/g) || []).length >= 2,
      8_000,
    )
    assert.ok(repainted, `helper never repainted after the colour changed; log:\n${readLog(logPath)}`)
  } finally {
    ctx.dispose()
    fs.rmSync(logPath, { force: true })
  }
})

test('the taskbar switch off never spawns a helper', { skip: process.platform !== 'win32' }, async (t) => {
  let mod
  try {
    mod = await import(pathToFileURL(indexPath).href)
  } catch (error) {
    t.skip(`host half needs @deepseek-ai/schemastery: ${error.message}`)
    return
  }

  const logPath = path.join(os.tmpdir(), `dsh-badge-off-${process.pid}.log`)
  fs.rmSync(logPath, { force: true })

  const ctx = createCtx()
  applyIsolated(mod, ctx, {
    minTurnDurationMs: 0,
    desktopBadge: false,
    debugLog: logPath,
    desktopBadgeClearOnFocus: false,
  })

  try {
    const agent = { session: { header: {} } }
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/status', { agent, status: 'idle' })

    await new Promise((resolve) => setTimeout(resolve, 2500))
    const log = readLog(logPath)
    assert.ok(!log.includes('helper-spawn'), 'no helper may be spawned while the switch is off')
    assert.ok(!log.includes('state=no-window'), 'the helper must receive no badge while the switch is off')
  } finally {
    ctx.dispose()
    fs.rmSync(logPath, { force: true })
  }
})

test('switching the taskbar badge off stops a running helper', { skip: process.platform !== 'win32' }, async (t) => {
  let mod
  try {
    mod = await import(pathToFileURL(indexPath).href)
  } catch (error) {
    t.skip(`host half needs @deepseek-ai/schemastery: ${error.message}`)
    return
  }

  const logPath = path.join(os.tmpdir(), `dsh-badge-toggle-${process.pid}.log`)
  fs.rmSync(logPath, { force: true })

  // A volatile reference: the switch reports its accepted value as it changes.
  let switchOn = true
  const ctx = createCtx()
  applyIsolated(mod, ctx, {
    minTurnDurationMs: 0,
    desktopBadge: { get: () => switchOn },
    debugLog: logPath,
    desktopBadgeClearOnFocus: false,
  })

  try {
    const agent = { session: { header: {} } }
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/status', { agent, status: 'idle' })

    const painted = await waitFor(() => readLog(logPath).includes('state=no-window count=1 asking=0'), 8_000)
    assert.ok(painted, `the helper never received the badge; log:\n${readLog(logPath)}`)

    switchOn = false
    const quit = await waitFor(() => readLog(logPath).includes('state=bye'), 8_000)
    assert.ok(quit, `the helper kept running after the switch went off; log:\n${readLog(logPath)}`)
  } finally {
    ctx.dispose()
    fs.rmSync(logPath, { force: true })
  }
})

test('the taskbar keeps showing a question while other turns finish', { skip: process.platform !== 'win32' }, async (t) => {
  let mod
  try {
    mod = await import(pathToFileURL(indexPath).href)
  } catch (error) {
    t.skip(`host half needs @deepseek-ai/schemastery: ${error.message}`)
    return
  }

  const logPath = path.join(os.tmpdir(), `dsh-badge-ask-${process.pid}.log`)
  fs.rmSync(logPath, { force: true })

  const ctx = createCtx()
  applyIsolated(mod, ctx, {
    minTurnDurationMs: 0,
    debugLog: logPath,
    desktopBadgeClearOnFocus: false,
  })

  try {
    const agent = { session: { header: {} } }
    const session = { header: { id: 'session-ask' } }
    ctx.emit('agent/status', { agent, status: 'running' })

    // The host publishes a waiting turn as a session event, not a status.
    ctx.emit('session/event', session, { type: 'approval/asked' })

    const asked = await waitFor(() => readLog(logPath).includes('state=no-window count=0 asking=1'), 8_000)
    assert.ok(asked, `the helper never received the question; log:\n${readLog(logPath)}`)

    const otherAgent = {}
    ctx.emit('agent/status', { agent: otherAgent, status: 'running' })
    ctx.emit('agent/status', { agent: otherAgent, status: 'idle' })
    ctx.emit('agent/status', { agent: otherAgent, status: 'running' })
    ctx.emit('agent/error', { agent: otherAgent, error: new Error('a failed turn') })
    ctx.emit('agent/status', { agent: otherAgent, status: 'idle' })

    const countedBehindQuestion = await waitFor(
      () => /state=no-window count=2 asking=1\b/.test(readLog(logPath)),
      8_000,
    )
    assert.ok(countedBehindQuestion, readLog(logPath))
    assert.ok(!readLog(logPath).includes('state=no-window count=2 asking=0'), 'the number must wait for the answer')

    // Acknowledge the approval after both turns have completed.
    ctx.emit('session/event', session, { type: 'approval/decided' })
    const restored = await waitFor(() => readLog(logPath).includes('state=no-window count=2 asking=0'), 8_000)
    assert.ok(restored, `the helper never restored the count; log:\n${readLog(logPath)}`)
  } finally {
    ctx.dispose()
    fs.rmSync(logPath, { force: true })
  }
})

test('one browser clearing its question does not clear another browser', { skip: process.platform !== 'win32' }, async (t) => {
  let mod
  try {
    mod = await import(pathToFileURL(indexPath).href)
  } catch (error) {
    t.skip(`host half needs @deepseek-ai/schemastery: ${error.message}`)
    return
  }

  const logPath = path.join(os.tmpdir(), `dsh-badge-bridge-${process.pid}.log`)
  fs.rmSync(logPath, { force: true })

  const ctx = createCtx()
  applyIsolated(mod, ctx, {
    minTurnDurationMs: 0,
    debugLog: logPath,
    desktopBadgeClearOnFocus: false,
  })

  try {
    const route = ctx.routes.find((entry) => entry.path === '/dsh-badge/api/asking')
    assert.ok(route, 'the host must serve the browser channel')

    const post = (body) => {
      const listeners = {}
      const req = {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin' },
        socket: { remoteAddress: '127.0.0.1' },
        on(event, fn) {
          listeners[event] = fn
        },
      }
      const res = { status: 0, writeHead(status) { this.status = status }, end() {} }
      route.handler(req, res)
      if (listeners.data) listeners.data(body)
      if (listeners.end) listeners.end()
      return res
    }

    assert.equal(post('{"asking":true,"source":"first"}').status, 204)
    const asked = await waitFor(() => readLog(logPath).includes('state=no-window count=0 asking=1'), 8_000)
    assert.ok(asked, `the bridge never reached the helper; log:\n${readLog(logPath)}`)

    post('{"asking":false,"source":"second"}')
    const agent = {}
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/status', { agent, status: 'idle' })
    const retained = await waitFor(() => /state=no-window count=1 asking=1\b/.test(readLog(logPath)), 8_000)
    assert.ok(retained, readLog(logPath))

    post('{"asking":false,"source":"first"}')
    const restored = await waitFor(() => readLog(logPath).includes('state=no-window count=1 asking=0'), 8_000)
    assert.ok(restored, readLog(logPath))

    // Anything that is not this machine's own browser is refused.
    const listeners = {}
    const stranger = {
      method: 'POST',
      headers: {},
      socket: { remoteAddress: '10.0.0.9' },
      on(event, fn) {
        listeners[event] = fn
      },
    }
    const refused = { status: 0, writeHead(status) { this.status = status }, end() {} }
    route.handler(stranger, refused)
    assert.equal(refused.status, 403)
  } finally {
    ctx.dispose()
    fs.rmSync(logPath, { force: true })
  }
})

function readLog(logPath) {
  try {
    return fs.readFileSync(logPath, 'utf8')
  } catch {
    return '(no log)'
  }
}
