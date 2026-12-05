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

// Search box suggestions: library matches and people as you type; arrow keys + Enter to pick
;(function () {
  var form = document.querySelector('form.find'); if (!form) return
  var input = form.querySelector('input[name=q]'), box = document.getElementById('suggest')
  if (!input || !box) return
  var timer, seq = 0, active = -1
  function links () { return Array.prototype.slice.call(box.querySelectorAll('a')) }
  function close () { box.hidden = true; active = -1; input.setAttribute('aria-expanded', 'false') }
  function mark (n) {
    var l = links(); if (!l.length) return
    active = (n + l.length) % l.length
    l.forEach(function (a, i) { a.classList.toggle('on', i === active); a.setAttribute('aria-selected', i === active) })
  }
  function el (tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e }
  function render (q, j) {
    box.textContent = ''
    if (j.fixed) box.appendChild(el('p', 'suggest-note', 'Showing results for “' + j.fixed + '”'))
    j.items.forEach(function (it) {
      var a = el('a', 'suggest-item'); a.href = it.href; a.setAttribute('role', 'option')
      var art = el('span', 'suggest-art')
      if (it.art) { var img = el('img'); img.src = it.art; img.alt = ''; img.loading = 'lazy'; art.appendChild(img) }
      a.appendChild(art)
      var t = el('span', 'suggest-text'); t.appendChild(el('b', '', it.title)); if (it.sub) t.appendChild(el('span', 'muted small', it.sub))
      a.appendChild(t); box.appendChild(a)
    })
    j.people.forEach(function (p) {
      var a = el('a', 'suggest-item person-row'); a.href = p.href; a.setAttribute('role', 'option')
      a.appendChild(el('span', 'suggest-art avatar', p.name.split(/\s+/).map(function (w) { return w[0] }).slice(0, 2).join('')))
      var t = el('span', 'suggest-text'); t.appendChild(el('b', '', p.name)); t.appendChild(el('span', 'muted small', p.count + ' in your library'))
      a.appendChild(t); box.appendChild(a)
    })
    var all = el('a', 'suggest-item suggest-all'); all.href = '/search?q=' + encodeURIComponent(q); all.setAttribute('role', 'option')
    all.textContent = (j.items.length ? 'All results for “' : 'Search everywhere for “') + q + '”'
    box.appendChild(all)
    box.style.setProperty('--suggest-top', Math.round(form.getBoundingClientRect().bottom + 8) + 'px')
    box.hidden = false; active = -1; input.setAttribute('aria-expanded', 'true')
  }
  input.addEventListener('input', function () {
    clearTimeout(timer)
    var q = input.value.trim()
    if (q.length < 2) { close(); return }
    timer = setTimeout(function () {
      var mine = ++seq
      fetch('/api/suggest?q=' + encodeURIComponent(q)).then(function (r) { return r.json() }).then(function (j) {
        if (mine === seq && input.value.trim() === q) render(q, j)
      }).catch(function () {})
    }, 120)
  })
  input.addEventListener('keydown', function (e) {
    if (box.hidden) return
    if (e.key === 'ArrowDown') { e.preventDefault(); mark(active + 1) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); mark(active - 1) }
    else if (e.key === 'Escape') close()
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); location.href = links()[active].href }
  })
  input.addEventListener('focus', function () { if (box.childNodes.length && input.value.trim().length >= 2) { box.hidden = false } })
  document.addEventListener('click', function (e) { if (!form.contains(e.target)) close() })
  // "/" jumps to search from anywhere
  document.addEventListener('keydown', function (e) {
    if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); input.focus() }
  })
})()

// Search page: the free online results arrive after the page
document.querySelectorAll('[data-online]').forEach(function (sec) {
  fetch(sec.getAttribute('data-online')).then(function (r) { return r.text() }).then(function (html) {
    var doc = new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html')
    var old = sec.querySelector('.loading'); if (old) old.remove()
    Array.prototype.slice.call(doc.body.firstChild.childNodes).forEach(function (n) { sec.appendChild(document.importNode(n, true)) })
  }).catch(function () {
    var old = sec.querySelector('.loading'); if (old) old.textContent = 'Couldn’t reach the online sources.'
  })
})

