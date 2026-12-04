// Album/audiobook player: plays tracks in order (or shuffled), resumes where you left off,
// and shows the track on the lock screen with next/previous controls.
(function () {
  var player = document.getElementById('playlist-player'); if (!player) return
  var links = Array.prototype.slice.call(document.querySelectorAll('.playlist a'))
  var now = document.getElementById('now'), trackno = document.getElementById('trackno')
  var order = links.map(function (_, i) { return i })
  var current = Number(player.dataset.start) || 0, lastSent = 0, resumeAt = Number(player.dataset.pos) || 0
  var shuffleBtn = document.getElementById('pl-shuffle')

  function title (i) { return links[i].querySelector('.ep-title').textContent }
  function play (i, at) {
    if (i < 0 || i >= links.length) return
    current = i
    links.forEach(function (a, n) { a.parentNode.classList.toggle('playing', n === i) })
    player.src = links[i].dataset.src
    now.textContent = title(i)
    trackno.textContent = '· ' + (i + 1) + ' of ' + links.length
    document.title = title(i) + ' · ' + (player.dataset.album || 'Stream')
    if (at) player.addEventListener('loadedmetadata', function once () { player.removeEventListener('loadedmetadata', once); if (at < player.duration - 5) player.currentTime = at })
    player.play().catch(function () {})
    var li = links[i].parentNode
    if (li.scrollIntoView) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: title(i), album: player.dataset.album || '',
          artwork: player.dataset.art ? [{ src: new URL(player.dataset.art, location.href).href, sizes: '512x512' }] : []
        })
      } catch (e) {}
    }
  }
  function step (d) {
    var pos = order.indexOf(current) + d
    if (pos >= 0 && pos < order.length) play(order[pos])
  }
  function prev () { if (player.currentTime > 3) player.currentTime = 0; else step(-1) }

  function send (force) {
    if (!player.duration || !isFinite(player.duration)) return
    if (!force && Math.abs(player.currentTime - lastSent) < 10) return
    lastSent = player.currentTime
    saveProgress({ id: player.dataset.id, idx: Number(links[current].dataset.idx), pos: player.currentTime, dur: player.duration }, force)
  }
  links.forEach(function (a, i) { a.addEventListener('click', function (e) { e.preventDefault(); play(i) }) })
  player.addEventListener('ended', function () { send(true); step(1) })
  player.addEventListener('timeupdate', function () { send(false) })
  player.addEventListener('pause', function () { send(true) })
  window.addEventListener('pagehide', function () { send(true) })
  document.getElementById('pl-prev').addEventListener('click', prev)
  document.getElementById('pl-next').addEventListener('click', function () { step(1) })
  shuffleBtn.addEventListener('click', function () {
    var on = shuffleBtn.getAttribute('aria-pressed') !== 'true'
    shuffleBtn.setAttribute('aria-pressed', on)
    order = links.map(function (_, i) { return i }).filter(function (i) { return i !== current })
    if (on) for (var k = order.length - 1; k > 0; k--) { var j = Math.floor(Math.random() * (k + 1)); var t = order[k]; order[k] = order[j]; order[j] = t }
    else order = links.map(function (_, i) { return i })
    if (on) order.unshift(current)
  })

  // Speed (handy for audiobooks), remembered
  var speeds = [1, 1.25, 1.5, 2, 0.75], speedBtn = document.getElementById('speed')
  function setSpeed (v) { player.playbackRate = player.defaultPlaybackRate = v; speedBtn.textContent = v + '×'; try { localStorage.setItem('speed', v) } catch (e) {} }
  try { var sv = Number(localStorage.getItem('speed')); if (speeds.indexOf(sv) > 0) setSpeed(sv) } catch (e) {}
  speedBtn.addEventListener('click', function () { setSpeed(speeds[(speeds.indexOf(player.playbackRate) + 1) % speeds.length] || 1) })
  player.addEventListener('loadedmetadata', function () { player.playbackRate = player.defaultPlaybackRate })

  if ('mediaSession' in navigator) {
    var on = function (a, f) { try { navigator.mediaSession.setActionHandler(a, f) } catch (e) {} }
    on('play', function () { player.play() }); on('pause', function () { player.pause() })
    on('previoustrack', prev); on('nexttrack', function () { step(1) })
    on('seekbackward', function (d) { player.currentTime = Math.max(0, player.currentTime - (d.seekOffset || 10)) })
    on('seekforward', function (d) { player.currentTime += d.seekOffset || 10 })
    on('seekto', function (d) { if (d.seekTime != null) player.currentTime = d.seekTime })
  }

  play(current, resumeAt)
})()
