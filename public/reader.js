// EPUB reader built on epub.js. Saves your page to the server.
(function () {
  var el = document.getElementById('reader'); if (!el) return
  var loc = document.getElementById('loc')
  fetch(el.dataset.src).then(function (r) { return r.arrayBuffer() }).then(function (buf) {
    var book = ePub(buf)
    var rendition = book.renderTo('reader', { width: '100%', height: '100%', spread: 'auto' })
    rendition.themes.default({ body: { 'font-family': 'Georgia, serif', 'line-height': '1.6', padding: '0 12px' } })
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
    document.getElementById('prev').onclick = function () { rendition.prev() }
    document.getElementById('next').onclick = function () { rendition.next() }
    var key = function (e) { if (e.key === 'ArrowLeft') rendition.prev(); if (e.key === 'ArrowRight') rendition.next() }
    document.addEventListener('keydown', key); rendition.on('keydown', key)
  }).catch(function (e) { loc.textContent = 'Could not open this book: ' + e.message })
})()
