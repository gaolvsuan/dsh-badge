import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(here, '..', 'client.js')

let loadCount = 0

/**
 * client.js is a browser bundle: it touches window/document at import time and
 * captures window.__ModuleLoader__.load. Give it just enough DOM to run, then
 * hand back the module the loader received.
 */
async function loadClient(options = {}) {
  const env = createEnv(options)
  globalThis.window = env.window
  globalThis.document = env.document
  globalThis.Image = env.Image
  globalThis.Audio = env.Audio

  loadCount += 1
  const url = pathToFileURL(clientPath).href + '?case=' + loadCount
  await import(url)

  const mod = env.window.__dshModule
  assert.ok(mod, 'client.js must call window.__ModuleLoader__.load')
  return { env, mod: mod.factory(options.require || function () { throw new Error('no require') }) }
}

function makeContext2d(badgeArcs) {
  return new Proxy({ arc: (x, y) => badgeArcs.push({ x, y }) }, {
    get(target, key) {
      if (key in target) return target[key]
      return function () {}
    },
    set(target, key, value) {
      target[key] = value
      return true
    },
  })
}

function createEnv(options = {}) {
  const faviconWrites = []
  const badgeArcs = []
  const listenerAdds = []
  const listenerRemovals = []
  const chimes = []
  const pausedChimes = []
  const storage = new Map()
  const documentEvents = new EventTarget()
  const windowEvents = new EventTarget()
  const baseHref = 'data:image/svg+xml;base64,BASE'

  const link = {
    rel: 'icon',
    parentNode: null,
    getAttribute(name) {
      if (name !== 'href') return null
      return faviconWrites.length ? faviconWrites[faviconWrites.length - 1] : baseHref
    },
    setAttribute(name, value) {
      if (name === 'href') faviconWrites.push(value)
    },
  }

  const head = {
    appendChild(node) {
      node.parentNode = head
    },
  }

  const document = {
    title: options.title || 'DeepSeek Harness',
    visibilityState: 'visible',
    head,
    createElement(tag) {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => makeContext2d(badgeArcs),
          toDataURL: () => 'data:image/png;base64,FAKE',
        }
      }
      return { rel: '', parentNode: null, setAttribute() {} }
    },
    querySelector(selector) {
      return String(selector).includes('icon') ? link : null
    },
    addEventListener(type, listener) {
      listenerAdds.push('document:' + type)
      documentEvents.addEventListener(type, listener)
    },
    removeEventListener(type, listener) {
      listenerRemovals.push('document:' + type)
      documentEvents.removeEventListener(type, listener)
    },
    dispatchEvent: (event) => documentEvents.dispatchEvent(event),
  }
  link.parentNode = head

  const window = {
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    __ModuleLoader__: {
      load(mod) {
        window.__dshModule = mod
      },
    },
    addEventListener(type, listener, options) {
      listenerAdds.push('window:' + type)
      windowEvents.addEventListener(type, listener, typeof options === 'boolean' ? { capture: options } : options)
    },
    removeEventListener(type, listener, options) {
      listenerRemovals.push('window:' + type)
      windowEvents.removeEventListener(type, listener, typeof options === 'boolean' ? { capture: options } : options)
    },
    dispatchEvent: (event) => windowEvents.dispatchEvent(event),
    // The browser half posts the asking flag to the host through this route.
    fetch(url, init) {
      window.fetchCalls.push({ url, body: init && init.body })
      return Promise.resolve({ ok: true })
    },
    fetchCalls: [],
  }

  class FakeImage {
    set src(value) {
      this._src = value
    }
    get src() {
      return this._src
    }
  }

  class FakeAudio {
    constructor() {
      this.volume = 1
    }
    play() {
      chimes.push(this.volume)
      return Promise.resolve()
    }
    pause() {
      pausedChimes.push(this.volume)
    }
  }

  return {
    window,
    document,
    Image: FakeImage,
    Audio: FakeAudio,
    faviconWrites,
    badgeArcs,
    listenerAdds,
    listenerRemovals,
    chimes,
    pausedChimes,
    baseHref,
    link,
  }
}

function createSessions() {
  const rows = {
    'session-a': { id: 'session-a', title: '主会话', running: false, pendingInteraction: undefined, origin: 'user' },
    'session-sub': { id: 'session-sub', title: '子代理', running: false, pendingInteraction: undefined, origin: 'subagent' },
    'session-team': { id: 'session-team', title: 'teammate', running: false, pendingInteraction: undefined, parentId: 'session-a' },
  }
  const ids = Object.keys(rows)
  let subscribers = []

  function emit() {
    subscribers.slice().forEach((fn) => fn())
  }

  return {
    list: {
      getSnapshot() {
        return { ids: ids.slice(), byId: rows }
      },
      subscribe(fn) {
        subscribers.push(fn)
        return () => {
          subscribers = subscribers.filter((item) => item !== fn)
        }
      },
    },
    update(id, patch) {
      Object.assign(rows[id], patch)
      emit()
    },
  }
}

