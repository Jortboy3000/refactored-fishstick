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
  function conv (on, text) {
    var c = $('converting'); if (!c) return
    c.hidden = !on
    if (text && c.lastElementChild) c.lastElementChild.textContent = text
  }
  function canHevc () {
    try { return !!(p.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') || p.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"')) } catch (e) { return false }
  }
  function detach () {
    if (hls) { try { hls.destroy() } catch (e) {} hls = null }
  }
  // ---- Quality. "orig" is the file as it is (or converted at full quality when it must be);
  // the others are converted smaller on the server. Auto picks from your connection speed and
  // the file's bitrate, and steps down if the video keeps stopping to load.
  var ORDER = ['orig', '1080', '720', '480', '360']
  var NEED = { 1080: 8.5, 720: 4.4, 480: 1.7, 360: 0.85 } // Mbit/s with sound
  var level = null, speedMbps = 0, attachSeq = 0
  function pref () { var v = store('quality'); return ORDER.indexOf(v) >= 0 ? v : 'auto' }
  function convertsOnly () { var c = info.compat; return c === 'no' || (c === 'hevc' && !canHevc()) }
  // Download a bit from the server and time it; remembered for 10 minutes
  function measure (cb) {
    try { var c = JSON.parse(sessionStorage.getItem('speed') || 'null'); if (c && Date.now() - c.at < 600000) { speedMbps = c.mbps; return cb(c.mbps) } } catch (e) {}
    var timed = function (kb) {
      var t0 = performance.now()
      return fetch('/api/speed?kb=' + kb + '&t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.arrayBuffer() })
        .then(function (b) { return { secs: (performance.now() - t0) / 1000, bytes: b.byteLength } })
    }
    var done = function (r) {
      speedMbps = r.bytes * 8 / 1e6 / Math.max(r.secs, 0.005)
      try { sessionStorage.setItem('speed', JSON.stringify({ mbps: speedMbps, at: Date.now() })) } catch (e) {}
      cb(speedMbps)
    }
    // small first (also opens the connection); a bigger one only when that was quick
    timed(256).then(function (r) { return r.secs > 0.6 ? r : timed(2048) }).then(done).catch(function () { cb(0) })
  }
  // levels that make sense for this file: none bigger than the picture itself
  function levelsFor () {
    var h = info.height || 0
    var out = ORDER.slice(1).filter(function (q) { return !h || Number(q) <= h + 60 })
    return out.length ? out : ['360']
  }
  function autoLevel (mbps) {
    if (info.where === 'here') return 'orig'
    var room = mbps * 0.75, br = (info.bitrate || 0) / 1e6
    if (!mbps) return info.where === 'away' ? '720' : 'orig'
    if (br ? br <= room : info.where === 'home') return 'orig'
    var ls = levelsFor()
    for (var i = 0; i < ls.length; i++) if (NEED[ls[i]] <= room) return ls[i]
    return ls[ls.length - 1]
  }
  function attach () {
    detach()
    var seq = ++attachSeq
    if (p.tagName !== 'VIDEO' || !info.hls) { mode = 'direct'; if (p.getAttribute('src') !== info.src) { p.src = info.src; p.load() } return }
    var pf = pref()
    if (pf !== 'auto') return playAt(pf)
    if (info.where === 'here') return playAt('orig')
    conv(true, 'Checking your connection…')
    measure(function (mbps) { if (seq === attachSeq) playAt(autoLevel(mbps)) })
  }
  function playAt (q, at) {
    level = q
    qLabel()
    if (q === 'orig' && !convertsOnly()) {
      conv(false)
      mode = 'direct'
      if (p.getAttribute('src') !== info.src) { if (at != null) info.start = at; p.src = info.src; p.load() }
      return
    }
    convert(q, at)
  }
  function convert (q, at) {
    detach()
    mode = 'hls'
    if (q == null) q = level || 'orig'
    var cp = $('cant-play'); if (cp) cp.hidden = true
    conv(true, q === 'orig' ? 'Converting for this device…' : 'Starting ' + q + 'p…')
    if (at == null) at = p.currentTime > 1 ? p.currentTime : (info.start || 0)
    var url = info.hls + (q !== 'orig' ? '?q=' + q : '')
    if (window.Hls && Hls.isSupported()) {
      var retried = 0
      hls = new Hls({ startPosition: at > 5 ? at : -1, enableWorker: false, maxBufferLength: 30, maxMaxBufferLength: 90, fragLoadingTimeOut: 90000, fragLoadingMaxRetry: 4, manifestLoadingTimeOut: 180000 })
      hls.on(Hls.Events.ERROR, function (ev, d) {
        if (!d.fatal) return
        // a dropped connection (phone switching networks, Wi-Fi blip): try again a few times
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR && retried < 3) { retried++; setTimeout(function () { if (hls) hls.startLoad() }, 1000 * retried); return }
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR && retried < 3) { retried++; hls.recoverMediaError(); return }
        var why = d.response && d.response.text ? 'Converting didn’t work: ' + String(d.response.text).slice(0, 160) + '.' : 'Converting it didn’t work either.'
        showCantPlay(why)
      })
      hls.on(Hls.Events.FRAG_LOADED, function () { retried = 0 })
      hls.loadSource(url)
      hls.attachMedia(p)
      hls.on(Hls.Events.MANIFEST_PARSED, function () { var pr = p.play(); if (pr && pr.catch) pr.catch(function () {}) })
    } else if (p.canPlayType('application/vnd.apple.mpegurl')) {
      // iPhone Safari plays HLS itself
      if (at > 5) info.start = at
      p.src = url; p.load()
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
    askNext()
  }
  // The last file of a download: the series' next episode may be in another season or online
  function askNext () {
    if (info.next || !info.series) return
    var me = info
    fetch('/api/next/' + encodeURIComponent(me.id) + '/' + me.idx, { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null }).then(function (n) {
      if (!n || info !== me) return
      info.next = n
      var nx = $('next-link'); if (nx) { nx.href = n.url; nx.hidden = false }
    }).catch(function () {})
  }
  askNext()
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
      if (mode === 'direct' && info.hls) convert(level === 'orig' || !level ? 'orig' : level)
      else if (mode !== 'hls') showCantPlay()
    }
    // A dropped connection (not a file the browser can't play): pick up where it stopped
    var netRetries = 0
    var netReset
    p.addEventListener('playing', function () { clearTimeout(netReset); netReset = setTimeout(function () { netRetries = 0 }, 30000) })
    p.addEventListener('error', function () {
      if (mode !== 'direct') return
      if (p.error && p.error.code === 2 && netRetries < 3 && lastTime > 0) {
        netRetries++
        var t = lastTime
        setTimeout(function () { info.start = t; p.removeAttribute('src'); p.load(); p.src = info.src; p.load(); var pr = p.play(); if (pr && pr.catch) pr.catch(function () {}) }, 1000 * netRetries)
        return
      }
      failed()
    })
    // Some browsers "play" an unsupported video as sound only: no picture after it starts
    p.addEventListener('playing', function () {
      conv(false)
      setTimeout(function () { if (mode === 'direct' && !p.videoWidth && p.readyState >= 2) failed() }, 1500)
    })
  }
  // ---- Quality menu, and stepping down when the video keeps stopping to load
  var qBtn = null, qPanel = null, qTimer = null, toastTimer = null
  function qName (q) { return q === 'orig' ? 'Original' : q + 'p' }
  function qLabel () {
    if (!qBtn) return
    qBtn.textContent = pref() === 'auto' ? (level ? (level === 'orig' ? 'Auto' : 'Auto ' + qName(level)) : 'Auto') : qName(pref())
  }
  function toast (msg) {
    var t = $('q-toast')
    if (!t) { t = document.createElement('div'); t.id = 'q-toast'; t.className = 'q-toast'; t.setAttribute('role', 'status'); p.parentNode.appendChild(t) }
    t.textContent = msg; t.hidden = false
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true }, 4000)
  }
  function switchTo (q) {
    var t = p.currentTime, playing = !p.paused
    if (q === level) return
    detach()
    if (q === 'orig' && !convertsOnly()) { p.removeAttribute('src'); p.load() }
    stalls = []
    playAt(q, t)
    if (playing) { var pr = p.play(); if (pr && pr.catch) pr.catch(function () {}) }
  }
  function fmtRate (mbps) { return mbps >= 10 ? Math.round(mbps) + ' Mbit/s' : mbps.toFixed(1) + ' Mbit/s' }
  function fillPanel () {
    var pf = pref(), opts = ['auto'].concat(['orig'], levelsFor())
    qPanel.querySelector('.q-opts').innerHTML = opts.map(function (q) {
      var label = q === 'auto' ? 'Auto' : qName(q)
      var hint = q === 'auto' ? (level && pf === 'auto' ? 'now ' + qName(level) : 'picks for your connection') : q === 'orig' ? (convertsOnly() ? 'converted at full quality' : 'the file as it is') : '~' + NEED[q] + ' Mbit/s'
      return '<button type="button" role="menuitemradio" aria-checked="' + (pf === q) + '" data-q="' + q + '"><b>' + label + '</b><span class="muted small">' + hint + '</span></button>'
    }).join('')
    info2()
  }
  function info2 () {
    if (!qPanel || qPanel.hidden) return
    var b = 0
    for (var i = 0; i < p.buffered.length; i++) if (p.buffered.start(i) <= p.currentTime + 0.5 && p.buffered.end(i) > p.currentTime) b = p.buffered.end(i) - p.currentTime
    var est = hls && hls.bandwidthEstimate > 0 && mode === 'hls' ? hls.bandwidthEstimate / 1e6 : 0
    var lines = [
      ['Playing', mode === 'hls' ? (level === 'orig' ? 'Converted on the computer' : qName(level) + ', made smaller on the computer') : 'The file as it is'],
      ['Picture', p.videoWidth ? p.videoWidth + '×' + p.videoHeight : '…'],
      ['File', info.bitrate ? fmtRate(info.bitrate / 1e6) + (info.height ? ' · ' + info.height + 'p' : '') : 'unknown'],
      ['Connection', est ? fmtRate(est) : speedMbps ? fmtRate(speedMbps) : info.where === 'here' ? 'this computer' : 'not measured'],
      ['Loaded ahead', Math.round(b) + ' s']
    ]
    qPanel.querySelector('.q-info').innerHTML = lines.map(function (l) { return '<dt>' + l[0] + '</dt><dd>' + l[1] + '</dd>' }).join('')
  }
  if (p.tagName === 'VIDEO' && info.hls) {
    var tools = document.querySelector('.player-tools')
    qBtn = document.createElement('button'); qBtn.type = 'button'; qBtn.className = 'tool quality'; qBtn.id = 'quality'
    qBtn.title = 'Quality'; qBtn.setAttribute('aria-haspopup', 'menu'); qBtn.setAttribute('aria-expanded', 'false')
    if (tools) tools.insertBefore(qBtn, $('speed'))
    qPanel = document.createElement('div'); qPanel.className = 'q-panel'; qPanel.hidden = true
    qPanel.innerHTML = '<div class="q-head"><b>Quality</b></div><div class="q-opts" role="menu"></div><dl class="q-info"></dl>'
    document.body.appendChild(qPanel)
    qBtn.onclick = function () {
      qPanel.hidden = !qPanel.hidden; qBtn.setAttribute('aria-expanded', String(!qPanel.hidden))
      clearInterval(qTimer)
      if (!qPanel.hidden) { fillPanel(); qTimer = setInterval(info2, 1000) }
    }
    document.addEventListener('click', function (e) { if (!qPanel.hidden && !qPanel.contains(e.target) && e.target !== qBtn) { qPanel.hidden = true; clearInterval(qTimer) } })
    qPanel.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-q]'); if (!b) return
      var q = b.dataset.q
      store('quality', q === 'auto' ? '' : q)
      if (q === 'auto') { try { sessionStorage.removeItem('speed') } catch (e2) {} measure(function (m) { switchTo(autoLevel(m)); fillPanel() }) } else switchTo(q)
      qLabel(); fillPanel()
    })
    qLabel()
  }
  var stalls = [], stallAt = 0, seekAt = 0, longStall
  p.addEventListener('seeking', function () { seekAt = Date.now() })
  p.addEventListener('waiting', function () {
    if (p.seeking || Date.now() - seekAt < 4000 || !ready || p.currentTime < 2 || castDev) return
    stallAt = Date.now()
    clearTimeout(longStall); longStall = setTimeout(stepDown, 8000)
  })
  p.addEventListener('playing', function () {
    clearTimeout(longStall)
    if (!stallAt) return
    var d = Date.now() - stallAt; stallAt = 0
    if (d < 1500) return
    var now = Date.now()
    stalls = stalls.filter(function (t) { return now - t < 90000 }).concat(now)
    if (stalls.length >= 2) stepDown()
  })
  function stepDown () {
    if (pref() !== 'auto' || castDev || p.tagName !== 'VIDEO' || !info.hls) return
    stalls = []
    var est = hls && hls.bandwidthEstimate > 0 ? hls.bandwidthEstimate / 1e6 : 0
    var ls = levelsFor(), at = level === 'orig' ? -1 : ls.indexOf(level), next = null
    for (var i = at + 1; i < ls.length; i++) { if (!est || NEED[ls[i]] <= est * 0.75 || i === ls.length - 1) { next = ls[i]; break } }
    if (!next || next === level) return
    toast('Slow connection: switched to ' + next + 'p')
    try { sessionStorage.removeItem('speed') } catch (e) {}
    switchTo(next)
  }

  // Start: pick the quality and how to play (as is, or converted)
  if (p.tagName === 'VIDEO') attach()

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

  // ---- Watch together: one shared room; play, pause, seeking and the next episode happen for everyone
  ;(function () {
    var btn = $('party-btn'), panel = $('party-panel')
    if (!btn || !panel || !info.party) return
    var ss = function (k, v) { try { if (v === undefined) return sessionStorage.getItem(k); if (v === null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v) } catch (e) {} }
    var me = ss('partyMe') || Math.random().toString(36).slice(2, 10); ss('partyMe', me)
    var fromUrl = (/[?&]party=([a-f0-9]{8})\b/.exec(location.search) || [])[1]
    var code = fromUrl || ss('party'), es = null, applying = 0, people = 1
    var setPeople = function (n) {
      people = n
      $('party-people').textContent = n > 1 ? n + ' watching together' : 'Just you so far'
      btn.classList.toggle('on', !!code)
      var sp = btn.querySelector('span'); if (sp) sp.textContent = code ? (n > 1 ? n + ' together' : 'Together') : 'Together'
    }
    var post = function (url, body) { return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF': token }, body: JSON.stringify(body) }) }
    var share = function () { post('/api/party/' + code, { me: me, id: info.id, idx: info.idx, pos: p.currentTime || 0, playing: !p.paused }).catch(function () {}) }
    // Someone else did something: do the same here (and don't send it back)
    function apply (st) {
      if (st.id !== info.id || String(st.idx) !== String(info.idx)) {
        applying = Date.now()
        go({ id: st.id, idx: st.idx, url: '/item/' + encodeURIComponent(st.id) + '/view/' + st.idx + '?party=' + code })
        pending = st
        return
      }
      var target = st.pos + (st.playing ? st.age / 1000 : 0)
      applying = Date.now()
      if (Math.abs((p.currentTime || 0) - target) > 1.5) p.currentTime = target
      if (st.playing && p.paused) { var pr = p.play(); if (pr && pr.catch) pr.catch(function () {}) } else if (!st.playing && !p.paused) p.pause()
    }
    var pending = null
    p.addEventListener('loadedmetadata', function () { if (pending) { var st = pending; pending = null; st.age = 0; apply(st) } })
    function join (first) {
      if (es) es.close()
      ss('party', code)
      es = new EventSource('/api/party/' + code + '/events?me=' + me)
      es.onmessage = function (e) {
        var m = {}; try { m = JSON.parse(e.data) } catch (err) { return }
        if (m.people) setPeople(m.people)
        if (m.type !== 'state') return
        if (first) {
          first = false
          // opened from the link: follow the room; came back here on your own: the room follows you
          if (!fromUrl && (m.id !== info.id || String(m.idx) !== String(info.idx))) { share(); return }
        }
        apply(m)
      }
      es.onerror = function () { if (es.readyState === 2) { ss('party', null); code = null; setPeople(1) } }
      $('party-link').value = location.origin + '/item/' + encodeURIComponent(info.id) + '/view/' + info.idx + '?party=' + code
      setPeople(people)
    }
    ;['play', 'pause', 'seeked'].forEach(function (ev) {
      p.addEventListener(ev, function () { if (code && !pending && Date.now() - applying > 800) share() })
    })
    btn.addEventListener('click', function () {
      panel.hidden = !panel.hidden
      if (panel.hidden || code) return
      post('/api/party', { id: info.id, idx: info.idx, pos: p.currentTime || 0, playing: !p.paused }).then(function (r) { return r.json() }).then(function (j) {
        code = j.code; join(false)
        $('party-link').value = j.link
      }).catch(function () { $('party-people').textContent = 'Couldn’t start it just now' })
    })
    $('party-close').onclick = function () { panel.hidden = true }
    $('party-copy').onclick = function () {
      var i = $('party-link'); i.select()
      ;(navigator.clipboard ? navigator.clipboard.writeText(i.value) : Promise.reject()).catch(function () { document.execCommand('copy') })
      this.textContent = 'Copied'
    }
    if (code) join(true)
  })()
})()
