// Replace cover images that fail to load (common for radio logos) with the coloured placeholder
document.addEventListener('error', function (e) {
  var img = e.target
  if (img.tagName !== 'IMG' || img.dataset.failed) return
  img.dataset.failed = '1'
  var box = img.closest('.art, .detail-art, .album-art')
  if (box) {
    var card = img.closest('.card')
    var title = card ? (card.querySelector('.card-title') || {}).textContent : document.title.split(' · ')[0]
    var ph = document.createElement('div')
    ph.className = 'ph'
    ph.style.setProperty('--h', String(Array.from(title || '').reduce(function (h, c) { return (h * 31 + c.charCodeAt(0)) >>> 0 }, 7) % 360))
    var span = document.createElement('span'); span.textContent = title || ''
    ph.appendChild(span)
    img.replaceWith(ph)
  } else {
    img.style.display = 'none'
  }
}, true)

// Filter bars apply as soon as something changes; the Apply button is only needed without JS
document.querySelectorAll('form.filters').forEach(function (form) {
  var btn = form.querySelector('.apply')
  if (btn) btn.hidden = true
  form.addEventListener('change', function () {
    // leave out empty/default fields so URLs stay short
    Array.prototype.forEach.call(form.elements, function (el) { if ((el.tagName === 'SELECT' && (el.value === '' || el.value === '0'))) el.disabled = true })
    form.submit()
  })
})

// Live subtitle progress on item pages
document.querySelectorAll('[data-subs-poll]').forEach(function (el) {
  var id = el.getAttribute('data-subs-poll')
  if (!id) return
  var timer = setInterval(function () {
    fetch('/api/subs/' + encodeURIComponent(id), { credentials: 'same-origin' }).then(function (r) { return r.json() }).then(function (j) {
      if (!j) return
      el.textContent = j.text
      el.className = 'subs-status ' + j.state
      if (j.state !== 'queued' && j.state !== 'running') { clearInterval(timer); setTimeout(function () { location.reload() }, 1200) }
    }).catch(function () {})
  }, 3000)
})