function makeCtx(sessions, extra) {
  const disposers = []
  return {
    get(name) {
      if (name === 'sessions') return sessions
      if (extra && name in extra) return extra[name]
      return null
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    dispose() {
      while (disposers.length) disposers.pop()()
    },
  }
}

// The status map the real deployment keeps on the uiSession service.
function createUiSession() {
  const statuses = new Map()
  let subscribers = []
  return {
    statuses,
    subscribe(fn) {
      subscribers.push(fn)
      return () => {
        subscribers = subscribers.filter((other) => other !== fn)
      }
    },
    sessionStatus: {
      getSnapshot: () => statuses,
      subscribe(fn) {
        subscribers.push(fn)
        return () => {
          subscribers = subscribers.filter((other) => other !== fn)
        }
      },
    },
    set(id, status) {
      if (status === undefined) statuses.delete(id)
      else statuses.set(id, status)
      subscribers.slice().forEach((fn) => fn())
    },
  }
}

test('apply exposes the manual API and leaves the favicon alone until a turn ends', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0 })

  const api = env.window.__DSH_BADGE__
  assert.ok(api, 'manual API must be exposed')
  assert.equal(api.getCount(), 0)
  assert.equal(env.document.title, 'DeepSeek Harness')
  assert.equal(env.faviconWrites.length, 0, 'no badge before the first finished turn')
})

test('a finished turn increments the badge, prefixes the title and redraws the icon', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0 })

  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })

  assert.equal(env.window.__DSH_BADGE__.getCount(), 1)
  assert.equal(env.document.title, '(1) DeepSeek Harness')
  assert.equal(env.faviconWrites.length, 1)
  assert.match(env.faviconWrites[0], /^data:image\/png/)
})

test('clear resets both the count and the title', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0 })

  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })
  env.window.__DSH_BADGE__.clear()

  assert.equal(env.window.__DSH_BADGE__.getCount(), 0)
  assert.equal(env.document.title, 'DeepSeek Harness')
  assert.equal(env.link.getAttribute('href'), env.baseHref)
})

test('each badge corner draws on the right and updates when the setting changes', async () => {
  const { env, mod } = await loadClient()
  mod.apply(makeCtx(createSessions()), { badgePosition: 'br' })
  env.window.__DSH_BADGE__.setCount(1)
  const bottomRight = env.badgeArcs.at(-1)
  assert.ok(bottomRight.x > 32 && bottomRight.y > 32, JSON.stringify(bottomRight))

  mod.apply(makeCtx(createSessions()), { badgePosition: 'tr' })
  const topRight = env.badgeArcs.at(-1)
  assert.ok(topRight.x > 32 && topRight.y < 32, JSON.stringify(topRight))
})

test('turns shorter than minTurnDurationMs stay silent', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 60_000 })

  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })

  assert.equal(env.window.__DSH_BADGE__.getCount(), 0)
  assert.equal(env.document.title, 'DeepSeek Harness')
})

test('subagent sessions never raise the badge', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0 })

  sessions.update('session-sub', { running: true })
  sessions.update('session-sub', { running: false })

  assert.equal(env.window.__DSH_BADGE__.getCount(), 0)
})

test('an Agent Team teammate never raises the badge', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0 })

  // No origin, only a parent id: a teammate finishing is not the user's turn.
  sessions.update('session-team', { running: true })
  sessions.update('session-team', { running: false })

  assert.equal(env.window.__DSH_BADGE__.getCount(), 0)
})

test('badge:false keeps the icon untouched while the title still counts', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0, badge: false })

  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })

  assert.equal(env.window.__DSH_BADGE__.getCount(), 1)
  assert.equal(env.document.title, '(1) DeepSeek Harness')
  assert.equal(env.faviconWrites.length, 0)
})

test('enabled:false leaves the plugin inert', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { enabled: false })

  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })

  assert.equal(env.window.__DSH_BADGE__, undefined)
  assert.equal(env.document.title, 'DeepSeek Harness')
})

/* ------------------------------------------------------------------ settings */

function createSettingsStubs() {
  const calls = { specs: [], registrations: [], namespaces: [] }

  class FakeForm {
    constructor(scope, specs) {
      this.scope = scope
      calls.specs = specs
    }
    shell() {
      return { writable: true }
    }
    field() {
      return { text: '', overridden: false, invalid: false }
    }
    actions() {
      return { save() {}, discard() {}, edit() {}, resetField() {} }
    }
    bind(projection) {
      const useHook = function (selector) {
        return selector(projection())
      }
      return useHook
    }
    dispose() {}
  }

  const primitives = {
    SettingsForm: 'SettingsForm',
    SettingsValueField: 'SettingsValueField',
    SettingsFormModel: FakeForm,
    settingsTextField: (name) => ({ kind: 'text', name }),
    settingsNumberField: (name) => ({ kind: 'number', name }),
  }

  const runtime = {
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
  }

  // Read the same snapshots that the real React card subscribes to.
  const react = {
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useState(initial) {
      let current = initial
      return [
        current,
        (next) => {
          current = typeof next === 'function' ? next(current) : next
        },
      ]
    },
  }

  const require = (id) => {
    if (id === 'react') return react
    if (id === 'react/jsx-runtime') return runtime
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error('unexpected require: ' + id)
  }

  const locale = {
    bind: () => (key) => key,
    register: () => () => {},
  }

  const slots = {
    inject: (name, fn) => fn(),
    register: (registration, component) => {
      calls.registrations.push({ registration, component })
      return () => {}
    },
  }

  // Accepted values the Host would report through the settings scope.
  const accepted = { soundPreset: 'rise', volume: 1, badgeColor: '#8b5cf6' }
  const scopeSubscribers = []

  const configForms = {
    whileServed(namespaces, register) {
      calls.namespaces = namespaces
      return register(new Set(['badge']))
    },
    get(namespace) {
      return {
        namespace,
        getSnapshot: () => ({ value: accepted }),
        subscribe: (listener) => {
          scopeSubscribers.push(listener)
          return () => {}
        },
      }
    },
  }

  return { calls, require, locale, slots, configForms, accepted, scopeSubscribers }
}

