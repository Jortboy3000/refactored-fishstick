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
})()
