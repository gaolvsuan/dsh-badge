/* dsh-badge — client bundle.
 *
 * Two things the host half cannot do, because both belong to the page:
 *
 *   1. Draw the unread count on the tab icon. The favicon is redrawn on a
 *      canvas (original icon + a red disc with the number) and swapped in
 *      through the <link rel="icon"> element, so no asset ships with the
 *      plugin and the browser does not refetch anything.
 *   2. Chime when a turn finishes. The tone is synthesised with Web Audio,
 *      which needs no audio file and no network round trip.
 *
 * The count increments when a session flips running -> idle, and resets when
 * the tab regains focus (configurable).
 *
 * Hand-written in the shape the loader expects, so the package needs no build
 * step: window.__ModuleLoader__.load({ id, factory }).
 */
window.__ModuleLoader__.load({
  id: 'dsh-badge',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    // Only the service the badge cannot live without is declared here: cordis
    // parks a fiber in `pending` until every injected name resolves, and a
    // pending entry is reported as "did not activate". Everything optional is
    // read at runtime instead, so a host that renames `slots` or `locale` costs
    // the settings card, not the badge.
    var inject = ['sessions']

    var ICON_SIZE = 64
    var BRAND_COLOR = '#4d6bfe'
    // A question is not another count: amber separates "answer me" from "n are
    // waiting" at a glance, including for people who cannot tell the digits
    // apart at 16 px.
    var ASK_COLOR = '#f59e0b'
    var ASKING_REFRESH_MS = 15000
    var askingSource = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
    var MUTE_KEY = 'dsh-badge:mute-until'
    var CHIMES_KEY = 'dsh-badge:recent-chimes'
    var CHIME_WINDOW_MS = 15000
    var MAX_CHIMES = 4096
    var MAX_MUTE_MINUTES = 1440
    var muteUntil = 0
    var muteTimer = null
    var muteRevision = 0
    var muteListeners = new Set()
    var playingStops = new Set()

    var state = {
      activation: null,
      unread: 0,
      pending: 0,
      interactions: null,
      reportedAsking: null,
      desiredAsking: null,
      askingInFlight: false,
      askingRetry: null,
      closingRetried: false,
      baseIcon: null,
      baseIconLoaded: false,
      baseHref: null,
      badgePainted: false,
      badgeHref: null,
      iconLink: null,
      iconCreated: false,
      audio: null,
      audioResume: null,
      cfg: null,
      prev: new Map(),
    }

    /* ---------------------------------------------------------------- guards */

    // A cordis context throws on `ctx.someService` unless that name is in the
    // plugin's inject list; ctx.get() is the read that returns undefined
    // instead. Everything optional is read here, so a missing service costs one
    // feature and never the whole entry.
    function service(ctx, name) {
      if (!ctx) return null
      try {
        if (typeof ctx.get === 'function') {
          var viaGet = ctx.get(name)
          if (viaGet) return viaGet
        }
      } catch (error) {
        noteError('get ' + name, error)
      }
      try {
        return ctx[name] || null
      } catch (error) {
        return null
      }
    }

    // Same read, but for names that ARE in the calling context's inject list:
    // the property is the normal way in, and ctx.get() is only the fallback.
    function injected(ctx, name) {
      if (!ctx) return null
      try {
        var viaProperty = ctx[name]
        if (viaProperty) return viaProperty
      } catch (error) {
        // Not injected here after all; try the store.
      }
      try {
        return (typeof ctx.get === 'function' ? ctx.get(name) : null) || null
      } catch (error) {
        return null
      }
    }

    // The console keeps the reason the last step gave up on, so a report of
    // "the badge is gone" can be answered without a rebuild.
    function noteError(stage, error) {
      DIAG.lastError = stage + ': ' + (error && error.message ? error.message : String(error))
      DIAG.reason = DIAG.reason || DIAG.lastError
      try {
        if (typeof console !== 'undefined' && console.warn) console.warn('dsh-badge: ' + DIAG.lastError)
      } catch (ignored) {
        // No console (a test or a non-page runtime): the field is still there.
      }
    }

    // One failing step must not skip the ones after it: a bad sound preset
    // cannot be allowed to cost the count.
    function step(label, fn) {
      try {
        return fn()
      } catch (error) {
        noteError(label, error)
      }
    }

    function own(ctx, label, dispose) {
      if (typeof dispose !== 'function') return
      var activation = state.activation
      function release() {
        if (!activation.disposers.delete(release)) return
        step(label, dispose)
      }
      activation.disposers.add(release)
      if (ctx && ctx !== activation.ctx && typeof ctx.effect === 'function') {
        ctx.effect(function () { return release }, label)
      }
    }

    /* ---------------------------------------------------------------- config */

    function readConfig(raw) {
      var cfg = raw || {}

      // A volatile field can arrive as a reference with get(); reading it as a
      // plain value yields the object and every check falls back to the default.
      function pick(name, fallback) {
        var value = cfg[name]
        if (value === undefined || value === null) return fallback
        if (typeof value === 'object' && typeof value.get === 'function') {
          try {
            value = value.get()
          } catch (error) {
            return fallback
          }
        }
        return value === undefined || value === null ? fallback : value
      }

      var volumeValue = Number(pick('volume', 0.5))
      var durationValue = Number(pick('minTurnDurationMs', 1000))
      var colorValue = String(pick('badgeColor', '') || '')

      return {
        enabled: pick('enabled', true) !== false,
        badge: pick('badge', true) !== false,
        titlePrefix: pick('titlePrefix', true) !== false,
        sound: pick('sound', true) !== false,
        soundPreset: typeof pick('soundPreset', 'chime') === 'string' ? pick('soundPreset', 'chime') : 'chime',
        soundUrl: typeof pick('soundUrl', '') === 'string' ? pick('soundUrl', '') : '',
        volume: isFinite(volumeValue) ? Math.min(1, Math.max(0, volumeValue)) : 0.5,
        minTurnDurationMs: isFinite(durationValue) ? durationValue : 1000,
        clearOnFocus: pick('clearOnFocus', true) !== false,
        errorSound: pick('errorSound', false) === true,
        badgeColor: /^#[0-9a-f]{3,8}$/i.test(colorValue) ? colorValue : '#f5455c',
        badgePosition: pick('badgePosition', 'br') === 'tr' ? 'tr' : 'br',
      }
    }

    /* --------------------------------------------------------------- favicon */

    function iconLink() {
      if (state.iconLink && state.iconLink.parentNode) return state.iconLink
      var link = document.querySelector('link[rel~="icon"]')
      state.baseHref = link ? link.getAttribute('href') : null
      state.iconCreated = !link
      if (!link) {
        link = document.createElement('link')
        link.rel = 'icon'
        document.head.appendChild(link)
      }
      state.iconLink = link
      return link
    }

    // Capture the site's own icon once, before any badge replaces the href.
    function loadBaseIcon(activation) {
      if (state.baseIconLoaded) return
      state.baseIconLoaded = true
      var link = document.querySelector('link[rel~="icon"]')
      var href = link && link.getAttribute('href')
      if (!href) return
      var img = new Image()
      img.onload = function () {
        if (state.activation !== activation) return
        state.baseIcon = img
        if (state.unread > 0 || state.pending > 0) step('favicon', paint)
      }
      img.src = href
    }

    function roundRect(g, x, y, w, h, r) {
      g.beginPath()
      g.moveTo(x + r, y)
      g.arcTo(x + w, y, x + w, y + h, r)
      g.arcTo(x + w, y + h, x, y + h, r)
      g.arcTo(x, y + h, x, y, r)
      g.arcTo(x, y, x + w, y, r)
      g.closePath()
    }

    function restoreIcon() {
      if (!state.badgePainted) return
      state.badgePainted = false
      var link = state.iconLink
      if (!link || !link.parentNode || link.getAttribute('href') !== state.badgeHref) return
      if (state.iconCreated) link.remove()
      else if (state.baseHref === null) link.removeAttribute('href')
      else link.setAttribute('href', state.baseHref)
    }

    function paint() {
      var cfg = state.cfg
      if (!cfg || typeof document === 'undefined') return

      var asking = state.pending > 0
      var count = state.unread
      if (!cfg.badge || (!asking && count === 0)) {
        restoreIcon()
        return
      }

      var canvas = document.createElement('canvas')
      canvas.width = ICON_SIZE
      canvas.height = ICON_SIZE
      var g = canvas.getContext('2d')
      if (!g) return

      if (state.baseIcon) {
        g.drawImage(state.baseIcon, 0, 0, ICON_SIZE, ICON_SIZE)
      } else {
        g.fillStyle = BRAND_COLOR
        roundRect(g, 0, 0, ICON_SIZE, ICON_SIZE, 14)
        g.fill()
      }

      // A pending question takes priority over the unread count.
      var label = asking ? '?' : count > 99 ? '99+' : String(count)
      var r = ICON_SIZE * 0.33
      var cx = ICON_SIZE - r - 1
      var cy = cfg.badgePosition === 'tr' ? r + 1 : ICON_SIZE - r - 1

      g.beginPath()
      g.arc(cx, cy, r, 0, Math.PI * 2)
      g.fillStyle = asking ? ASK_COLOR : cfg.badgeColor
      g.fill()
      g.lineWidth = 3
      g.strokeStyle = 'rgba(255, 255, 255, 0.92)'
      g.stroke()

      g.fillStyle = '#ffffff'
      g.font = 'bold ' + (label.length > 2 ? 19 : label.length > 1 ? 25 : 30) + 'px system-ui, sans-serif'
      g.textAlign = 'center'
      g.textBaseline = 'middle'
      g.fillText(label, cx, cy + 1)

      var href = canvas.toDataURL('image/png')
      iconLink().setAttribute('href', href)
      state.badgeHref = href
      state.badgePainted = true
    }

    /* ----------------------------------------------------------------- title */

    function applyTitle() {
      if (typeof document === 'undefined') return
      var cfg = state.cfg
      // Only strip a prefix this plugin wrote. The app replaces the title as
      // sessions change, and a title of its own that happens to start with a
      // count must survive untouched.
      var current = String(document.title || '')
      var base
      if (state.lastWritten && current === state.lastWritten) {
        base = state.lastBase || 'DeepSeek Harness'
      } else {
        base = current || 'DeepSeek Harness'
      }
      state.lastBase = base
      var next = base
      if (cfg && cfg.titlePrefix) {
        if (state.pending > 0) next = '(?) ' + base
        else if (state.unread > 0) next = '(' + state.unread + ') ' + base
      }
      state.lastWritten = next
      if (current !== next) document.title = next
    }

    function watchTitle(ctx) {
      if (typeof MutationObserver !== 'function') return
      var activation = state.activation
      var observer = new MutationObserver(function () {
        if (state.activation === activation && (state.unread > 0 || state.pending > 0)
          && document.title !== state.lastWritten) applyTitle()
      })
      observer.observe(document.head, { childList: true, subtree: true, characterData: true })
      own(ctx, 'dsh-badge: document title', function () { observer.disconnect() })
    }

    /* ----------------------------------------------------------------- sound */

    function ensureAudio() {
      if (!state.audio) {
        try {
          var Ctor = window.AudioContext || window.webkitAudioContext
          if (!Ctor) return null
          state.audio = new Ctor()
        } catch (e) {
          return null
        }
      }
      return state.audio
    }

    // Browsers block audio until the user interacts with the page. Resume on
    // the first gesture and keep listening only until it works once.
    //
    function armAudio(ctx) {
      function detach() {
        window.removeEventListener('pointerdown', unlock, true)
        window.removeEventListener('keydown', unlock, true)
      }
      function unlock() {
        if (!state.cfg || !state.cfg.sound) return
        var ac = ensureAudio()
        if (!ac) return
        if (ac.state === 'running') detach()
        else Promise.resolve(ac.resume()).then(detach, function () {})
      }
      window.addEventListener('pointerdown', unlock, true)
      window.addEventListener('keydown', unlock, true)
      own(ctx, 'dsh-badge: audio unlock', detach)
    }

    function readMuteDeadline() {
      try {
        var deadline = Number(window.localStorage.getItem(MUTE_KEY))
        return Number.isSafeInteger(deadline) && deadline <= 8.64e15 && deadline > 0 ? deadline : 0
      } catch (error) {
        return muteUntil
      }
    }

    function updateMute(deadline) {
      var now = Date.now()
      if (deadline > 0 && deadline <= now) {
        try {
          var storage = window.localStorage
          if (Number(storage.getItem(MUTE_KEY)) === deadline) storage.removeItem(MUTE_KEY)
        } catch (error) {
          // Only an available storage can expire the persisted timer.
        }
      }
      var next = Number.isSafeInteger(deadline) && deadline <= 8.64e15 && deadline > now ? deadline : 0
      clearTimeout(muteTimer)
      muteTimer = null
      if (next !== muteUntil) {
        muteUntil = next
        if (next) {
          muteRevision += 1
          state.audioResume = null
          for (var stop of playingStops) stop()
          playingStops.clear()
        }
        for (var listener of muteListeners) listener()
      }
      if (next) {
        muteTimer = setTimeout(function () {
          if (next <= Date.now()) expireMute()
          else updateMute(next)
        }, Math.min(next - now, 2147483647))
      }
    }

    function expireMute() {
      if (muteUntil && muteUntil <= Date.now()) updateMute(readMuteDeadline() || muteUntil)
    }

    function setMuteDeadline(deadline) {
      try {
        if (deadline) window.localStorage.setItem(MUTE_KEY, String(deadline))
        else window.localStorage.removeItem(MUTE_KEY)
      } catch (error) {
        // The timer still works for this page when storage is unavailable.
      }
      updateMute(deadline)
    }

    function subscribeMute(listener) {
      muteListeners.add(listener)
      return function () { muteListeners.delete(listener) }
    }

    function armMute(ctx) {
      function sync(event) {
        if (!event || event.key === MUTE_KEY || event.key === null) updateMute(readMuteDeadline())
      }
      window.addEventListener('storage', sync)
      window.addEventListener('focus', expireMute)
      document.addEventListener('visibilitychange', expireMute)
      own(ctx, 'dsh-badge: timed mute', function () {
        window.removeEventListener('storage', sync)
        window.removeEventListener('focus', expireMute)
        document.removeEventListener('visibilitychange', expireMute)
        clearTimeout(muteTimer)
        muteTimer = null
      })
      sync()
    }

    function tone(ac, freq, at, duration, type, volume) {
      var osc = ac.createOscillator()
      var gain = ac.createGain()
      osc.type = type || 'sine'
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0.0001, at)
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, volume), at + 0.012)
      gain.gain.exponentialRampToValueAtTime(0.0001, at + duration)
      osc.connect(gain)
      gain.connect(ac.destination)
      var stop = function () { step('stop chime', function () { osc.stop() }) }
      osc.onended = function () {
        playingStops.delete(stop)
        osc.disconnect()
        gain.disconnect()
      }
      osc.start(at)
      osc.stop(at + duration + 0.02)
      playingStops.add(stop)
    }

    function schedule(ac, cfg, kind) {
      var now = ac.currentTime + 0.02
      // Perceptual rather than linear: a linear 0.15 against 1.0 reads as the
      // same short blip on small speakers, so the low end is pulled down harder.
      var vol = Math.pow(Math.min(1, Math.max(0, cfg.volume)), 1.6) * 0.9
      state.lastChime = { volume: cfg.volume, preset: cfg.soundPreset, kind: kind, gain: vol }

      if (kind === 'error') {
        tone(ac, 392.0, now, 0.22, 'triangle', vol)
        tone(ac, 311.13, now + 0.16, 0.3, 'triangle', vol)
        return
      }

      if (cfg.soundPreset === 'beep') {
        tone(ac, 1000, now, 0.14, 'square', vol * 0.6)
        return
      }

      if (cfg.soundPreset === 'rise') {
        tone(ac, 659.25, now, 0.2, 'triangle', vol)
        tone(ac, 880.0, now + 0.09, 0.22, 'triangle', vol)
        tone(ac, 1318.51, now + 0.18, 0.3, 'triangle', vol)
        return
      }

      tone(ac, 880.0, now, 0.26, 'sine', vol)
      tone(ac, 1174.66, now + 0.1, 0.34, 'sine', vol)
    }

    // A session's updatedAt is the Host's last prompt time. Some deployments
    // reuse that value, so number consecutive completions with the same stamp.
    // Never put a session id, title or prompt in shared browser storage.
    function chimeKey(id, stamp, ordinal) {
      var text = JSON.stringify([id, stamp, ordinal])
      var hash = 2166136261
      for (var i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
      return hash >>> 0
    }

    // Coordinate the sound only. Every tab still updates its own unread count.
    // One lock per snapshot lets tabs receive the same turns in different batches.
    function playOnce(batch, play) {
      if (!batch) return play() // Local preview, not a session completion.
      var activation = state.activation
      var revision = muteRevision
      var entered = false

      function attempt(locked) {
        if (entered) return
        entered = true
        var now = Date.now()
        if (state.activation !== activation || !state.cfg.sound || revision !== muteRevision
          || muteUntil > now || readMuteDeadline() > now || now - batch.at > CHIME_WINDOW_MS) return

        var recent = new Map()
        try {
          var saved = JSON.parse(window.localStorage.getItem(CHIMES_KEY))
          if (Array.isArray(saved)) {
            for (var entry of saved.slice(-MAX_CHIMES)) {
              if (Array.isArray(entry) && Number.isInteger(entry[0]) && Number.isFinite(entry[1]) &&
                entry[1] <= now && now - entry[1] < CHIME_WINDOW_MS) recent.set(entry[0], entry[1])
            }
          }
        } catch (error) {
          // Storage disabled or damaged: keep local notifications working.
        }
        var fresh = batch.keys.filter(function (key) { return !recent.has(key) })
        if (!fresh.length) return
        function remember() {
          for (var key of fresh) recent.set(key, now)
          try {
            window.localStorage.setItem(CHIMES_KEY, JSON.stringify(Array.from(recent).slice(-MAX_CHIMES)))
          } catch (error) {
            // This page cannot share its receipt.
          }
        }
        var started = play()
        if (locked && started && typeof started.then === 'function') {
          // A tab denied autoplay must let a peer try. Bound the wait for a
          // custom audio URL so a slow download cannot block every later turn.
          var timer
          var timeout = new Promise(function (resolve) { timer = setTimeout(resolve, 1000) })
          return Promise.race([started, timeout]).then(remember, function () {}).finally(function () {
            clearTimeout(timer)
          })
        }
        if (started !== false) remember()
      }

      function fallback() { return attempt(false) }
      try {
        var locks = window.navigator && window.navigator.locks
        if (locks && typeof locks.request === 'function') {
          return locks.request(CHIMES_KEY, function () { return attempt(true) }).catch(fallback)
        }
      } catch (error) {
        // Web Locks may be unavailable on non-secure origins.
      }
      return fallback()
    }

    function playSound(kind, override, batch) {
      var cfg = override || state.cfg
      expireMute()
      if (!cfg || !cfg.sound || muteUntil > Date.now()) return
      if (kind === 'error' && !cfg.errorSound) return

      if (cfg.soundUrl) {
        playOnce(batch, function () {
          try {
            var audio = new Audio(cfg.soundUrl)
            audio.volume = cfg.volume
            var stop = function () { step('pause chime', function () { audio.pause() }) }
            var release = function () { playingStops.delete(stop) }
            audio.onended = release
            audio.onerror = release
            var p = audio.play()
            playingStops.add(stop)
            if (p && p.catch) p.catch(release)
            return p
          } catch (e) { return false }
        })
        return
      }

      var ac = ensureAudio()
      if (!ac) return

      function sound() { playOnce(batch, function () { schedule(ac, cfg, kind) }) }

      // A suspended context resumes asynchronously. Scheduling into it right
      // away drops the notes, which is why the first click used to be silent.
      if (ac.state === 'suspended' && typeof ac.resume === 'function') {
        if (state.audioResume) return
        var activation = state.activation
        var revision = muteRevision
        var resumed = Promise.resolve(ac.resume())
        state.audioResume = resumed
        resumed.then(function () {
          if (state.activation === activation && state.cfg.sound && muteRevision === revision
            && muteUntil <= Date.now()) sound()
        }).catch(function () {}).finally(function () {
          if (state.audioResume === resumed) state.audioResume = null
        })
        return
      }

      sound()
    }

    /* ---------------------------------------------------------------- counter */

    function updateDisplay() {
      step('favicon', paint)
      step('title', applyTitle)
    }

    function clear() {
      if (state.unread === 0) return
      state.unread = 0
      updateDisplay()
    }

    // The tab shows one question mark no matter how many sessions are waiting;
    // the count underneath is kept so it returns once the answers are in.
    function setAsking(count, unreadChanged) {
      var next = count > 0 ? count : 0
      var open = next > 0
      var changed = open !== (state.pending > 0)
      state.pending = next
      if (changed || unreadChanged) updateDisplay()
      reportAsking(open && !state.activation.pageHidden)
    }

    function cancelAskingRetry() {
      clearTimeout(state.askingRetry)
      state.askingRetry = null
    }

    function flushAsking() {
      var open = state.desiredAsking
      if (state.askingInFlight || state.askingRetry !== null || open === state.reportedAsking
        || typeof window.fetch !== 'function') return
      state.askingInFlight = true

      function settled(response) {
        state.askingInFlight = false
        // A deployment without the taskbar route has no question state to retry.
        if (response && (response.ok || [403, 404, 405].includes(response.status))) {
          state.reportedAsking = open
          if (response.ok && open && state.desiredAsking === open && state.activation) {
            state.askingRetry = setTimeout(function () {
              state.askingRetry = null
              state.reportedAsking = null
              flushAsking()
            }, ASKING_REFRESH_MS)
            state.askingRetry.unref?.()
          } else {
            flushAsking()
          }
          return
        }
        state.reportedAsking = null
        if (!state.activation) {
          if (state.desiredAsking !== false || state.closingRetried) return
          state.closingRetried = true
        }
        state.askingRetry = setTimeout(function () {
          state.askingRetry = null
          flushAsking()
        }, 1000)
        state.askingRetry.unref?.()
      }

      try {
        var pending = window.fetch('/dsh-badge/api/asking', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ asking: open, source: askingSource }),
          keepalive: true,
        })
        Promise.resolve(pending).then(settled, function () { settled() })
      } catch (error) {
        settled()
      }
    }

    function reportAsking(open) {
      if (state.desiredAsking !== open) {
        state.desiredAsking = open
        state.closingRetried = false
        cancelAskingRetry()
      }
      flushAsking()
    }

    function armAutoClear(ctx) {
      var timer
      var activation = state.activation

      function canClear() {
        return state.cfg && state.cfg.clearOnFocus && document.visibilityState === 'visible'
          && (typeof document.hasFocus !== 'function' || document.hasFocus())
      }
      function cancelClear() {
        clearTimeout(timer)
      }
      function maybeClear() {
        cancelClear()
        if (!canClear() || !state.unread) return
        // A turn finishing during this delay hasn't had its own reading time.
        var through = activation.completed
        timer = setTimeout(function () {
          if (!canClear()) return
          state.unread = Math.min(state.unread, activation.completed - through)
          updateDisplay()
        }, 1200)
      }
      function pageHidden() {
        cancelClear()
        activation.pageHidden = true
        reportAsking(false)
      }
      function pageShown() {
        activation.pageHidden = false
        step('interactions update', refreshAsking)
      }
      document.addEventListener('visibilitychange', maybeClear)
      window.addEventListener('focus', maybeClear)
      window.addEventListener('blur', cancelClear)
      window.addEventListener('pagehide', pageHidden)
      window.addEventListener('pageshow', pageShown)
      own(ctx, 'dsh-badge: focus listeners', function () {
        cancelClear()
        document.removeEventListener('visibilitychange', maybeClear)
        window.removeEventListener('focus', maybeClear)
        window.removeEventListener('blur', cancelClear)
        window.removeEventListener('pagehide', pageHidden)
        window.removeEventListener('pageshow', pageShown)
      })
    }

    /* --------------------------------------------------------------- sessions */

    function snapshotRow(row, previous, now) {
      var continuing = row.running && previous && previous.running
      return {
        pending: row.pendingInteraction,
        running: !!row.running,
        runningSince: row.running ? (continuing ? previous.runningSince : now) : 0,
        failed: !!(continuing && previous.failed),
        lastStamp: previous && previous.lastStamp,
        ordinal: previous ? previous.ordinal : 0,
      }
    }

    function watchTurnErrors(ctx) {
      if (!ctx || typeof ctx.inject !== 'function') return
      var activation = state.activation
      ctx.inject(['remote'], function (child) {
        if (state.activation !== activation) return
        var scope = child || ctx
        step('turn errors subscribe', function () {
          var remote = injected(scope, 'remote')
          if (!remote || typeof remote.$on !== 'function') return
          var off = remote.$on('api-session/error', function (id) {
            var turn = state.prev.get(id)
            if (state.activation === activation && turn && turn.running) turn.failed = true
          })
          own(scope, 'dsh-badge: turn errors', off)
        })
      })
    }

    // The session list is a service from another fiber: its snapshot can be
    // missing (the store has not published yet) or partial (ids without byId).
    // Reading it defensively is what keeps apply() from throwing on boot.
    function watchSessions(sessions, ctx) {
      var list = sessions && sessions.list
      if (!list || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function') {
        return false
      }

      var prev = state.prev
      var activation = state.activation

      function sync(initial) {
        var next = step('sessions snapshot', function () { return list.getSnapshot() })
        if (!next || !Array.isArray(next.ids) || !next.byId) return
        var live = new Set()
        var now = Date.now()
        var cfg = state.cfg
        var finished = []
        var failed = false

        for (var id of next.ids) {
          var item = next.byId[id]
          if (!item) {
            if (prev.has(id)) live.add(id)
            continue
          }
          if (item.origin === 'subagent' || item.parentId) continue
          live.add(id)
          var seen = prev.get(id)
          if (initial || !seen || seen.running !== !!item.running) {
            var row = snapshotRow(item, seen, now)
            if (!initial && seen && seen.running && now - seen.runningSince >= cfg.minTurnDurationMs) {
              var stamp = Number.isFinite(item.updatedAt) ? item.updatedAt : 0
              row.ordinal = seen.lastStamp === stamp ? seen.ordinal + 1 : 0
              row.lastStamp = stamp
              finished.push(chimeKey(id, stamp, row.ordinal))
              failed = failed || seen.failed
            }
            prev.set(id, row)
          } else {
            seen.pending = item.pendingInteraction
          }
        }

        prev.forEach(function (value, key) {
          if (!live.has(key)) prev.delete(key)
        })
        if (initial) return
        // A snapshot may contain many completions. Commit them before drawing
        // and give the user one notification for the simultaneous batch.
        state.unread += finished.length
        activation.completed += finished.length
        refreshAsking(finished.length > 0)
        if (finished.length > 0) {
          step('completion chime', function () {
            playSound(failed && cfg.errorSound ? 'error' : 'done', null, { at: now, keys: finished })
          })
        }
      }

      sync(true)
      var unsubscribe = step('sessions subscribe', function () {
        return list.subscribe(function () {
          if (state.activation !== activation) return
          step('sessions update', function () { sync(false) })
        })
      })
      own(ctx, 'dsh-badge: session watch', unsubscribe)
      return true
    }

    // Both stores can change: the session list owns which sessions are eligible,
    // while uiSession owns the pending questions for those sessions.
    function refreshAsking(unreadChanged) {
      var binding = state.interactions
      var snapshot = binding && step('interactions snapshot', function () { return binding.source.getSnapshot() })
      var asking = 0
      if (snapshot && typeof snapshot.forEach === 'function') {
        snapshot.forEach(function (entry, id) {
          if (entry && (binding.pendingOnly || entry.pendingInteraction) && state.prev.has(id)) asking += 1
        })
      } else {
        state.prev.forEach(function (entry) {
          if (entry.pending) asking += 1
        })
      }
      setAsking(asking, unreadChanged)
    }

    function bindInteractions(ctx, uiSession) {
      var pending = uiSession && uiSession.pendingInteractions
      var source = pending && typeof pending.getSnapshot === 'function' ? pending : uiSession && uiSession.sessionStatus
      if (!source || typeof source.getSnapshot !== 'function') return false
      var binding = { source: source, pendingOnly: source === pending }
      state.interactions = binding
      step('interactions update', refreshAsking)
      var off = step('interactions subscribe', function () {
        if (typeof source.subscribe === 'function') {
          return source.subscribe(function () {
            if (state.interactions === binding) step('interactions update', refreshAsking)
          })
        }
      })
      own(ctx, 'dsh-badge: interactions', function () {
        if (state.interactions === binding) state.interactions = null
        if (typeof off === 'function') off()
      })
      return true
    }

    function watchInteractions(ctx) {
      if (!ctx) return
      // Never read `ctx.uiSession` directly: cordis throws
      // `cannot get property "uiSession" without inject` for any name outside
      // the inject list, and that throw became a failed entry on boot.
      var direct = service(ctx, 'uiSession')
      if (bindInteractions(ctx, direct)) return
      if (typeof ctx.inject !== 'function') return
      var activation = state.activation
      step('interactions inject', function () {
        ctx.inject(['uiSession'], function (child) {
          if (state.activation !== activation) return
          try {
            bindInteractions(child, service(child, 'uiSession'))
          } catch (error) {
            noteError('interactions inject', error)
          }
        })
      })
    }

    /* --------------------------------------------------------------- settings */

    // The Plugins page in the settings sidebar hosts one card per configurable
    // plugin. A card registers into `plugins.item` and only appears while the
    // Host serves the matching settings namespace, so a deployment that never
    // loaded this plugin shows no trace of the page.
    var SETTINGS_NS = 'settings.badge'
    var NAMESPACES = ['badge', 'dsh-badge', 'badge-notify']
    // The bundle config slot is keyed by the installed package name; the browser
    // half cannot read package.json, so the name is spelled here.
    var BUNDLE_NAME = 'dsh-badge'

    var COPY = {
      zh: {
        title: '角标',
        description: '回合结束时的未读角标与提示音。',
        badgeColorLabel: '角标颜色',
        badgeColorHint: '十六进制颜色，例如 #f5455c。',
        badgePositionLabel: '角标位置',
        badgePositionHint: 'br 表示右下角，tr 表示右上角。',
        soundPresetLabel: '提示音',
        soundPresetHint: 'chime 是两音铃声，beep 是单声方波。',
        volumeLabel: '音量',
        volumeHint: '0 到 1 之间的小数。',
        minTurnDurationMsLabel: '最短回合时长（毫秒）',
        minTurnDurationHint: '短于该时长的回合不计角标、不响。',
        on: '开',
        off: '关',
        soundToggle: '提示音',
        soundToggleHint: '关掉之后只显示角标。',
        desktopBadgeToggle: '任务栏角标',
        desktopBadgeToggleHint: '只在 Windows 上有效。',
        clearOnFocusToggle: '切回前台清零',
        clearOnFocusToggleHint: '窗口回到前台后自动清空未读数。',
        positionBottomRight: '右下角',
        positionTopRight: '右上角',
        presetChime: '两音铃声',
        presetBeep: '单声方波',
        presetRise: '三音上行',
        preview: '试听当前音色',
        muteDuration: '定时静音（分钟）',
        muteStart: '开始静音',
        muteRestart: '重新计时',
        muteEnd: '结束静音',
        muteUntil: '提示音静音至',
        muteHint: '输入 1 至 1440 分钟，到期自动恢复提示音。',
        autoSaved: '已自动保存',
        retrySave: '重试保存',
        discard: '取消修改',
        overridden: '已覆盖',
        reset: '恢复默认',
        invalid: '这个值不合法，改好再保存。',
        save: '保存',
        saving: '保存中…',
        saveFailed: '部署没有接受这些值，已保留供你修改。',
        readOnly: '本部署的设置为只读。',
        unavailable: '该插件当前未加载，暂时无法配置。',
      },
      en: {
        title: 'Badge',
        description: 'The unread badge and chime for finished turns.',
        badgeColorLabel: 'Badge colour',
        badgeColorHint: 'Hex colour such as #f5455c.',
        badgePositionLabel: 'Badge corner',
        badgePositionHint: 'br for the bottom-right corner, tr for the top-right.',
        soundPresetLabel: 'Chime',
        soundPresetHint: 'chime is a two-note bell, beep a single square blip.',
        volumeLabel: 'Volume',
        volumeHint: 'A decimal between 0 and 1.',
        minTurnDurationMsLabel: 'Minimum turn length (ms)',
        minTurnDurationHint: 'Shorter turns stay quiet and raise no badge.',
        on: 'On',
        off: 'Off',
        soundToggle: 'Chime',
        soundToggleHint: 'Off leaves the badge without sound.',
        desktopBadgeToggle: 'Taskbar badge',
        desktopBadgeToggleHint: 'Windows only.',
        clearOnFocusToggle: 'Clear on focus',
        clearOnFocusToggleHint: 'Empty the count once the window comes back to the front.',
        positionBottomRight: 'Bottom right',
        positionTopRight: 'Top right',
        presetChime: 'Two-note chime',
        presetBeep: 'Square blip',
        presetRise: 'Three-note rise',
        preview: 'Preview current tone',
        muteDuration: 'Timed mute (minutes)',
        muteStart: 'Start mute',
        muteRestart: 'Restart timer',
        muteEnd: 'End mute',
        muteUntil: 'Chime muted until',
        muteHint: 'Set 1 to 1440 minutes. Chimes resume automatically when the timer expires.',
        autoSaved: 'Saved automatically',
        retrySave: 'Retry save',
        discard: 'Discard',
        overridden: 'Overridden',
        reset: 'Reset to default',
        invalid: 'That value is not valid; fix it before saving.',
        save: 'Save',
        saving: 'Saving…',
        saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
        readOnly: 'This deployment stores settings read-only.',
        unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
      },
    }

    var FIELDS = [
      'badgeColor',
      'badgePosition',
      'soundPreset',
      'volume',
      'minTurnDurationMs',
      'sound',
      'desktopBadge',
      'clearOnFocus',
    ]

    // Why the settings form is or is not on screen. Read it from the devtools
    // console with `__DSH_BADGE__.diag` when the page shows nothing.
    var DIAG = { build: '0.10.1', reason: '', lastError: '', served: null, registered: false }

    // `configForms` is not reachable as a property or through ctx.get; the
    // documented way is a dynamic inject, which hands back a child context
    // that carries it. Same shape dsh-context uses.
    function setupSettingsCard(ctx) {
      if (!ctx || typeof ctx.inject !== 'function') {
        DIAG.reason = 'ctx.inject missing'
        return
      }
      // All three names are injected here, so the callback may read them as
      // properties. They are no longer in the plugin-wide inject list (a missing
      // one must not park the whole entry in `pending`); the card still needs
      // them, and this is the scoped way to ask for them.
      var activation = state.activation
      ctx.inject(['configForms', 'slots', 'locale'], function (child) {
        if (state.activation !== activation) return
        try {
          mountSettingsCard(child)
        } catch (error) {
          DIAG.reason = 'mount failed: ' + (error && error.message)
        }
      })
    }

    function mountSettingsCard(ctx) {
      var activation = state.activation
      var configForms = injected(ctx, 'configForms')
      var slots = injected(ctx, 'slots')
      var locale = injected(ctx, 'locale')
      if (!configForms || !slots || !locale) {
        DIAG.reason = 'missing service: ' + [!configForms && 'configForms', !slots && 'slots', !locale && 'locale'].filter(Boolean).join(',')
        return
      }
      if (typeof configForms.whileServed !== 'function') {
        DIAG.reason = 'configForms has no whileServed'
        return
      }

      // Ask the mirror which namespaces the Host actually serves, so a blank
      // page names the reason instead of leaving it to guesswork.
      try {
        DIAG.formsApi = Object.keys(configForms)
        if (typeof configForms.describe === 'function') {
          var described = configForms.describe()
          if (described && typeof described === 'object') {
            DIAG.describeKeys = Object.keys(described).slice(0, 12)
            DIAG.describe = Array.from(
              described.namespaces || described.served || described.entries || Object.keys(described),
            ).slice(0, 40)
          } else {
            DIAG.describe = String(described)
          }
        }
      } catch (error) {
        DIAG.describe = 'err: ' + (error && error.message)
      }

      var runtime
      var primitives
      var react
      try {
        runtime = require('react/jsx-runtime')
        primitives = require('@deepseek-ai/dsh-client-ui-primitives')
        react = require('react')
      } catch (error) {
        DIAG.reason = 'require failed: ' + (error && error.message)
        return
      }

      var jsx = runtime.jsx
      var jsxs = runtime.jsxs
      var SettingsFormModel = primitives.SettingsFormModel
      if (!jsx || !jsxs || !SettingsFormModel || !react || typeof react.useState !== 'function') {
        DIAG.reason = 'primitives missing jsx runtime, SettingsFormModel or useState'
        return
      }

      var t = locale.bind(SETTINGS_NS)
      ctx.effect(function () {
        return locale.register(SETTINGS_NS, COPY)
      }, 'dsh-badge: settings copy')

      // Boolean fields are not part of the shared helpers, but a field spec is
      // only `{ field, format, parse }`, where parse returns a real value.
      function settingsBooleanField(name) {
        return {
          field: name,
          format: function (value) {
            if (value === true) return 'true'
            if (value === false) return 'false'
            return ''
          },
          parse: function (text) {
            var trimmed = String(text).trim()
            if (trimmed === '') return { kind: 'clear' }
            if (trimmed === 'true') return { kind: 'set', value: true }
            if (trimmed === 'false') return { kind: 'set', value: false }
            return undefined
          },
        }
      }

      function BadgeCardController(scope) {
        var self = this
        this.form = new SettingsFormModel(scope, [
          primitives.settingsTextField('badgeColor'),
          primitives.settingsTextField('badgePosition'),
          primitives.settingsTextField('soundPreset'),
          primitives.settingsNumberField('volume'),
          primitives.settingsNumberField('minTurnDurationMs'),
          settingsBooleanField('sound'),
          settingsBooleanField('desktopBadge'),
          settingsBooleanField('clearOnFocus'),
        ])
        this.store = this.form.bind(function () {
          var snapshot = self.form.shell()
          for (var i = 0; i < FIELDS.length; i += 1) {
            snapshot[FIELDS[i]] = self.form.field(FIELDS[i])
          }
          return snapshot
        })
      }
      BadgeCardController.prototype.inject = function () {
        var face = { hooks: { badgeCard: this.store } }
        var actions = this.form.actions()
        for (var key in actions) face[key] = actions[key]
        return face
      }
      BadgeCardController.prototype.dispose = function () {
        this.form.dispose()
      }

      // Colours the badge can take with one click; the picker covers the rest.
      var PRESET_COLORS = ['#f5455c', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#111827']

      var LABEL = { display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 6 }
      var HINT = { margin: '6px 0 0', fontSize: 12, opacity: 0.6 }
      var ROW = { marginBottom: 18 }
      var SWATCH = {
        width: 26,
        height: 26,
        padding: 0,
        borderRadius: '50%',
        border: '2px solid transparent',
        cursor: 'pointer',
      }

      function tag(text) {
        return jsx('span', {
          children: text,
          style: {
            marginLeft: 8,
            padding: '1px 6px',
            borderRadius: 5,
            fontSize: 11,
            fontWeight: 500,
            background: 'rgba(128,128,128,0.18)',
          },
        })
      }

      function choice(options, current, onPick, disabled) {
        return jsx('div', {
          style: { display: 'flex', gap: 8, flexWrap: 'wrap' },
          children: options.map(function (option) {
            var active = option.value === current
            return jsx('button', {
              type: 'button',
              key: option.value,
              disabled: disabled,
              onClick: function () {
                onPick(option.value)
              },
              children: option.label,
              style: {
                padding: '6px 14px',
                borderRadius: 8,
                font: 'inherit',
                fontSize: 13,
                fontWeight: active ? 600 : 400,
                color: 'inherit',
                cursor: disabled ? 'default' : 'pointer',
                border: '1px solid ' + (active ? 'currentColor' : 'rgba(128,128,128,0.35)'),
                background: active ? 'rgba(128,128,128,0.16)' : 'transparent',
              },
            })
          }),
        })
      }

      function MuteControls(props) {
        var translate = props.translate
        var pair = react.useState('30')
        var minutes = Number(pair[0])
        var valid = Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MUTE_MINUTES
        var muted = props.deadline > Date.now()
        var options = [{ value: 'start', label: translate(muted ? 'muteRestart' : 'muteStart') }]
        return jsxs('div', {
          style: ROW,
          children: [
            jsxs('label', {
              style: LABEL,
              children: [translate('muteDuration'), ' ', jsx('input', {
                type: 'number', min: 1, max: MAX_MUTE_MINUTES, step: 1,
                style: { marginLeft: 8, width: '6ch', font: 'inherit', color: 'inherit', background: 'transparent' },
                value: pair[0],
                onChange: function (event) { pair[1](event.target.value) },
              })],
            }),
            jsxs('div', {
              style: { display: 'flex', flexWrap: 'wrap', gap: 8 },
              children: [
                choice(options, '', function () {
                  if (state.activation === activation && valid) setMuteDeadline(Date.now() + minutes * 60000)
                }, !valid),
                muted ? choice([{ value: 'end', label: translate('muteEnd') }], '', function () {
                  if (state.activation === activation) setMuteDeadline(0)
                }, false) : null,
              ],
            }),
            jsx('p', {
              style: HINT,
              role: 'status',
              children: muted ? translate('muteUntil') + ' ' + new Date(props.deadline).toLocaleString() : translate('muteHint'),
            }),
          ],
        })
      }

      function BadgeCard(props) {
        var translate = props.t || t
        var snapshot = props.useBadgeCard(function (state) {
          return state
        })
        // The staged form echoes the Host's accepted value back, which can land
        // a frame late and snap a fresh pick back to the previous one. The local
        // draft wins until the accepted value catches up.
        var draftPair = react.useState({})
        var draft = draftPair[0] || {}
        var setDraft = draftPair[1]
        var deadline = react.useSyncExternalStore(subscribeMute, function () { return muteUntil })
        if (props.view === 'summary') return translate('description')

        var writable = snapshot.writable !== false
        var text = function (name) {
          var field = snapshot[name]
          return field && typeof field.text === 'string' ? field.text : ''
        }
        var value = function (name) {
          return Object.prototype.hasOwnProperty.call(draft, name) ? draft[name] : text(name)
        }

        // Changes take effect on the badge as they are made and are written
        // straight through. Only the slider debounces, because a drag fires on
        // every pixel and each write bumps the Host revision.
        var saveTimer = null
        var applyLive = function (patch) {
          if (!state.cfg) return
          state.cfg = Object.assign({}, state.cfg, patch)
          if (state.unread > 0) paint()
        }
        var flush = function () {
          try {
            props.save()
          } catch (error) {}
        }
        var edit = function (name) {
          return function (value) {
            props.edit(name, String(value))
            setDraft(function (previous) {
              var next = Object.assign({}, previous)
              next[name] = String(value)
              return next
            })
            var patch = {}
            if (name === 'volume') patch.volume = Number(value)
            else if (name === 'minTurnDurationMs') patch.minTurnDurationMs = Number(value) || 0
            else if (name === 'sound' || name === 'desktopBadge' || name === 'clearOnFocus') {
              patch[name] = value === 'true'
            } else patch[name] = value
            applyLive(patch)
            if (name === 'volume') {
              if (saveTimer) clearTimeout(saveTimer)
              saveTimer = setTimeout(flush, 450)
              return
            }
            flush()
          }
        }
        var heading = function (name, key) {
          var field = snapshot[name]
          return jsxs('label', {
            style: LABEL,
            children: [
              translate(key + 'Label'),
              field && field.overridden ? tag(translate('overridden')) : null,
            ],
          })
        }

        var color = value('badgeColor') || '#f5455c'
        var position = value('badgePosition') || 'br'
        var preset = value('soundPreset') || 'chime'
        var volume = Number(value('volume'))
        if (!isFinite(volume)) volume = 0.5
        var duration = value('minTurnDurationMs') || '1000'

        var colorRow = jsxs('div', {
          style: ROW,
          children: [
            heading('badgeColor', 'badgeColor'),
            jsxs('div', {
              style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
              children: PRESET_COLORS.map(function (value) {
                var active = value.toLowerCase() === color.toLowerCase()
                return jsx('button', {
                  type: 'button',
                  key: value,
                  disabled: !writable,
                  title: value,
                  onClick: function () {
                    edit('badgeColor')(value)
                  },
                  style: {
                    width: SWATCH.width,
                    height: SWATCH.height,
                    padding: 0,
                    borderRadius: '50%',
                    background: value,
                    cursor: writable ? 'pointer' : 'default',
                    border: active ? '2px solid currentColor' : '2px solid rgba(128,128,128,0.25)',
                  },
                })
              }).concat([
                jsx('input', {
                  type: 'color',
                  disabled: !writable,
                  value: color,
                  onChange: function (event) {
                    edit('badgeColor')(event.target.value)
                  },
                  style: {
                    width: 44,
                    height: 30,
                    padding: 0,
                    borderRadius: 6,
                    cursor: writable ? 'pointer' : 'default',
                    border: '1px solid rgba(128,128,128,0.35)',
                    background: 'transparent',
                  },
                }),
              ]),
            }),
            jsx('p', { style: HINT }, translate('badgeColorHint')),
          ],
        })

        var positionRow = jsxs('div', {
          style: ROW,
          children: [
            heading('badgePosition', 'badgePosition'),
            choice([
              { value: 'br', label: translate('positionBottomRight') },
              { value: 'tr', label: translate('positionTopRight') },
            ], position, edit('badgePosition'), !writable),
            jsx('p', { style: HINT }, translate('badgePositionHint')),
          ],
        })

        var soundRow = jsxs('div', {
          style: ROW,
          children: [
            heading('soundPreset', 'soundPreset'),
            jsxs('div', {
              style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
              children: [
                choice([
                  { value: 'chime', label: translate('presetChime') },
                  { value: 'beep', label: translate('presetBeep') },
                  { value: 'rise', label: translate('presetRise') },
                ], preset, function (value) {
                  edit('soundPreset')(value)
                  // Picking a tone plays it; otherwise the click looks inert.
                  playSound('done', { sound: true, soundPreset: value, volume: volume, soundUrl: '' })
                }, !writable),
                jsx('button', {
                  type: 'button',
                  disabled: !writable || deadline > Date.now(),
                  onClick: function () {
                    playSound('done', { sound: true, soundPreset: preset, volume: volume, soundUrl: '' })
                  },
                  children: translate('preview'),
                  style: {
                    padding: '6px 14px',
                    borderRadius: 8,
                    font: 'inherit',
                    fontSize: 13,
                    color: 'inherit',
                    cursor: writable ? 'pointer' : 'default',
                    border: '1px dashed rgba(128,128,128,0.45)',
                    background: 'transparent',
                  },
                }),
              ],
            }),
            jsx('p', { style: HINT }, translate('soundPresetHint')),
          ],
        })

        var volumeRow = jsxs('div', {
          style: ROW,
          children: [
            heading('volume', 'volume'),
            jsxs('div', {
              style: { display: 'flex', alignItems: 'center', gap: 12 },
              children: [
                jsx('input', {
                  type: 'range',
                  min: 0,
                  max: 1,
                  step: 0.05,
                  disabled: !writable,
                  value: volume,
                  onChange: function (event) {
                    edit('volume')(event.target.value)
                  },
                  style: { flex: 1, maxWidth: 280, accentColor: color },
                }),
                jsx('span', {
                  style: { fontSize: 13, minWidth: 40, fontVariantNumeric: 'tabular-nums' },
                }, Math.round(volume * 100) + '%'),
              ],
            }),
            jsx('p', { style: HINT }, translate('volumeHint')),
          ],
        })

        var durationRow = jsxs('div', {
          style: ROW,
          children: [
            heading('minTurnDurationMs', 'minTurnDurationMs'),
            jsx('input', {
              type: 'number',
              min: 0,
              step: 500,
              disabled: !writable,
              value: duration,
              onChange: function (event) {
                edit('minTurnDurationMs')(event.target.value)
              },
              style: {
                width: 140,
                padding: '6px 10px',
                borderRadius: 8,
                font: 'inherit',
                fontSize: 13,
                color: 'inherit',
                background: 'transparent',
                border: '1px solid rgba(128,128,128,0.35)',
              },
            }),
            jsx('p', { style: HINT }, translate('minTurnDurationHint')),
          ],
        })

        var toggleRow = function (name, key, hintKey) {
          // All three default to on, so an empty field (no accepted value yet)
          // must read as on rather than as off.
          var current = value(name) === 'false' ? 'false' : 'true'
          return jsxs('div', {
            style: ROW,
            children: [
              heading(name, key),
              choice(
                [
                  { value: 'true', label: translate('on') },
                  { value: 'false', label: translate('off') },
                ],
                current,
                function (next) {
                  edit(name)(next)
                },
                !writable,
              ),
              hintKey ? jsx('p', { style: HINT }, translate(hintKey)) : null,
            ],
          })
        }

        var footer = jsxs('div', {
          style: { display: 'flex', gap: 10, alignItems: 'center', marginTop: 22 },
          children: [
            !writable
              ? jsx('span', { children: translate('readOnly'), style: { fontSize: 12, opacity: 0.6 } })
              : jsx('span', {
                children: snapshot.saving === true ? translate('saving') : translate('autoSaved'),
                style: { fontSize: 12, opacity: 0.6 },
              }),
            snapshot.saveFailed
              ? jsx('button', {
                type: 'button',
                onClick: function () {
                  props.save()
                },
                children: translate('retrySave'),
                style: {
                  padding: '5px 12px',
                  borderRadius: 8,
                  font: 'inherit',
                  fontSize: 12,
                  color: 'inherit',
                  cursor: 'pointer',
                  background: 'transparent',
                  border: '1px solid rgba(128,128,128,0.35)',
                },
              })
              : null,
          ],
        })

        return jsxs('div', {
          children: [
            colorRow,
            positionRow,
            soundRow,
            volumeRow,
            durationRow,
            toggleRow('sound', 'soundToggle', 'soundToggleHint'),
            toggleRow('desktopBadge', 'desktopBadgeToggle', 'desktopBadgeToggleHint'),
            toggleRow('clearOnFocus', 'clearOnFocusToggle', 'clearOnFocusToggleHint'),
            jsx(MuteControls, { deadline: deadline, translate: translate }),
            footer,
          ],
        })
      }

      ctx.effect(function () {
        return configForms.whileServed(NAMESPACES, function (served) {
          try {
            DIAG.served = served && typeof served.forEach === 'function' ? Array.from(served) : String(served)
          } catch (error) {
            DIAG.served = 'unreadable'
          }
          var namespace = NAMESPACES[0]
          if (served && typeof served.has === 'function') {
            for (var i = 0; i < NAMESPACES.length; i += 1) {
              if (served.has(NAMESPACES[i])) {
                namespace = NAMESPACES[i]
                break
              }
            }
          }
          var scope = configForms.get(namespace)
          var controller = new BadgeCardController(scope)

          // Volatile fields are not serialized into the browser bundle, so the
          // config the page boots with holds only their defaults. The accepted
          // values live on the settings scope; adopt them and follow changes.
          try {
            var applyAccepted = function () {
              if (!scope || typeof scope.getSnapshot !== 'function') return
              var accepted = scope.getSnapshot()
              var values = accepted && accepted.value
              if (!values || typeof values !== 'object') return
              var patch = {}
              for (var key in values) {
                if (Object.prototype.hasOwnProperty.call(values, key)) patch[key] = values[key]
              }
              if (state.activation !== activation) return
              state.cfg = Object.assign({}, state.cfg, patch)
              if (state.unread > 0 || state.pending > 0) paint()
            }
            applyAccepted()
            if (typeof scope.subscribe === 'function') {
              ctx.effect(function () {
                return scope.subscribe(applyAccepted)
              }, 'dsh-badge: accepted config')
            }
          } catch (error) {
            DIAG.reason = 'scope read failed: ' + (error && error.message)
          }

          // `plugins.item` is the official-plugin list; a community bundle gets
          // its form from `plugins.bundle.config`, keyed by the package name.
          var remove = slots.inject('plugins.bundle.config', function () {
            DIAG.registered = true
            return slots.register({
              name: 'plugins.bundle.config',
              key: BUNDLE_NAME,
              locale: SETTINGS_NS,
              inject: function () {
                return controller.inject()
              },
            }, BadgeCard)
          })
          return function () {
            try {
              remove()
            } catch (error) {}
            try {
              controller.dispose()
            } catch (error) {}
          }
        })
      }, 'dsh-badge: settings card')
    }

    /* ------------------------------------------------------------------ apply */

    // A client entry that throws is reported as "did not activate" and the whole
    // page refuses to boot on 0.2.x. Nothing below is allowed to escape.
    function apply(ctx, config) {
      try {
        applyInner(ctx, config)
      } catch (error) {
        noteError('apply', error)
      }
    }

    function applyInner(ctx, config) {
      var cfg = readConfig(config)
      if (typeof document === 'undefined') return
      if (state.activation) deactivate(state.activation)
      if (!cfg.enabled) {
        state.unread = 0
        state.prev.clear()
        return
      }

      var activation = { ctx: ctx, disposers: new Set(), api: null, completed: 0 }
      state.activation = activation
      state.cfg = cfg
      // Published before the wiring: whatever fails below, the console keeps a
      // handle on the plugin and on the reason it gave up.
      activation.api = exposeApi(activation)
      if (ctx && typeof ctx.effect === 'function') {
        step('dispose effect', function () {
          ctx.effect(function () { return function () { deactivate(activation) } }, 'dsh-badge: client')
        })
      }

      step('icon', function () { loadBaseIcon(activation) })
      if (state.unread > 0) updateDisplay()
      step('mute', function () { armMute(ctx) })
      step('audio', function () { armAudio(ctx) })
      step('autoclear', function () { armAutoClear(ctx) })
      if (cfg.titlePrefix) step('title', function () { watchTitle(ctx) })
      step('sessions', function () {
        armSessions(ctx)
      })
      if (cfg.errorSound) step('turn errors', function () { watchTurnErrors(ctx) })
      step('interactions', function () {
        state.interactions = null
        watchInteractions(ctx)
        refreshAsking()
      })
      // A broken settings card must never cost the user the badge or the chime.
      step('settings', function () {
        setupSettingsCard(ctx)
      })
    }

    function deactivate(activation) {
      if (state.activation !== activation) return
      state.activation = null
      for (var dispose of activation.disposers) dispose()
      state.cfg = null
      state.pending = 0
      state.audioResume = null
      cancelAskingRetry()
      if (state.desiredAsking !== null) reportAsking(false)
      step('restore favicon', restoreIcon)
      state.iconLink = null
      state.baseIcon = null
      state.baseIconLoaded = false
      if (state.lastWritten && document.title === state.lastWritten) document.title = state.lastBase
      state.lastWritten = null
      if (window.__DSH_BADGE__ === activation.api) delete window.__DSH_BADGE__
    }

    // The session service is the one thing the badge cannot work without, so it
    // is fetched now and, if this build registers it later, once more through a
    // dynamic inject instead of parking the whole entry in `pending`.
    function armSessions(ctx) {
      var bound = false

      function bind(sessions, source) {
        if (bound) return
        if (watchSessions(sessions, source)) bound = true
      }

      var now = service(ctx, 'sessions')
      if (now && now.list) {
        bind(now, ctx)
        return
      }
      if (!ctx || typeof ctx.inject !== 'function') return
      var activation = state.activation
      ctx.inject(['sessions'], function (child) {
        if (state.activation !== activation) return
        try {
          var late = service(child, 'sessions')
          if (late && late.list) bind(late, child)
        } catch (error) {
          noteError('sessions inject', error)
        }
      })
    }

    function exposeApi(activation) {
      // Manual hooks: `__DSH_BADGE__.test(3)` in the devtools console,
      // and the same surface the demo page drives.
      var api = {
        // Live values, not the boot copy: the settings scope replaces state.cfg.
        get config() {
          return state.cfg
        },
        diag: DIAG,
        test: function (count) {
          if (state.activation !== activation) return state.unread
          state.unread = typeof count === 'number' && count > 0 ? Math.floor(count) : 1
          updateDisplay()
          playSound('done')
          return state.unread
        },
        setCount: function (count) {
          if (state.activation !== activation) return state.unread
          state.unread = Math.max(0, Math.floor(count || 0))
          updateDisplay()
          return state.unread
        },
        getCount: function () {
          return state.unread
        },
        lastChime: function () {
          return state.lastChime
        },
        clear: function () {
          if (state.activation === activation) clear()
        },
        sound: function (kind) {
          if (state.activation === activation) playSound(kind === 'error' ? 'error' : 'done')
        },
      }
      window.__DSH_BADGE__ = api
      return api
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