function makeSettingsCtx(sessions, stubs) {
  const base = makeCtx(sessions)
  const child = {
    ...base,
    configForms: stubs.configForms,
    slots: stubs.slots,
    locale: stubs.locale,
  }
  return {
    ...base,
    // Dynamic inject: the callback receives a context that carries the service.
    inject(names, callback) {
      if (names.includes('configForms')) callback(child)
    },
    get(name) {
      if (name === 'sessions') return sessions
      return null
    },
  }
}

test('registers a Plugins-page card when the Host serves the namespace', async () => {
  const stubs = createSettingsStubs()
  const { mod } = await loadClient({ require: stubs.require })
  const sessions = createSessions()

  mod.apply(makeSettingsCtx(sessions, stubs), { minTurnDurationMs: 0 })

  assert.deepEqual(stubs.calls.namespaces, ['badge', 'dsh-badge', 'badge-notify'])
  assert.equal(stubs.calls.registrations.length, 1)

  const { registration, component } = stubs.calls.registrations[0]
  assert.equal(registration.name, 'plugins.bundle.config')
  assert.equal(registration.key, 'dsh-badge')

  const face = registration.inject()
  assert.ok(face.hooks && face.hooks.badgeCard, 'card face must carry the hook store')
  assert.equal(typeof face.save, 'function')

  assert.equal(component({ view: 'summary', t: (key) => key, useBadgeCard: face.hooks.badgeCard }), 'description')

  const rendered = component({
    view: 'form',
    t: (key) => key,
    useBadgeCard: face.hooks.badgeCard,
    save() {},
    discard() {},
    edit() {},
    resetField() {},
  })
  assert.equal(rendered.type, 'div')
  assert.equal(
    rendered.props.children.length,
    10,
    'colour, corner, sound, volume, duration, three toggles, timed mute, footer',
  )

  // The buttons must carry their label as children: jsx's third argument is the
  // key, and passing the label there renders empty pills.
  const positionChoice = rendered.props.children[1].props.children[1]
  assert.equal(positionChoice.props.children.length, 2)
  assert.equal(positionChoice.props.children[0].props.children, 'positionBottomRight')
  assert.equal(positionChoice.props.children[1].props.children, 'positionTopRight')

  const soundRow = rendered.props.children[2].props.children[1]
  const soundButtons = soundRow.props.children[0].props.children
  assert.deepEqual(
    soundButtons.map((button) => button.props.children),
    ['presetChime', 'presetBeep', 'presetRise'],
  )

  // The three booleans are rendered as on/off pills. Their labels carry text
  // through children, and a click hands back the string the boolean field spec
  // parses into true or false.
  const calls = []
  const toggled = component({
    view: 'form',
    t: (key) => key,
    useBadgeCard: face.hooks.badgeCard,
    save() {},
    discard() {},
    edit(name, value) {
      calls.push([name, value])
    },
    resetField() {},
  })
  const soundToggle = toggled.props.children[5].props.children[1].props.children
  assert.deepEqual(
    soundToggle.map((button) => button.props.children),
    ['on', 'off'],
  )
  soundToggle[1].props.onClick()
  assert.deepEqual(calls, [['sound', 'false']])

  // No accepted value yet means the default, and all three default to on.
  assert.equal(soundToggle[0].props.style.fontWeight, 600, 'the on pill is active by default')
})

function muteControls(stubs) {
  const { registration, component } = stubs.calls.registrations.at(-1)
  const card = component({ view: 'form', t: (key) => key, useBadgeCard: registration.inject().hooks.badgeCard })
  const field = card.props.children[8]
  const [label, group, status] = field.type(field.props).props.children
  const [start, end] = group.props.children
  return {
    preview: card.props.children[2].props.children[1].props.children[1].props,
    duration: label.props.children.at(-1).props,
    start: start.props.children[0].props,
    end: end?.props.children[0].props,
    status: status.props.children,
  }
}