// ---- Installed as an app (Add to Home Screen)
;(function () {
  var standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true
  if (standalone) {
    document.documentElement.classList.add('standalone')
    var note = document.getElementById('installed-note'); if (note) note.hidden = false
    // No browser back button in the app: show our own when there's somewhere to go back to
    var back = document.querySelector('.app-back')
    if (back && history.length > 1 && location.pathname !== '/') { back.hidden = false; back.onclick = function () { history.back() } }
  }
  // Full install (and the "can't reach Stream" page) needs https or this computer
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(function () {})
  var deferred = null, box = document.getElementById('install-now')
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault(); deferred = e
    if (box && !standalone) box.hidden = false
  })
  var btn = document.getElementById('install-btn')
  if (btn) btn.onclick = function () {
    if (!deferred) return
    deferred.prompt()
    deferred.userChoice.then(function () { deferred = null; if (box) box.hidden = true })
  }
  window.addEventListener('appinstalled', function () { if (box) box.hidden = true })
})()

// Small settings forms that apply as soon as they change (collection order)
document.querySelectorAll('form[data-auto]').forEach(function (form) {
  var btn = form.querySelector('.apply')
  if (btn) btn.hidden = true
  form.addEventListener('change', function () { form.submit() })
})

// Take something off Continue (× on its poster). Undo puts it back.
document.addEventListener('click', function (e) {
  var btn = e.target.closest('[data-drop]')
  if (!btn) return
  e.preventDefault()
  var token = (document.querySelector('meta[name=csrf]') || {}).content
  var id = btn.getAttribute('data-drop')
  var post = function (hide) {
    return fetch('/api/continue', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF': token }, body: JSON.stringify({ id: id, hide: hide }) })
      .then(function (r) { if (!r.ok) throw new Error(r.status) })
  }
  btn.disabled = true
  post(true).then(function () {
    if (btn.hasAttribute('data-reload')) return location.reload()
    var box = btn.closest('.card-box')
    var shelf = box && box.closest('.shelf')
    if (box) { box.classList.add('gone'); setTimeout(function () { box.remove(); if (shelf && !shelf.querySelector('.card-box')) shelf.remove() }, 220) }
    undoToast('Removed from Continue', function () { post(false).then(function () { location.reload() }) })
  }).catch(function () { btn.disabled = false; toast('Couldn’t remove it') })
})
function undoToast (text, undo) {
  var t = document.getElementById('undo-toast')
  if (!t) { t = document.createElement('div'); t.id = 'undo-toast'; t.setAttribute('role', 'status'); document.body.appendChild(t) }
  t.innerHTML = ''
  t.appendChild(document.createTextNode(text))
  var b = document.createElement('button'); b.type = 'button'; b.textContent = 'Undo'
  b.addEventListener('click', function () { t.classList.remove('show'); undo() })
  t.appendChild(b)
  t.classList.add('show')
  clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove('show') }, 6000)
}

// "For you" and followed-series rows on Home load after the page, so it opens straight away
document.querySelectorAll('[data-following]').forEach(function (box) {
  fetch('/following/rows', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.text() : '' })
    .then(function (html) { box.innerHTML = html })
    .catch(function () {})
})
document.querySelectorAll('[data-foryou]').forEach(function (box) {
  fetch('/foryou/rows', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.text() : '' })
    .then(function (html) { box.innerHTML = html })
    .catch(function () { box.innerHTML = '' })
})

