// Saves where you are to the server, so it's shared by all your devices.
window.saveProgress = (function () {
  var token = (document.querySelector('meta[name=csrf]') || {}).content
  // keepalive lets the last save finish even while the page is closing
  return function (data, keepalive) {
    fetch('/api/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF': token },
      body: JSON.stringify(data),
      keepalive: !!keepalive
    }).then(function (r) {
      // the daily limit is used up: stop playing (see timeUp in app.js)
      if (r.status === 200) return r.json().then(function (j) { if (j && j.over) window.dispatchEvent(new CustomEvent('stream:timeup', { detail: j })) })
    }).catch(function () {})
  }
})()