test('timed mute keeps the count, persists through reapply, and resumes without a replay', async (t) => {
  const stubs = createSettingsStubs()
  const { env, mod } = await loadClient({ require: stubs.require })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const sessions = createSessions()
  const config = { minTurnDurationMs: 0, soundUrl: '/chime.ogg', errorSound: true }
  const key = 'dsh-badge:mute-until'
  mod.apply(makeSettingsCtx(sessions, stubs), config)
  env.window.__DSH_BADGE__.sound('done')
  const controls = muteControls(stubs)
  assert.equal(controls.duration.value, '30')
  assert.deepEqual([controls.duration.min, controls.duration.max], [1, 1440])
  controls.start.onClick()
  assert.equal(env.window.localStorage.getItem(key), String(100000 + 30 * 60000))
  assert.equal(env.pausedChimes.length, 1)
  assert.equal(muteControls(stubs).preview.disabled, true)
  assert.match(muteControls(stubs).status, /^muteUntil /)

  for (let index = 0; index < 80; index += 1) {
    sessions.update('session-a', { running: true })
    sessions.update('session-a', { running: false })
    env.window.__DSH_BADGE__.sound('error')
  }
  assert.equal(env.window.__DSH_BADGE__.getCount(), 80)
  assert.match(env.document.title, /^\(80\)/)
  assert.equal(env.chimes.length, 1)
  mod.apply(makeSettingsCtx(sessions, stubs), config)
  assert.ok(muteControls(stubs).end)
  t.mock.timers.tick(30 * 60000 - 1)
  env.window.__DSH_BADGE__.sound('done')
  assert.equal(env.chimes.length, 1)
  t.mock.timers.tick(1)
  assert.equal(muteControls(stubs).end, undefined)
  assert.equal(env.window.localStorage.getItem(key), null)
  assert.equal(env.chimes.length, 1)
  env.window.__DSH_BADGE__.sound('done')
  assert.equal(env.chimes.length, 2)
  mod.apply(makeSettingsCtx(sessions, stubs), config)
  assert.equal(muteControls(stubs).preview.disabled, false, 'the expired timer does not mute again')
})

test('a skipped timer clears after a clock jump, including after the clock rolls back', async (t) => {
  const stubs = createSettingsStubs()
  const { env, mod } = await loadClient({ require: stubs.require })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const config = { soundUrl: '/chime.ogg' }
  const mount = () => mod.apply(makeSettingsCtx(createSessions(), stubs), config)
  mount()
  muteControls(stubs).start.onClick()
  t.mock.timers.setTime(100000 + 30 * 60000 + 10)
  env.window.dispatchEvent(new Event('focus'))
  assert.equal(muteControls(stubs).end, undefined)
  t.mock.timers.setTime(110000)
  mount()
  env.window.__DSH_BADGE__.sound('done')
  assert.equal(env.chimes.length, 1)
})

test('a peer mute cancels pending Web Audio and can be ended by the settings card', async (t) => {
  const stubs = createSettingsStubs()
  const { env, mod } = await loadClient({ require: stubs.require })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 50000 })
  const resumes = []
  let notes = 0
  env.window.AudioContext = class {
    state = 'suspended'
    currentTime = 0
    resume() { return new Promise((resolve) => resumes.push(resolve)) }
    createOscillator() {
      return { frequency: {}, connect() {}, start() { notes += 1 }, stop() {} }
    }
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }
    }
  }
  const key = 'dsh-badge:mute-until'
  mod.apply(makeSettingsCtx(createSessions(), stubs), { minTurnDurationMs: 0 })
  const api = env.window.__DSH_BADGE__
  api.sound('done')
  env.window.localStorage.setItem(key, 110000)
  const event = new Event('storage')
  Object.defineProperty(event, 'key', { value: key })
  env.window.dispatchEvent(event)
  api.sound('done')
  assert.equal(resumes.length, 1)
  const controls = muteControls(stubs)
  controls.end.onClick()
  assert.equal(env.window.localStorage.getItem(key), null)

  api.sound('done')
  assert.equal(resumes.length, 2)
  resumes[0]()
  await Promise.resolve()
  assert.equal(notes, 0)
  resumes[1]()
  await Promise.resolve()
  assert.equal(notes, 3, 'the fresh post-mute chime uses the configured rise tone')
})

test('turning the badge off puts the original icon back', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0 })

  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })
  assert.equal(env.faviconWrites.length, 1, 'the count is painted on the icon')

  // A settings write re-applies the plugin with the new config.
  mod.apply(makeCtx(createSessions()), { minTurnDurationMs: 0, badge: false })

  assert.equal(env.faviconWrites.length, 2, 'the badge is taken off the icon')
  assert.equal(env.faviconWrites[1], 'data:image/svg+xml;base64,BASE')
})

