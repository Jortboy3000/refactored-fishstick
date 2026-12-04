// EPUB reader built on epub.js. Saves your page to the server.
// Phones: tap the left/right edge or swipe to turn pages. Text size and page colour are remembered.
(function () {
  var el = document.getElementById('reader'); if (!el) return
  var loc = document.getElementById('loc')
  var THEMES = {
    Sepia: { bg: '#f7f3ea', fg: '#1b1b1b' },
    Light: { bg: '#ffffff', fg: '#111111' },
    Dark: { bg: '#15151a', fg: '#d9d9de' }
  }
  var names = Object.keys(THEMES)
  var get = function (k, d) { try { return localStorage.getItem(k) || d } catch (e) { return d } }
  var put = function (k, v) { try { localStorage.setItem(k, v) } catch (e) {} }
  var theme = THEMES[get('readerTheme')] ? get('readerTheme') : 'Sepia'
  var size = Math.min(160, Math.max(70, Number(get('readerSize', 100)) || 100))

  fetch(el.dataset.src).then(function (r) { return r.arrayBuffer() }).then(function (buf) {
    var book = ePub(buf)
    var narrow = window.innerWidth < 760
    var rendition = book.renderTo('reader', { width: '100%', height: '100%', spread: narrow ? 'none' : 'auto' })
    names.forEach(function (n) {
      rendition.themes.register(n, { body: { background: THEMES[n].bg + ' !important', color: THEMES[n].fg + ' !important', 'font-family': 'Georgia, serif', 'line-height': '1.6', padding: '0 12px' }, 'a, a:link': { color: 'inherit !important' } })
    })
    function applyTheme () {
      rendition.themes.select(theme)
      el.style.background = THEMES[theme].bg
      document.getElementById('theme').textContent = theme
    }
    function applySize () { rendition.themes.fontSize(size + '%') }
    applyTheme(); applySize()
    rendition.display(el.dataset.start || undefined)

    var located = false
    book.ready.then(function () { return book.locations.generate(1200) }).then(function () { located = true })
    rendition.on('relocated', function (l) {
      var pct = located ? book.locations.percentageFromCfi(l.start.cfi) : null
      loc.textContent = pct != null ? Math.round(pct * 100) + '%' : ''
      var data = { id: el.dataset.id, idx: Number(el.dataset.idx), cfi: l.start.cfi }
      if (pct != null) data.pct = pct
      saveProgress(data)
    })

    var prev = function () { rendition.prev() }, next = function () { rendition.next() }
    document.getElementById('prev').onclick = prev
    document.getElementById('next').onclick = next
    document.getElementById('font-up').onclick = function () { size = Math.min(160, size + 10); put('readerSize', size); applySize() }
    document.getElementById('font-down').onclick = function () { size = Math.max(70, size - 10); put('readerSize', size); applySize() }
    document.getElementById('theme').onclick = function () { theme = names[(names.indexOf(theme) + 1) % names.length]; put('readerTheme', theme); applyTheme() }
    var key = function (e) { if (e.key === 'ArrowLeft') prev(); if (e.key === 'ArrowRight') next() }
    document.addEventListener('keydown', key); rendition.on('keydown', key)

    // Touch: swipe left/right, or tap the outer fifth of the page
    var sx = 0, sy = 0, st = 0
    rendition.on('touchstart', function (e) { var t = e.changedTouches[0]; sx = t.screenX; sy = t.screenY; st = Date.now() })
    rendition.on('touchend', function (e) {
      var t = e.changedTouches[0], dx = t.screenX - sx, dy = t.screenY - sy
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) { dx < 0 ? next() : prev(); return }
      if (Date.now() - st < 300 && Math.abs(dx) < 10 && Math.abs(dy) < 10) {
        var sel = e.view && e.view.getSelection && String(e.view.getSelection())
        if (sel) return
        var x = t.screenX, w = window.innerWidth
        if (x < w * 0.2) prev(); else if (x > w * 0.8) next()
      }
    })
  }).catch(function (e) { loc.textContent = 'Could not open this book: ' + e.message })
})()
