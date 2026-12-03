// Album/audiobook player: plays tracks in order, remembers the track you're on.
(function () {
  var player = document.getElementById('playlist-player'); if (!player) return
  var links = Array.prototype.slice.call(document.querySelectorAll('.playlist a'))
  var now = document.getElementById('now')
  var current = 0, lastSent = 0
  function play (i) {
    if (i < 0 || i >= links.length) return
    current = i
    links.forEach(function (a, n) { a.parentNode.classList.toggle('playing', n === i) })
    player.src = links[i].dataset.src
    now.textContent = links[i].querySelector('.ep-title').textContent
    player.play().catch(function () {})
  }
  function send (force) {
    if (!player.duration || !isFinite(player.duration)) return
    if (!force && Math.abs(player.currentTime - lastSent) < 10) return
    lastSent = player.currentTime
    saveProgress({ id: player.dataset.id, idx: Number(links[current].dataset.idx), pos: player.currentTime, dur: player.duration }, force)
  }
  links.forEach(function (a, i) { a.addEventListener('click', function (e) { e.preventDefault(); play(i) }) })
  player.addEventListener('ended', function () { send(true); play(current + 1) })
  player.addEventListener('timeupdate', function () { send(false) })
  player.addEventListener('pause', function () { send(true) })
  play(0)
})()