test('a pending question switches the badge to a question mark', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  const ui = createUiSession()
  mod.apply(makeCtx(sessions, { uiSession: ui }), { minTurnDurationMs: 0 })
  await Promise.resolve()

  // The real status map, which is where a question actually shows up.
  ui.set('session-a', { running: true, pendingInteraction: { kind: 'question' } })
  assert.equal(env.document.title, '(?) DeepSeek Harness')
  assert.equal(env.faviconWrites.length, 1)
  await Promise.resolve()

  // Session metadata can refresh while the question stays open in uiSession.
  sessions.update('session-a', { title: '新标题' })
  assert.equal(env.document.title, '(?) DeepSeek Harness')

  // Answering puts the tab back to the plain title, with no count invented.
  ui.set('session-a', { running: true, pendingInteraction: undefined })
  assert.equal(env.document.title, 'DeepSeek Harness')

  // A child session waiting for something is not the user's tab state.
  ui.set('session-sub', { running: true, pendingInteraction: { kind: 'question' } })
  assert.equal(env.document.title, 'DeepSeek Harness')

  // The host cannot see a question card, so the flag is posted to it: once at
  // startup (clearing anything left from a previous page), then on each change.
  assert.deepEqual(
    env.window.fetchCalls.map((call) => JSON.parse(call.body).asking),
    [false, true, false],
  )
  assert.match(env.window.fetchCalls[1].url, /dsh-badge\/api\/asking$/)
})

test('waiting updates are sent in order and retry a failed delivery', async (t) => {
  const { env, mod } = await loadClient()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = []
  env.window.fetch = (_url, { body }) => new Promise((resolve, reject) => {
    requests.push({ ...JSON.parse(body), resolve, reject })
  })
  const ui = createUiSession()
  const ctx = makeCtx(createSessions(), { uiSession: ui })
  mod.apply(ctx)
  ui.set('session-a', { pendingInteraction: { kind: 'question' } })
  assert.deepEqual(requests.map((request) => request.asking), [false])

  requests[0].resolve({ ok: true })
  await Promise.resolve()
  assert.deepEqual(requests.map((request) => request.asking), [false, true])
  requests[1].reject(new Error('transient network failure'))
  await Promise.resolve()
  t.mock.timers.tick(1000)
  assert.deepEqual(requests.map((request) => request.asking), [false, true, true])

  ui.set('session-a', undefined)
  assert.equal(requests.length, 3, 'wait for the pending request before clearing')
  requests[2].resolve({ ok: true })
  await Promise.resolve()
  assert.deepEqual(requests.map((request) => request.asking), [false, true, true, false])
  assert.equal(new Set(requests.map((request) => request.source)).size, 1)
  requests[3].resolve({ ok: true })
  ctx.dispose()
})

test('the current uiSession pending map takes priority over a legacy session row', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  const pending = new Map([['session-a', { kind: 'question' }]])
  let refresh
  const uiSession = {
    pendingInteractions: {
      getSnapshot: () => pending,
      subscribe(listener) {
        refresh = listener
        return () => {}
      },
    },
  }

  mod.apply(makeCtx(sessions, { uiSession }), { minTurnDurationMs: 0 })
  assert.match(env.document.title, /^\(\?\)/)
  sessions.update('session-a', { pendingInteraction: { kind: 'question' } })
  pending.clear()
  refresh()
  assert.equal(env.document.title, 'DeepSeek Harness')
})

test('the focus-clear delay requires the page to remain visible', async (t) => {
  const { env, mod } = await loadClient()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  mod.apply(makeCtx(createSessions()), { clearOnFocus: true })
  const api = env.window.__DSH_BADGE__
  api.setCount(3)

  env.document.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(600)
  env.document.visibilityState = 'hidden'
  env.document.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(1200)
  assert.equal(api.getCount(), 3)

  env.document.visibilityState = 'visible'
  env.window.dispatchEvent(new Event('focus'))
  t.mock.timers.tick(1500)
  assert.equal(api.getCount(), 0)
})

test('focus only acknowledges turns already finished when focus returned', async (t) => {
  const { env, mod } = await loadClient()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0 })
  const api = env.window.__DSH_BADGE__
  api.setCount(3)
  env.window.dispatchEvent(new Event('focus'))
  t.mock.timers.tick(1100)
  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })
  t.mock.timers.tick(100)
  assert.equal(api.getCount(), 1)
  assert.equal(env.document.title, '(1) DeepSeek Harness')
})

test('a title the app owns keeps its own count', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0 })

  // The app renames the document; a leading "(2)" there is not our prefix.
  env.document.title = '(2) 我的会话'

  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })

  assert.equal(env.document.title, '(1) (2) 我的会话')
})

test('the unread prefix follows a title update by the app', async (t) => {
  const { env, mod } = await loadClient()
  const listeners = []
  const previous = globalThis.MutationObserver
  globalThis.MutationObserver = class {
    constructor(listener) {
      listeners.push(listener)
    }
    observe() {}
    disconnect() {}
  }
  t.after(() => { globalThis.MutationObserver = previous })
  mod.apply(makeCtx(createSessions()), { sound: false })
  env.window.__DSH_BADGE__.setCount(2)

  env.document.title = '下一条会话'
  for (const listener of listeners) listener()
  assert.equal(env.document.title, '(2) 下一条会话')
  env.window.__DSH_BADGE__.clear()
  assert.equal(env.document.title, '下一条会话')
})

