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
    }).catch(function () {})
  }
})()
