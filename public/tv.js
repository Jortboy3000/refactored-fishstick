// TV mode: a big-screen Stream you drive with a TV remote or the arrow keys. On by itself on smart
// TVs and TV sticks; anywhere else, open any page with ?tv=1 (and ?tv=0 to switch it off).
(function () {
  var store = function (v) { try { if (v === undefined) return localStorage.getItem('tv'); localStorage.setItem('tv', v) } catch (e) {} }
  var q = /[?&]tv=([01])\b/.exec(location.search)
  if (q) store(q[1] === '1' ? 'on' : 'off')
  var isTv = /SmartTV|SMART-TV|Tizen|Web0S|webOS|NetCast|HbbTV|BRAVIA|AFT[A-Z]|CrKey|GoogleTV|Android TV|Roku|PhilipsTV|VIDAA/i.test(navigator.userAgent)
  var on = store() === 'on' || (store() !== 'off' && isTv)
  if (!on) return
  var root = document.documentElement
  root.classList.add('tv')

  var theater = function () { return document.body.classList.contains('theater') }
  var visible = function (el) {
    if (el.disabled || el.hidden || el.closest('[hidden]') || el.matches('.wl-btn, .drop-btn')) return false
    var r = el.getBoundingClientRect()
    return r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== 'hidden'
  }
  var focusables = function () {
    return [].slice.call(document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [tabindex]:not([tabindex="-1"])')).filter(visible)
  }
  // The nearest thing in the direction pressed: mostly straight ahead, a little to the side if needed
  function move (dir) {
    var cur = document.activeElement
    var all = focusables()
    if (!cur || cur === document.body || all.indexOf(cur) < 0) { start(); return true }
    var a = cur.getBoundingClientRect()
    var ax = a.left + a.width / 2, ay = a.top + a.height / 2
    var best = null, bestScore = Infinity
    all.forEach(function (el) {
      if (el === cur || cur.contains(el) || el.contains(cur)) return
      var b = el.getBoundingClientRect()
      var bx = b.left + b.width / 2, by = b.top + b.height / 2
      var main, side
      if (dir === 'left') { main = a.left - b.right; side = Math.abs(by - ay) }
      else if (dir === 'right') { main = b.left - a.right; side = Math.abs(by - ay) }
      else if (dir === 'up') { main = a.top - b.bottom; side = Math.abs(bx - ax) }
      else { main = b.top - a.bottom; side = Math.abs(bx - ax) }
      if (main < -4) return // behind us
      // the nearest row (or column) first, then the closest thing in it
      var score = Math.max(0, main) * 3 + side
      // the bar along the top stays put while the page scrolls: go there only when nothing's left above
      if (el.closest('.topbar') && !cur.closest('.topbar')) score += 5000
      if (score < bestScore) { bestScore = score; best = el }
    })
    if (!best) return false
    go(best)
    return true
  }
  function go (el) {
    el.focus({ preventScroll: true })
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' })
  }
  // Where focus starts on a page: the main button, else the first poster, else the first link in the page
  function start () {
    var el = document.querySelector('main .btn.primary, main .card, main a[href], main button')
    if (el && visible(el)) go(el)
  }

  var KEYS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', Left: 'left', Right: 'right', Up: 'up', Down: 'down' }
  document.addEventListener('keydown', function (e) {
    var t = e.target
    var typing = /INPUT|TEXTAREA|SELECT/.test(t.tagName) && t.type !== 'checkbox' && t.type !== 'radio'
    // Back on the remote (Tizen 10009, webOS 461), Escape or Backspace outside a text box
    if (e.key === 'GoBack' || e.key === 'BrowserBack' || e.keyCode === 10009 || e.keyCode === 461 || ((e.key === 'Escape' || e.key === 'Backspace') && !typing)) {
      if (document.fullscreenElement) return
      e.preventDefault(); history.back(); return
    }
    var dir = KEYS[e.key]
    // The player keeps its own keys (left/right seek, OK pauses) until you go up to its buttons
    if (theater()) {
      var v = document.getElementById('player')
      if (v && (t === document.body || t === v)) {
        if (e.key === 'Enter') { e.preventDefault(); v.paused ? v.play() : v.pause() }
        if (dir === 'up') { e.preventDefault(); var b = document.querySelector('.player-tools a:not([hidden]), .player-tools button, #back-link'); if (b) b.focus() }
        return
      }
      if (dir === 'down' && v) { e.preventDefault(); t.blur(); return }
    }
    if (!dir) return
    if (typing && (dir === 'left' || dir === 'right')) return
    if (move(dir)) e.preventDefault()
  }, true)
  window.addEventListener('load', function () { if (!theater()) setTimeout(start, 50) })
})()