class RunningAudioContext {
  state = 'running'
  currentTime = 0
  createOscillator() {
    return { frequency: {}, connect() {}, start() {}, stop() {} }
  }
  createGain() {
    return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }
  }
}

test('a failed turn can play the error chime and counts once', async () => {
  const { env, mod } = await loadClient()
  env.window.AudioContext = RunningAudioContext
  const sessions = createSessions()
  const errorListeners = []
  const remote = {
    $on(event, listener) {
      assert.equal(event, 'api-session/error')
      errorListeners.push(listener)
      return () => {}
    },
  }
  const ctx = makeCtx(sessions, { remote })
  ctx.inject = (names, apply) => { if (names.includes('remote')) apply(ctx) }
  mod.apply(ctx, { minTurnDurationMs: 0, errorSound: true })

  sessions.update('session-a', { running: true })
  for (const listener of errorListeners) listener('session-a', 'failed')
  sessions.update('session-a', { running: false })

  const api = env.window.__DSH_BADGE__
  assert.equal(api.getCount(), 1)
  assert.equal(api.lastChime().kind, 'error')

  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })
  assert.equal(api.lastChime().kind, 'done', 'a later turn starts with a fresh status')
})

test('unwraps volatile references handed over by the loader', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()

  mod.apply(makeCtx(sessions), {
    minTurnDurationMs: { get: () => 0 },
    badgeColor: { get: () => '#3b82f6' },
    badgePosition: { get: () => 'tr' },
    soundPreset: { get: () => 'rise' },
    volume: { get: () => 0.8 },
  })

  const cfg = env.window.__DSH_BADGE__.config
  assert.equal(cfg.badgeColor, '#3b82f6')
  assert.equal(cfg.badgePosition, 'tr')
  assert.equal(cfg.soundPreset, 'rise')
  assert.equal(cfg.volume, 0.8)
  assert.equal(cfg.minTurnDurationMs, 0)
})

test('adopts accepted settings values the bundle cannot carry', async () => {
  const stubs = createSettingsStubs()
  const { env, mod } = await loadClient({ require: stubs.require })
  const sessions = createSessions()

  // Volatile fields never reach the browser bundle, so the boot config only
  // holds their defaults; the settings scope is where the real values live.
  mod.apply(makeSettingsCtx(sessions, stubs), { minTurnDurationMs: 0 })

  assert.equal(env.window.__DSH_BADGE__.config.soundPreset, 'rise')
  assert.equal(env.window.__DSH_BADGE__.config.volume, 1)
  assert.equal(env.window.__DSH_BADGE__.config.badgeColor, '#8b5cf6')

  stubs.accepted.volume = 0.2
  stubs.accepted.sound = false
  stubs.accepted.clearOnFocus = false
  for (const listener of stubs.scopeSubscribers) listener()
  assert.equal(env.window.__DSH_BADGE__.config.volume, 0.2)
  assert.equal(env.window.__DSH_BADGE__.config.sound, false)
  assert.equal(env.window.__DSH_BADGE__.config.clearOnFocus, false)
})

test('a missing configForms service never breaks the badge', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()

  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0 })
  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })

  assert.equal(env.window.__DSH_BADGE__.getCount(), 1)
})

/* ------------------------------------------------------------- failed entry */

/**
 * The boot failure this file exists for: cordis answers `ctx.someService` with
 * `Error: cannot get property "someService" without inject` for every name the
 * plugin did not declare, and a throw from apply turns the entry into
 * "did not activate" — the whole page refuses to boot on 0.2.x.
 */
function makeCordisCtx(services, options = {}) {
  const base = {
    get(name) {
      if (options.getThrows) throw new Error('cannot get service store')
      return services[name]
    },
    effect(fn) {
      if (options.effectThrows) throw new Error('effect disposed')
      return fn()
    },
    // A real dynamic inject never calls back when the service is absent.
    inject() {},
  }
  const injected = options.injected || ['sessions']
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop !== 'string') return undefined
      if (prop === 'then') return undefined
      if (injected.includes(prop)) return services[prop]
      throw new Error(`cannot get property "${prop}" without inject`)
    },
  })
}

test('the entry declares only the service it cannot work without', async () => {
  const { mod } = await loadClient()
  assert.deepEqual(
    mod.inject,
    ['sessions'],
    'a longer inject list parks the entry in pending when a host drops a name',
  )
})

test('a context that throws on service properties never fails apply', async () => {
  const { env, mod } = await loadClient()
  const sessions = createSessions()

  // uiSession is not in the inject list: the old `ctx.uiSession` read threw here.
  assert.doesNotThrow(() => mod.apply(makeCordisCtx({ sessions }), { minTurnDurationMs: 0 }))

  sessions.update('session-a', { running: true })
  sessions.update('session-a', { running: false })
  assert.equal(env.window.__DSH_BADGE__.getCount(), 1, 'the count still works without uiSession')
  assert.equal(env.window.__DSH_BADGE__.diag.lastError, '', 'no step reported a failure')
})

