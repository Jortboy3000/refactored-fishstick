// Video/audio player: resume, progress sync, Up Next and auto-play, skip intro, auto-hiding controls bar.
(function () {
  var p = document.getElementById('player'); if (!p) return
  var info = {}
  try { info = JSON.parse(p.dataset.info || '{}') } catch (e) {}
  var lastSent = 0, lastTime = 0, ready = false
  var $ = function (id) { return document.getElementById(id) }
  var token = (document.querySelector('meta[name=csrf]') || {}).content

  p.addEventListener('loadedmetadata', function () {
    var start = info.start || 0
    if (start > 5 && start < p.duration - 10 && Math.abs(p.currentTime - start) > 3) p.currentTime = start
    lastTime = p.currentTime; ready = true
  })
  function send (force) {
    if (!p.duration || !isFinite(p.duration)) return
    if (!force && Math.abs(p.currentTime - lastSent) < 10) return
    lastSent = p.currentTime
    saveProgress({ id: info.id, idx: info.idx, pos: p.currentTime, dur: p.duration }, force)
  }
  p.addEventListener('timeupdate', function () { send(false); buttons(); if (!p.seeking) lastTime = p.currentTime })
  p.addEventListener('pause', function () { send(true) })
  p.addEventListener('play', function () { if (castDev) p.pause() })
  window.addEventListener('pagehide', function () { send(true) })

  // ---- Auto-play: on unless you turn it off; after 3 episodes in a row with no touch, ask "Still watching?"
  var store = function (k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v) } catch (e) {} }
  var autoOn = function () { return store('autoplay') !== 'off' }
  var chain = 0
  try { chain = Number(sessionStorage.getItem('autoChain')) || 0 } catch (e) {}
  var setChain = function (n) { chain = n; try { sessionStorage.setItem('autoChain', n) } catch (e) {} }
  ;['pointerdown', 'keydown'].forEach(function (ev) { document.addEventListener(ev, function () { if (chain) setChain(0) }, true) })

  var box = $('upnext'), timer = null
  function hideBox () { clearInterval(timer); timer = null; if (box) box.hidden = true }
  function showUpNext () {
    var n = info.next; if (!n || !box) return
    hideBox()
    var still = chain >= 3
    box.innerHTML = '<div class="upnext-row">' + (n.art && n.id !== info.id ? '<img alt="">' : '') +
      '<div><p class="muted small" id="un-kicker"></p><p class="upnext-title"><b></b></p><p class="muted small" id="un-sub"></p></div></div>' +
      '<div class="btns"><button class="btn primary small" id="un-play"></button><button class="ghost small" id="un-cancel">' + (still ? 'Stop' : 'Cancel') + '</button></div>' +
      '<label class="check small"><input type="checkbox" id="un-auto"> Auto-play next episode</label>'
    if (box.querySelector('img')) box.querySelector('img').src = n.art
    $('un-kicker').textContent = still ? 'Still watching?' : 'Up next' + (n.label ? ' · ' + n.label : '')
    box.querySelector('b').textContent = n.title
    $('un-play').textContent = still ? 'Keep watching' : 'Play now'
    $('un-auto').checked = autoOn()
    $('un-auto').onchange = function () { store('autoplay', this.checked ? 'on' : 'off'); if (!this.checked) { clearInterval(timer); $('un-sub').textContent = '' } else if (!timer) count() }
    $('un-play').onclick = function () { setChain(0); go(n) }
    $('un-cancel').onclick = hideBox
    box.hidden = false
    var left = 10
    function count () {
      var sub = $('un-sub')
      sub.textContent = 'Starting in ' + left + 's'
      timer = setInterval(function () {
        left--
        sub.textContent = 'Starting in ' + left + 's'
        if (left <= 0) { clearInterval(timer); setChain(chain + 1); go(n) }
      }, 1000)
    }
    if (autoOn() && !still) count()
  }

  // ---- Load the next file in place: fullscreen stays on and phones keep letting it play
  function go (n) {
    hideBox()
    send(true)
    var fallback = setTimeout(function () { location.href = n.url }, 15000)
    var sub = $('un-sub'); if (sub) sub.textContent = 'Loading…'
    fetch('/api/play/' + encodeURIComponent(n.id) + '/' + n.idx).then(function (r) {
      if (!r.ok) throw new Error(r.status)
      return r.json()
    }).then(function (next) {
      clearTimeout(fallback)
      if (next.kind !== (p.tagName === 'VIDEO' ? 'video' : 'audio')) { location.href = n.url; return }
      load(next)
    }).catch(function () { clearTimeout(fallback); location.href = n.url })
  }
  // ---- Play as is, or convert on the server (HLS) when this browser can't play the file
  var hls = null, mode = 'direct', failed = function () {}
  function conv (on) { var c = $('converting'); if (c) c.hidden = !on }
  function canHevc () {
    try { return !!(p.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') || p.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"')) } catch (e) { return false }
  }
  function detach () {
    if (hls) { try { hls.destroy() } catch (e) {} hls = null }
  }
  function attach () {
    detach()
    var c = info.compat
    if (p.tagName === 'VIDEO' && info.hls && (c === 'no' || (c === 'hevc' && !canHevc()))) return convert()
    mode = 'direct'
    if (p.getAttribute('src') !== info.src) { p.src = info.src; p.load() }
  }
  function convert () {
    detach()
    mode = 'hls'
    var cp = $('cant-play'); if (cp) cp.hidden = true
    conv(true)
    var at = p.currentTime > 1 ? p.currentTime : (info.start || 0)
    if (window.Hls && Hls.isSupported()) {
      var retried = false
      hls = new Hls({ startPosition: at > 5 ? at : -1, enableWorker: false, maxBufferLength: 30, fragLoadingTimeOut: 90000, manifestLoadingTimeOut: 180000 })
      hls.on(Hls.Events.ERROR, function (ev, d) {
        if (!d.fatal) return
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR && !retried) { retried = true; hls.startLoad(); return }
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !retried) { retried = true; hls.recoverMediaError(); return }
        var why = d.response && d.response.text ? 'Converting didn’t work: ' + String(d.response.text).slice(0, 160) + '.' : 'Converting it didn’t work either.'
        showCantPlay(why)
      })
      hls.loadSource(info.hls)
      hls.attachMedia(p)
      hls.on(Hls.Events.MANIFEST_PARSED, function () { var pr = p.play(); if (pr && pr.catch) pr.catch(function () {}) })
    } else if (p.canPlayType('application/vnd.apple.mpegurl')) {
      // iPhone Safari plays HLS itself
      p.src = info.hls; p.load()
      var pr = p.play(); if (pr && pr.catch) pr.catch(function () {})
    } else {
      showCantPlay('This browser can’t play converted video.')
    }
  }

  function load (next) {
    info = next; lastSent = 0; lastTime = 0; ready = false; introSkipped = false; skipFrom = null
    Array.prototype.slice.call(p.querySelectorAll('track')).forEach(function (t) { t.remove() })
    next.tracks.forEach(function (t, i) {
      var el = document.createElement('track'); el.kind = 'subtitles'; el.src = t.src; el.label = t.label
      if (t.lang) el.srclang = t.lang
      if (i === 0) el.default = true
      p.appendChild(el)
    })
    if (!castDev) {
      attach()
      var pr = p.play(); if (pr && pr.catch) pr.catch(function () {})
    }
    try { history.replaceState(null, '', next.url) } catch (e) {}
    document.title = next.heading + ' · Stream'
    if ($('player-title')) $('player-title').textContent = next.heading
    if ($('back-link')) $('back-link').href = next.back
    if ($('back-title')) $('back-title').textContent = next.show
    var prev = $('prev-link'), nx = $('next-link')
    if (prev) { prev.href = next.prev || '#'; prev.hidden = !next.prev }
    if (nx) { nx.href = next.next ? next.next.url : '#'; nx.hidden = !next.next }
    var note = $('player-note'); if (note) { note.textContent = next.note; note.hidden = !next.note }
    var cp = $('cant-play'); if (cp) cp.hidden = true
    meta()
  }
  p.addEventListener('ended', function () { send(true); if (info.next) showUpNext() })

  // Next/previous links load in place too
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('#next-link')
    if (a && info.next) { e.preventDefault(); setChain(0); go(info.next) }
  })

  // ---- "Skip intro" (learned) and "Next episode" near the end
  var skipBtn = $('skip-intro'), nextBtn = $('next-ep'), introSkipped = false, skipFrom = null, skipTimer
  function buttons () {
    var t = p.currentTime, d = p.duration
    if (skipBtn) {
      var i = info.intro
      skipBtn.hidden = !(i && !introSkipped && d > i.end * 2 && t >= Math.max(0, i.start - 2) && t < i.end - 3) || (box && !box.hidden)
    }
    if (nextBtn) {
      var near = info.next && info.kind === 'video' && d > 600 && d - t <= Math.max(30, d * 0.03) && d - t > 1
      nextBtn.hidden = !near || (box && !box.hidden)
    }
  }
  if (skipBtn) skipBtn.onclick = function () { introSkipped = true; if (info.intro) p.currentTime = info.intro.end; buttons() }
  if (nextBtn) nextBtn.onclick = function () { setChain(0); go(info.next) }

  // Learn the intro: a jump of 15s–4min forward in the first 10 minutes of an episode, when it settles
  p.addEventListener('seeking', function () {
    if (!ready || !info.label || info.kind !== 'video') return
    if (skipFrom === null) skipFrom = lastTime
    clearTimeout(skipTimer)
    skipTimer = setTimeout(function () {
      var from = skipFrom, to = p.currentTime; skipFrom = null
      if (introSkipped || from > 600 || to - from < 15 || to - from > 240) return
      if (info.intro && Math.abs(info.intro.end - to) < 5) return
      info.intro = { start: Math.round(from), end: Math.round(to) }; introSkipped = true
      fetch('/api/intro', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF': token }, body: JSON.stringify({ id: info.id, from: from, to: to }) }).catch(function () {})
    }, 2500)
  })

  // Keyboard: space play/pause, arrows seek, f fullscreen, n next
  document.addEventListener('keydown', function (e) {
    if (e.target.tagName === 'INPUT' || castDev) return
    if (e.key === ' ' && e.target !== p) { e.preventDefault(); p.paused ? p.play() : p.pause() }
    else if (e.key === 'ArrowRight' && e.target !== p) p.currentTime += 10
    else if (e.key === 'ArrowLeft' && e.target !== p) p.currentTime -= 10
    else if (e.key === 'f' && p.requestFullscreen) { document.fullscreenElement ? document.exitFullscreen() : p.requestFullscreen() }
    else if (e.key === 'n' && info.next) go(info.next)
  })

  // Hide the top bar while a video plays and the mouse is still
  if (p.tagName === 'VIDEO') {
    var idleTimer
    var wake = function () {
      document.body.classList.remove('idle'); clearTimeout(idleTimer)
      idleTimer = setTimeout(function () { if (!p.paused) document.body.classList.add('idle') }, 2500)
    }
    ;['mousemove', 'keydown', 'touchstart'].forEach(function (ev) { document.addEventListener(ev, wake) })
    p.addEventListener('pause', wake); p.addEventListener('play', wake)
  }

  // Speed: 1× → 1.25× → 1.5× → 2× → 0.75×, remembered for next time
  var speeds = [1, 1.25, 1.5, 2, 0.75], speedBtn = document.getElementById('speed')
  var saved = 1
  try { saved = Number(localStorage.getItem('speed')) || 1 } catch (e) {}
  function setSpeed (v) {
    p.playbackRate = v; p.defaultPlaybackRate = v
    if (speedBtn) speedBtn.textContent = v + '×'
    try { localStorage.setItem('speed', v) } catch (e) {}
  }
  if (speeds.indexOf(saved) >= 0) setSpeed(saved)
  if (speedBtn) speedBtn.addEventListener('click', function () { setSpeed(speeds[(speeds.indexOf(p.playbackRate) + 1) % speeds.length] || 1) })
  p.addEventListener('loadedmetadata', function () { if (p.playbackRate !== p.defaultPlaybackRate) p.playbackRate = p.defaultPlaybackRate })

  // Lock screen / headphone / car controls
  function meta () {
    if (!('mediaSession' in navigator)) return
    try {
      var art = info.art ? [{ src: new URL(info.art, location.href).href, sizes: '512x512' }] : []
      navigator.mediaSession.metadata = new MediaMetadata({ title: info.heading || info.title || document.title, album: info.show || '', artwork: art })
    } catch (e) {}
  }
  if ('mediaSession' in navigator) {
    var ms = navigator.mediaSession
    meta()
    var on = function (a, f) { try { ms.setActionHandler(a, f) } catch (e) {} }
    on('play', function () { p.play() }); on('pause', function () { p.pause() })
    on('seekbackward', function (d) { p.currentTime = Math.max(0, p.currentTime - (d.seekOffset || 10)) })
    on('seekforward', function (d) { p.currentTime = Math.min(p.duration || 1e9, p.currentTime + (d.seekOffset || 10)) })
    on('seekto', function (d) { if (d.seekTime != null) p.currentTime = d.seekTime })
    on('previoustrack', function () { if (info.prev) location.href = info.prev; else p.currentTime = 0 })
    on('nexttrack', function () { if (info.next) go(info.next) })
  }

  if (p.tagName === 'VIDEO') {
    // Phone turned sideways while playing: go fullscreen. Back upright: leave it.
    var mq = window.matchMedia && matchMedia('(orientation: landscape) and (max-height: 500px)')
    if (mq && mq.addEventListener) {
      mq.addEventListener('change', function () {
        try {
          if (mq.matches && !p.paused && !document.fullscreenElement && p.requestFullscreen) p.requestFullscreen().catch(function () {})
          else if (!mq.matches && document.fullscreenElement) document.exitFullscreen().catch(function () {})
        } catch (e) {}
      })
    }

    // The browser can't play it (often MKV with unsupported codecs): offer another app instead of a black screen
    var box2 = document.getElementById('cant-play')
    var showCantPlay = function (why) {
      if (!box2 || !box2.hidden) return
      conv(false)
      if (why) $('cant-why').textContent = why + ' Open it in VLC or another video app instead:'
      var url = new URL(info.src, location.href)
      var android = /Android/i.test(navigator.userAgent), ios = /iPhone|iPad|iPod/i.test(navigator.userAgent)
      var app = document.getElementById('open-app'), vlc = document.getElementById('open-vlc')
      app.href = url.href; vlc.href = url.href
      if (android) {
        app.href = 'intent://' + url.host + url.pathname + url.search + '#Intent;scheme=' + url.protocol.replace(':', '') + ';type=video/*;end'
        vlc.href = 'vlc://' + url.href
      } else if (ios) {
        app.hidden = true
        vlc.href = 'vlc-x-callback://x-callback-url/stream?url=' + encodeURIComponent(url.href)
      } else if (!box2.querySelector('.vlc-tip')) {
        app.textContent = 'Download the file'; app.setAttribute('download', '')
        vlc.hidden = true
        var tip = document.createElement('p'); tip.className = 'muted small vlc-tip'
        tip.textContent = 'On a computer: in VLC choose Media → Open Network Stream and paste ' + url.href
        box2.appendChild(tip)
      }
      box2.hidden = false
    }
    // Playing as is failed: convert it, unless that's what already failed
    failed = function () {
      if (mode === 'direct' && info.hls) convert()
      else if (mode !== 'hls') showCantPlay()
    }
    p.addEventListener('error', function () { if (mode === 'direct') failed() })
    // Some browsers "play" an unsupported video as sound only: no picture after it starts
    p.addEventListener('playing', function () {
      conv(false)
      setTimeout(function () { if (mode === 'direct' && !p.videoWidth && p.readyState >= 2) failed() }, 1500)
    })
  }
  // Start: files the server says this browser can't play go straight to converting
  if (p.tagName === 'VIDEO' && !p.getAttribute('src')) attach()

  // ---- Play on TV: the server tells the TV what to play; this page becomes the remote
  var castDev = null, castTimer = null, castBusy = false, castLast = {}, dragging = false
  var panel = $('cast-panel'), castBox = $('casting')
  function api (url, body) {
    return fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF': token }, body: JSON.stringify(body) } : {})
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Something went wrong'); return j }) })
  }
  var fmt = function (t) { t = Math.max(0, Math.floor(t || 0)); var h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60; return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s }
  function listTvs (fresh) {
    var list = $('cast-list')
    list.innerHTML = '<p class="loading"><span class="spinner"></span>Looking for TVs…</p>'
    api('/api/cast/devices' + (fresh ? '?fresh=1' : '')).then(function (j) {
      list.textContent = ''
      j.devices.forEach(function (d) {
        var b = document.createElement('button'); b.type = 'button'; b.className = 'cast-dev'
        b.innerHTML = '<b></b><span class="muted small"></span>'
        b.querySelector('b').textContent = d.name
        b.querySelector('span').textContent = d.kind === 'chromecast' ? (d.model || 'Chromecast') : (d.model || 'Smart TV') + ' · DLNA'
        b.onclick = function () { panel.hidden = true; startCast(d, p.currentTime) }
        list.appendChild(b)
      })
      if (!j.devices.length) list.innerHTML = '<p class="muted small">No TVs found. Check the TV is on and on the same Wi-Fi, or type its address below.</p>'
      var again = document.createElement('button'); again.type = 'button'; again.className = 'ghost small'; again.textContent = 'Search again'
      again.onclick = function () { listTvs(true) }
      list.appendChild(again)
    }).catch(function (e) { list.textContent = e.message })
  }
  if ($('cast-btn')) $('cast-btn').onclick = function () { if (castDev) return; panel.hidden = !panel.hidden; if (!panel.hidden) listTvs(false) }
  if ($('cast-close')) $('cast-close').onclick = function () { panel.hidden = true }
  if ($('cast-add')) $('cast-add').onsubmit = function (e) {
    e.preventDefault()
    var input = this.elements.addr, btn = this.querySelector('button')
    btn.disabled = true
    api('/api/cast/add', { addr: input.value }).then(function () { input.value = ''; listTvs(false) })
      .catch(function (err) { alert(err.message) }).then(function () { btn.disabled = false })
  }

  function showCasting (d) {
    castDev = d
    try { sessionStorage.setItem('castDev', JSON.stringify(d)) } catch (e) {}
    p.pause()
    // stop fetching here, so the converter only works for the TV
    if (mode === 'hls') { info.start = p.currentTime; detach(); p.removeAttribute('src'); p.load() }
    $('cast-name').textContent = d.name
    $('cast-title').textContent = info.heading || info.title
    $('cast-state').textContent = 'Connecting to the TV…'
    $('cast-next-btn').hidden = !info.next
    castBox.hidden = false
    document.body.classList.add('is-casting')
    clearInterval(castTimer)
    castTimer = setInterval(pollCast, 1000)
  }
  function startCast (d, at) {
    showCasting(d)
    castBusy = true
    api('/api/cast/play', { device: d.id, id: info.id, idx: info.idx, at: at || 0 })
      .then(function (st) { castBusy = false; updateCast(st) })
      .catch(function (e) { castBusy = false; $('cast-state').textContent = e.message; setTimeout(function () { if (castDev === d) endCast(null) }, 4000) })
  }
  function updateCast (st) {
    castLast = st
    var label = { loading: 'Starting…', buffering: 'Loading…', playing: '', paused: 'Paused', ended: 'Finished', error: st.error || 'The TV had a problem' }[st.state]
    $('cast-state').textContent = (label || '') + (st.converted && st.state !== 'error' ? (label ? ' · ' : '') + 'converted for the TV' : '')
    $('cast-toggle').textContent = st.state === 'paused' ? 'Play' : 'Pause'
    if (st.duration && !dragging) {
      $('cast-seek').value = Math.round((st.position || 0) / st.duration * 1000)
      $('cast-pos').textContent = fmt(st.position); $('cast-dur').textContent = fmt(st.duration)
    }
    if (st.volume != null && document.activeElement !== $('cast-vol')) $('cast-vol').value = Math.round(st.volume * 100)
    if (st.position > 0 && st.duration) saveProgress({ id: info.id, idx: info.idx, pos: st.position, dur: st.duration })
  }
  function pollCast () {
    if (!castDev || castBusy) return
    api('/api/cast/status?device=' + encodeURIComponent(castDev.id)).then(function (st) {
      if (!castDev || castBusy) return
      if (st.ref && (st.ref.id !== info.id || st.ref.idx !== info.idx)) return
      if (st.state === 'ended') return castNext()
      if (st.state === 'stopped') { $('cast-state').textContent = 'Stopped on the TV'; return endCast(castLast.position) }
      updateCast(st)
    }).catch(function () {})
  }
  // Finished on the TV: the next episode plays there too
  function castNext () {
    var n = info.next
    if (!n || !autoOn()) { updateCast({ state: 'ended', position: castLast.duration, duration: castLast.duration }); clearInterval(castTimer); return }
    castBusy = true
    $('cast-state').textContent = 'Up next: ' + n.title
    fetch('/api/play/' + encodeURIComponent(n.id) + '/' + n.idx).then(function (r) { return r.json() }).then(function (next) {
      load(next)
      $('cast-title').textContent = next.heading
      $('cast-next-btn').hidden = !next.next
      castBusy = false
      startCast(castDev, 0)
    }).catch(function () { castBusy = false })
  }
  function endCast (pos) {
    clearInterval(castTimer); castTimer = null
    castDev = null
    try { sessionStorage.removeItem('castDev') } catch (e) {}
    castBox.hidden = true
    document.body.classList.remove('is-casting')
    if (mode === 'hls' || !p.getAttribute('src')) { if (pos > 0) info.start = pos; attach() } else if (pos > 0) p.currentTime = pos
  }
  function ctl (action, value) {
    if (!castDev) return
    api('/api/cast/control', { device: castDev.id, action: action, value: value }).then(updateCast).catch(function (e) { $('cast-state').textContent = e.message })
  }
  if (castBox) {
    $('cast-toggle').onclick = function () { ctl(castLast.state === 'paused' ? 'play' : 'pause') }
    $('cast-back').onclick = function () { ctl('seek', Math.max(0, (castLast.position || 0) - 10)) }
    $('cast-fwd').onclick = function () { ctl('seek', (castLast.position || 0) + 30) }
    var seek = $('cast-seek')
    seek.oninput = function () { dragging = true; if (castLast.duration) $('cast-pos').textContent = fmt(seek.value / 1000 * castLast.duration) }
    seek.onchange = function () { dragging = false; if (castLast.duration) ctl('seek', seek.value / 1000 * castLast.duration) }
    $('cast-vol').onchange = function () { ctl('volume', this.value / 100) }
    $('cast-next-btn').onclick = function () { castLast.state = 'ended'; castNext() }
    $('cast-stop').onclick = function () {
      var d = castDev; if (!d) return
      api('/api/cast/stop', { device: d.id }).catch(function () { return {} }).then(function (st) {
        endCast(st.position || castLast.position)
        var pr = p.play(); if (pr && pr.catch) pr.catch(function () {})
      })
    }
    // Came back to this page while it's on the TV: show the remote again
    var saved = null
    try { saved = JSON.parse(sessionStorage.getItem('castDev') || 'null') } catch (e) {}
    if (saved) {
      p.pause()
      api('/api/cast/status?device=' + encodeURIComponent(saved.id)).then(function (st) {
        if (st.ref && st.ref.id === info.id && st.ref.idx === info.idx && st.state !== 'stopped') { showCasting(saved); updateCast(st) }
        else { try { sessionStorage.removeItem('castDev') } catch (e) {} }
      }).catch(function () {})
    }
  }
})()
