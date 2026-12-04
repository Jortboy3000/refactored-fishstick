// Video/audio player: resume, progress sync, next episode, auto-hiding controls bar.
(function () {
  var p = document.getElementById('player'); if (!p) return
  var id = p.dataset.id, idx = Number(p.dataset.idx), start = Number(p.dataset.start) || 0
  var lastSent = 0

  p.addEventListener('loadedmetadata', function () {
    if (start > 5 && start < p.duration - 10) p.currentTime = start
  })
  function send (force) {
    if (!p.duration || !isFinite(p.duration)) return
    if (!force && Math.abs(p.currentTime - lastSent) < 10) return
    lastSent = p.currentTime
    saveProgress({ id: id, idx: idx, pos: p.currentTime, dur: p.duration }, force)
  }
  p.addEventListener('timeupdate', function () { send(false) })
  p.addEventListener('pause', function () { send(true) })
  window.addEventListener('pagehide', function () { send(true) })

  // Up next: countdown when a file ends
  var box = document.getElementById('upnext')
  p.addEventListener('ended', function () {
    send(true)
    var next = p.dataset.next; if (!next || !box) return
    var left = 8
    box.hidden = false
    box.innerHTML = '<p class="muted small">Up next</p><p><b></b></p><div class="btns"><a class="btn primary small" href="' + next + '">Play now</a><button class="ghost small" id="cancel-next">Cancel</button></div><p class="muted small" id="count"></p>'
    box.querySelector('b').textContent = p.dataset.nextTitle || 'Next'
    var count = box.querySelector('#count')
    var timer = setInterval(function () {
      count.textContent = 'Starting in ' + left + 's'
      if (left-- <= 0) { clearInterval(timer); location.href = next }
    }, 1000)
    box.querySelector('#cancel-next').onclick = function () { clearInterval(timer); box.hidden = true }
  })

  // Keyboard: space play/pause, arrows seek, f fullscreen, n next
  document.addEventListener('keydown', function (e) {
    if (e.target.tagName === 'INPUT') return
    if (e.key === ' ' && e.target !== p) { e.preventDefault(); p.paused ? p.play() : p.pause() }
    else if (e.key === 'ArrowRight' && e.target !== p) p.currentTime += 10
    else if (e.key === 'ArrowLeft' && e.target !== p) p.currentTime -= 10
    else if (e.key === 'f' && p.requestFullscreen) { document.fullscreenElement ? document.exitFullscreen() : p.requestFullscreen() }
    else if (e.key === 'n' && p.dataset.next) location.href = p.dataset.next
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
  if ('mediaSession' in navigator) {
    var ms = navigator.mediaSession
    try {
      var art = p.dataset.art ? [{ src: new URL(p.dataset.art, location.href).href, sizes: '512x512' }] : []
      ms.metadata = new MediaMetadata({ title: p.dataset.title || document.title, album: p.dataset.show || '', artwork: art })
    } catch (e) {}
    var on = function (a, f) { try { ms.setActionHandler(a, f) } catch (e) {} }
    on('play', function () { p.play() }); on('pause', function () { p.pause() })
    on('seekbackward', function (d) { p.currentTime = Math.max(0, p.currentTime - (d.seekOffset || 10)) })
    on('seekforward', function (d) { p.currentTime = Math.min(p.duration || 1e9, p.currentTime + (d.seekOffset || 10)) })
    on('seekto', function (d) { if (d.seekTime != null) p.currentTime = d.seekTime })
    if (p.dataset.prev) on('previoustrack', function () { location.href = p.dataset.prev })
    if (p.dataset.next) on('nexttrack', function () { location.href = p.dataset.next })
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
    var failed = function () {
      if (!box2 || !box2.hidden) return
      var url = new URL(p.getAttribute('src'), location.href)
      var android = /Android/i.test(navigator.userAgent), ios = /iPhone|iPad|iPod/i.test(navigator.userAgent)
      var app = document.getElementById('open-app'), vlc = document.getElementById('open-vlc')
      if (android) {
        app.href = 'intent://' + url.host + url.pathname + url.search + '#Intent;scheme=' + url.protocol.replace(':', '') + ';type=video/*;end'
        vlc.href = 'vlc://' + url.href
      } else if (ios) {
        app.hidden = true
        vlc.href = 'vlc-x-callback://x-callback-url/stream?url=' + encodeURIComponent(url.href)
      } else {
        app.textContent = 'Download the file'; app.setAttribute('download', '')
        vlc.hidden = true
        var tip = document.createElement('p'); tip.className = 'muted small'
        tip.textContent = 'On a computer: in VLC choose Media → Open Network Stream and paste ' + url.href
        box2.appendChild(tip)
      }
      box2.hidden = false
    }
    p.addEventListener('error', failed)
    // Some browsers "play" an unsupported video as sound only: no picture after it starts
    p.addEventListener('playing', function () {
      setTimeout(function () { if (!p.videoWidth && p.readyState >= 2) failed() }, 1500)
    })
  }
})()