test('a snapshot that is not ready yet is picked up on the next update', async () => {
  const { env, mod } = await loadClient()
  const rows = {
    'session-a': { id: 'session-a', running: false, pendingInteraction: undefined, origin: 'user' },
  }
  const listeners = []
  let ready = false

  const sessions = {
    list: {
      getSnapshot() {
        return ready ? { ids: Object.keys(rows), byId: rows } : undefined
      },
      subscribe(fn) {
        listeners.push(fn)
        return () => {}
      },
    },
  }

  assert.doesNotThrow(() => mod.apply(makeCordisCtx({ sessions }), { minTurnDurationMs: 0 }))

  ready = true
  rows['session-a'].running = true
  listeners.forEach((fn) => fn())
  rows['session-a'].running = false
  listeners.forEach((fn) => fn())

  assert.equal(env.window.__DSH_BADGE__.getCount(), 1)
})

test('a snapshot without byId is treated as an empty list', async () => {
  const { env, mod } = await loadClient()
  const sessions = {
    list: {
      getSnapshot: () => ({ ids: ['session-a'] }),
      subscribe: () => () => {},
    },
  }

  assert.doesNotThrow(() => mod.apply(makeCordisCtx({ sessions }), { minTurnDurationMs: 0 }))
  assert.equal(env.window.__DSH_BADGE__.getCount(), 0)
})

test('a service store that throws still leaves a usable badge', async () => {
  const { env, mod } = await loadClient()

  assert.doesNotThrow(() =>
    mod.apply(makeCordisCtx({}, { getThrows: true, injectThrows: true }), { minTurnDurationMs: 0 }),
  )

  // The manual API is published before the wiring, so a report of a dead badge
  // still has something to read.
  assert.ok(env.window.__DSH_BADGE__, 'the console handle survives a broken store')
  env.window.__DSH_BADGE__.test(2)
  assert.equal(env.window.__DSH_BADGE__.getCount(), 2)
  assert.match(env.window.__DSH_BADGE__.diag.lastError, /get /, 'the failed step is named')
})

test('a store that throws during subscribe never fails apply', async () => {
  const { mod } = await loadClient()
  const sessions = {
    list: {
      getSnapshot: () => ({ ids: [], byId: {} }),
      subscribe() {
        throw new Error('store closed')
      },
    },
  }

  assert.doesNotThrow(() => mod.apply(makeCordisCtx({ sessions }), { minTurnDurationMs: 0 }))
})

/* ------------------------------------------------------------- reload leaks */

test('reloading releases the old listeners and disabling restores the page', async () => {
  const { env, mod } = await loadClient()

  const first = makeCtx(createSessions())
  mod.apply(first, { minTurnDurationMs: 0 })
  const afterFirst = env.listenerAdds.length
  assert.ok(afterFirst > 0, 'the audio and auto-clear listeners are armed once')

  env.window.__DSH_BADGE__.setCount(2)
  first.dispose()
  assert.equal(env.document.title, 'DeepSeek Harness')
  assert.equal(env.link.getAttribute('href'), env.baseHref)
  assert.equal(env.window.__DSH_BADGE__, undefined)
  assert.equal(env.listenerRemovals.length, afterFirst)

  mod.apply(makeCtx(createSessions()), { minTurnDurationMs: 0 })
  mod.apply(makeCtx(createSessions()), { minTurnDurationMs: 0 })
  assert.equal(env.listenerAdds.length - env.listenerRemovals.length, afterFirst)
  assert.equal(env.window.__DSH_BADGE__.getCount(), 2)
  mod.apply(makeCtx(createSessions()), { enabled: false })
  assert.equal(env.listenerAdds.length, env.listenerRemovals.length)
  assert.equal(env.window.__DSH_BADGE__, undefined)
})

test('partial snapshots and reloads preserve the measured run duration', async (t) => {
  const { env, mod } = await loadClient()
  t.mock.timers.enable({ apis: ['Date'] })
  const row = { running: true }
  let snapshot = { ids: ['new'], byId: { new: row } }
  let publish
  const sessions = { list: {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      publish = listener
      return () => {}
    },
  } }
  const first = makeCtx(sessions)
  mod.apply(first)
  t.mock.timers.tick(1)
  first.dispose()
  mod.apply(makeCtx(sessions))
  row.running = false
  publish()
  assert.equal(env.window.__DSH_BADGE__.getCount(), 0)

  row.running = true
  publish()
  const complete = snapshot
  snapshot = { ids: complete.ids }
  publish()
  t.mock.timers.tick(2000)
  row.running = false
  snapshot = complete
  publish()
  assert.equal(env.window.__DSH_BADGE__.getCount(), 1)
})

