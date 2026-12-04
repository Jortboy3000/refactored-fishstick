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

// Save to / remove from My List (poster buttons and the button on a title's page)
document.addEventListener('click', function (e) {
  var btn = e.target.closest('[data-wl]')
  if (!btn) return
  e.preventDefault()
  var token = (document.querySelector('meta[name=csrf]') || {}).content
  var id = btn.getAttribute('data-wl')
  var snap = {}
  try { snap = JSON.parse(btn.getAttribute('data-snap') || '{}') } catch (err) {}
  var want = btn.getAttribute('aria-pressed') !== 'true'
  btn.disabled = true
  fetch('/api/watchlist', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF': token }, body: JSON.stringify({ id: id, saved: want, snap: snap }) })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json() })
    .then(function (res) {
      // update every button for this title on the page
      document.querySelectorAll('[data-wl]').forEach(function (b) {
        if (b.getAttribute('data-wl') !== id) return
        b.setAttribute('aria-pressed', String(res.saved))
        b.classList.toggle('on', res.saved)
        var title = (b.getAttribute('aria-label') || '').split(': ').slice(1).join(': ')
        if (b.classList.contains('wl-big')) {
          b.innerHTML = (res.saved ? WL_ICON_ON + ' On My List' : WL_ICON + ' My List')
        } else {
          b.innerHTML = res.saved ? WL_ICON_ON : WL_ICON
          b.setAttribute('aria-label', (res.saved ? 'Remove from My List: ' : 'Save to My List: ') + title)
          b.title = res.saved ? 'On My List' : 'Save to My List'
        }
      })
      toast(res.saved ? 'Saved to My List' : 'Removed from My List')
    })
    .catch(function () { toast('Couldn’t update My List') })
    .finally(function () { btn.disabled = false })
})
var WL_PATH = '<path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z" stroke="currentColor" stroke-width="2" stroke-linejoin="round" '
var WL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true">' + WL_PATH + 'fill="none"/></svg>'
var WL_ICON_ON = '<svg viewBox="0 0 24 24" aria-hidden="true">' + WL_PATH + 'fill="currentColor"/></svg>'
function toast (text) {
  var t = document.getElementById('toast')
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t) }
  t.textContent = text
  t.classList.add('show')
  clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove('show') }, 1800)
}

// Phones: the menu scrolls sideways, so bring the current section into view
{
  const on = document.querySelector('.links a.on')
  const bar = on?.parentElement
  if (bar && bar.scrollWidth > bar.clientWidth) bar.scrollLeft = Math.max(0, on.offsetLeft - bar.offsetLeft - 24)
}

// Item page: long summaries show 3 lines; tap to read the rest
for (const d of document.querySelectorAll('.detail-more .desc')) {
  if (d.scrollHeight <= d.clientHeight + 2) continue
  const more = document.createElement('button')
  more.type = 'button'; more.className = 'more-link'; more.textContent = 'More'
  d.after(more)
  const toggle = () => { const open = d.classList.toggle('open'); more.textContent = open ? 'Less' : 'More' }
  more.addEventListener('click', toggle)
  d.addEventListener('click', () => { if (!d.classList.contains('open')) toggle() })
}

// Pages with live numbers (Status): refresh just those parts every few seconds.
// A part you're typing in, or have just changed, is left alone so nothing you enter is lost.
{
  const live = () => document.querySelectorAll('[data-live]')
  if (live().length) {
    const touched = new Set()
    document.addEventListener('input', e => { const r = e.target.closest('[data-live]'); if (r) touched.add(r.dataset.live) })
    document.addEventListener('change', e => { const r = e.target.closest('[data-live]'); if (r) touched.add(r.dataset.live) })
    let busy = false
    setInterval(async () => {
      if (document.hidden || busy) return
      busy = true
      try {
        const res = await fetch(location.pathname + location.search, { headers: { accept: 'text/html' }, credentials: 'same-origin' })
        if (!res.ok || res.redirected) return
        const doc = new DOMParser().parseFromString(await res.text(), 'text/html')
        for (const el of live()) {
          const k = el.dataset.live
          const fresh = doc.querySelector(`[data-live="${CSS.escape(k)}"]`)
          if (!fresh || touched.has(k) || el.contains(document.activeElement) || el.innerHTML === fresh.innerHTML) continue
          // keep sections you opened open
          const label = s => s.textContent.replace(/\d+/g, '').trim()
          const open = new Set([...el.querySelectorAll('details[open] > summary')].map(label))
          el.innerHTML = fresh.innerHTML
          for (const s of el.querySelectorAll('details > summary')) if (open.has(label(s))) s.parentElement.open = true
        }
      } catch {} finally { busy = false }
    }, 4000)
  }
}
