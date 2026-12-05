// Series page: "Fill the gaps" looks for each missing episode on every free source, two at a time,
// and puts what it finds straight into the list.
(function () {
  // "Episodes 5–18 not found yet": show them
  var openRun = function (li) {
    for (var n = li.nextElementSibling; n && n.classList.contains('missing'); n = n.nextElementSibling) n.hidden = false
    li.remove()
  }
  document.addEventListener('click', function (e) { var b = e.target.closest('.gap-open'); if (b) openRun(b.closest('li')) })
  var btn = document.querySelector('.fill-gaps')
  if (!btn) return
  var token = (document.querySelector('meta[name=csrf]') || {}).content
  btn.addEventListener('click', function () {
    ;[].slice.call(document.querySelectorAll('.eps li.gap-run')).forEach(openRun)
    var rows = [].slice.call(document.querySelectorAll('.eps li.missing'))
    if (!rows.length) return
    btn.disabled = true
    var found = 0, done = 0, at = 0
    var status = function () { btn.textContent = done < rows.length ? 'Looking… ' + done + ' of ' + rows.length : found ? 'Found ' + found + ' of ' + rows.length : 'None found online' }
    status()
    function one () {
      var li = rows[at++]
      if (!li) return Promise.resolve()
      var state = li.querySelector('.find-state')
      li.classList.add('looking')
      if (state) state.textContent = 'Looking on every free source…'
      return fetch('/api/series/' + encodeURIComponent(btn.getAttribute('data-key')) + '/find', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF': token },
        body: JSON.stringify({ name: btn.getAttribute('data-name'), season: Number(li.getAttribute('data-season')), episode: Number(li.getAttribute('data-ep')) })
      }).then(function (r) { return r.ok ? r.json() : { found: null } }).then(function (res) {
        li.classList.remove('looking')
        if (res.found) {
          found++
          var a = document.createElement('a')
          a.href = res.found.href
          a.innerHTML = '<span class="num"></span><span class="ep"><span class="ep-title"></span><span class="muted small"></span></span>'
          a.querySelector('.num').textContent = li.getAttribute('data-ep')
          a.querySelector('.ep-title').textContent = res.found.title
          a.querySelector('.muted').textContent = 'Just found · ' + res.found.sub
          li.className = 'found'
          li.innerHTML = ''
          li.appendChild(a)
        } else if (state) state.textContent = 'Not on any free source yet'
      }).catch(function () { li.classList.remove('looking'); if (state) state.textContent = 'Couldn’t look just now' })
        .then(function () { done++; status(); return one() })
    }
    Promise.all([one(), one()]).then(status)
  })
})()