// × on a pick: not for me (Undo brings it back)
document.addEventListener('click', function (e) {
  var btn = e.target.closest('[data-nope]')
  if (!btn) return
  e.preventDefault()
  var token = (document.querySelector('meta[name=csrf]') || {}).content
  var id = btn.getAttribute('data-nope')
  var post = function (undo) {
    return fetch('/api/foryou/nope', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF': token }, body: JSON.stringify({ id: id, undo: undo }) })
      .then(function (r) { if (!r.ok) throw new Error(r.status) })
  }
  btn.disabled = true
  post(false).then(function () {
    document.querySelectorAll('[data-nope="' + CSS.escape(id) + '"]').forEach(function (b) {
      var box = b.closest('.card-box')
      if (box) { box.classList.add('gone'); setTimeout(function () { box.remove() }, 220) }
    })
    undoToast('Won’t suggest that again', function () { post(true).then(function () { location.reload() }) })
  }).catch(function () { btn.disabled = false; toast('Couldn’t hide it') })
})

// Daily limit used up while watching: pause everything and say goodnight
window.addEventListener('stream:timeup', function (e) {
  document.querySelectorAll('video, audio').forEach(function (m) { try { m.pause() } catch (_) {} })
  if (document.getElementById('timeup')) return
  var d = document.createElement('div')
  d.id = 'timeup'; d.className = 'timeup'; d.setAttribute('role', 'alertdialog'); d.setAttribute('aria-labelledby', 'timeup-h')
  d.innerHTML = '<div class="timeup-box"><div class="grownup-face" aria-hidden="true">🌙</div><h2 id="timeup-h">That’s all for today</h2>' +
    '<p class="muted"></p><div class="btns" style="justify-content:center"><a class="btn primary" href="/">Home</a>' +
    '<a class="btn ghost" href="/kids/more?next=' + encodeURIComponent(location.pathname + location.search) + '">A grown-up can allow 30 more minutes</a></div></div>'
  d.querySelector('p').textContent = 'Time’s up for ' + ((e.detail && e.detail.name) || 'today') + '. See you tomorrow!'
  document.body.appendChild(d)
  // keep it paused if someone presses play underneath
  document.addEventListener('play', function (ev) { if (document.getElementById('timeup')) ev.target.pause() }, true)
  d.querySelector('a').focus()
})

// "Downloading… 40%" on a title's page counts up, and the page reloads when it's done
document.querySelectorAll('[data-dl]').forEach(function (el) {
  var b = el.querySelector('b')
  var t = setInterval(function () {
    fetch('/api/download/' + encodeURIComponent(el.getAttribute('data-dl')), { credentials: 'same-origin' }).then(function (r) { return r.json() }).then(function (j) {
      if (!j) return clearInterval(t)
      if (j.state !== 'downloading') { clearInterval(t); location.reload(); return }
      if (b) b.textContent = j.pct ? Math.round(j.pct * 100) + '%' : Math.round(j.got / 1e6) + ' MB'
    }).catch(function () {})
  }, 2000)
})

// A poster that doesn't load (or is the source's blank stand-in) becomes the coloured title card
;(function () {
  function hue (s) { var h = 7; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 360 }
  function swap (img) {
    var art = img.closest('.art, .detail-art, .hero-poster-wrap')
    if (!art || img.dataset.swapped) return
    img.dataset.swapped = '1'
    var card = img.closest('.card'), title = card ? (card.querySelector('.card-title') || {}).textContent : (document.querySelector('h1') || {}).textContent
    var ph = document.createElement('div'); ph.className = 'ph'; ph.style.setProperty('--h', hue(title || ''))
    var sp = document.createElement('span'); sp.textContent = title || ''; ph.appendChild(sp)
    img.replaceWith(ph)
  }
  document.addEventListener('error', function (e) { if (e.target.tagName === 'IMG') swap(e.target) }, true)
  document.addEventListener('load', function (e) { var t = e.target; if (t.tagName === 'IMG' && t.naturalWidth && t.naturalWidth < 60) swap(t) }, true)
  // ones that failed before this script ran
  document.querySelectorAll('.art img, .detail-art img').forEach(function (img) { if (img.complete && (!img.naturalWidth || img.naturalWidth < 60)) swap(img) })
})()

// "⋯" menus close when you click elsewhere
document.addEventListener('click', function (e) {
  document.querySelectorAll('details.more-menu[open]').forEach(function (d) { if (!d.contains(e.target)) d.open = false })
})

// Slow pages (series, Discover) show a bar along the top while the next page is on its way
;(function () {
  var bar, timer
  function start () {
    clearTimeout(timer)
    timer = setTimeout(function () {
      if (!bar) { bar = document.createElement('div'); bar.id = 'loadbar'; document.body.appendChild(bar) }
      bar.className = ''; void bar.offsetWidth; bar.className = 'go'
    }, 250)
  }
  function stop () { clearTimeout(timer); if (bar) bar.className = '' }
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href]')
    if (a && a.getAttribute('href').charAt(0) === '#') return
    if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target || a.hasAttribute('download')) return
    var u = new URL(a.href, location.href)
    if (u.origin !== location.origin || (u.pathname === location.pathname && u.search === location.search) || /^\/(stream|subs|art|cover)\//.test(u.pathname)) return
    start()
  })
  document.addEventListener('submit', function (e) { setTimeout(function () { if (!e.defaultPrevented) start() }, 0) })
  window.addEventListener('pageshow', stop)
})()