test('a completion burst counts every turn and paints and sounds once', async () => {
  const { env, mod } = await loadClient()
  const ids = Array.from({ length: 2000 }, (_, index) => 'session-' + index)
  const byId = Object.fromEntries(ids.map((id) => [id, { running: true }]))
  let publish
  const sessions = { list: {
    getSnapshot: () => ({ ids, byId }),
    subscribe(listener) {
      publish = listener
      return () => {}
    },
  } }
  mod.apply(makeCtx(sessions), { minTurnDurationMs: 0, soundUrl: 'demo-chime' })
  for (const id of ids) byId[id].running = false
  publish()
  publish()
  assert.equal(env.window.__DSH_BADGE__.getCount(), 2000)
  assert.equal(env.faviconWrites.length, 1)
  assert.equal(env.chimes.length, 1)
})

// Each browser tab has a separate JS realm. Only origin storage and Web Locks
// are shared, and each page may receive the same Host snapshot at a different time.
function tabGroup() {
  const source = readFileSync(clientPath, 'utf8')
  const storage = createEnv().window.localStorage
  let queue = Promise.resolve()
  const locks = {
    request(name, run) {
      queue = queue.then(() => run({ name }))
      return queue
    },
  }
  function open(options = {}) {
    const env = createEnv()
    env.window.localStorage = storage
    env.window.navigator = { locks: options.locks === undefined ? locks : options.locks }
    if (options.audioContext) env.window.AudioContext = options.audioContext
    if (options.audio) env.Audio = options.audio
    runInNewContext(source, { ...env, setTimeout, clearTimeout, console })
    const sessions = createSessions()
    sessions.update('session-team', { parentId: undefined, origin: 'user' })
    const ctx = makeCtx(sessions)
    const mod = env.window.__dshModule.factory()
    mod.apply(ctx, { minTurnDurationMs: 0, soundUrl: options.audioContext ? '' : 'tone.ogg' })
    return {
      ...env, api: env.window.__DSH_BADGE__, dispose: ctx.dispose,
      complete(updatedAt, id = 'session-a') {
        sessions.update(id, { running: true, updatedAt })
        sessions.update(id, { running: false })
      },
    }
  }
  return { open, storage, settle: () => queue }
}

test('two tabs count every turn but play one chime, even with reversed arrival order', async () => {
  const group = tabGroup()
  const a = group.open()
  const b = group.open()
  a.complete(100)
  b.complete(100)
  await group.settle()
  assert.equal(a.chimes.length + b.chimes.length, 1)
  b.complete(101)
  a.complete(101)
  await group.settle()
  assert.equal(a.chimes.length + b.chimes.length, 2)
  assert.deepEqual([a.api.getCount(), b.api.getCount()], [2, 2])
  a.api.sound()
  b.api.sound()
  assert.equal(a.chimes.length + b.chimes.length, 4, 'previews remain independent')
})

test('a disposed page cannot claim a queued chime and a mute cancels pending work', async () => {
  const group = tabGroup()
  const a = group.open()
  const b = group.open()
  a.complete(20)
  b.complete(20)
  a.dispose()
  await group.settle()
  assert.deepEqual([a.chimes.length, b.chimes.length], [0, 1])
  b.complete(21)
  group.storage.setItem('dsh-badge:mute-until', Date.now() + 60000)
  await group.settle()
  assert.equal(b.chimes.length, 1)
  assert.equal(b.api.getCount(), 2)
})

test('the default Web Audio chime is shared per session even at the same timestamp', async () => {
  const group = tabGroup()
  const a = group.open({ audioContext: RunningAudioContext })
  const b = group.open({ audioContext: RunningAudioContext })
  a.complete(5)
  b.complete(5)
  await group.settle()
  assert.equal(a.api.lastChime().kind, 'done')
  assert.equal(b.api.lastChime(), undefined)
  b.complete(5, 'session-team')
  a.complete(5, 'session-team')
  await group.settle()
  assert.equal(b.api.lastChime().kind, 'done')
  assert.doesNotMatch(group.storage.getItem('dsh-badge:recent-chimes'), /session-|主会话/)
})

test('a custom sound blocked by autoplay can still be played by a peer', async () => {
  const group = tabGroup()
  const a = group.open({ audio: class { play() { return Promise.reject(new Error('blocked')) } } })
  const b = group.open()
  a.complete(10)
  b.complete(10)
  await group.settle()
  assert.equal(b.chimes.length, 1)
  assert.equal(a.api.getCount(), 1)
})

test('invalid or inaccessible storage does not silence local chimes', async () => {
  const group = tabGroup()
  group.storage.setItem('dsh-badge:recent-chimes', 'bad JSON')
  group.storage.setItem('dsh-badge:mute-until', 'Infinity')
  const page = group.open()
  page.complete(10)
  await group.settle()
  Object.defineProperty(page.window, 'localStorage', { get() { throw new Error('blocked') } })
  page.complete(11)
  await group.settle()
  assert.equal(page.chimes.length, 2)
  assert.equal(page.api.getCount(), 2)
})

test('without Web Locks successive turns still sound once per turn across pages', () => {
  const group = tabGroup()
  const a = group.open({ locks: null })
  const b = group.open({ locks: null })
  for (const version of [undefined, undefined, 33, 33]) {
    a.complete(version)
    b.complete(version)
  }
  assert.equal(a.chimes.length + b.chimes.length, 4)
  assert.equal(b.api.getCount(), 4)
})
