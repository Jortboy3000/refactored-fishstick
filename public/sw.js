// Stream's service worker: lets the app install fully, and shows a friendly page instead of a
// browser error when the computer running Stream is off. Nothing else is cached; everything
// always comes fresh from your computer.
var CACHE = 'stream-shell-1'
var SHELL = ['/offline', '/static/style.css', '/static/app.js', '/static/icons/icon-192.png']

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL) }).then(function () { return self.skipWaiting() }))
})
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE }).map(function (k) { return caches.delete(k) }))
  }).then(function () { return self.clients.claim() }))
})
self.addEventListener('fetch', function (e) {
  if (e.request.mode !== 'navigate') return // videos, pictures, data: straight to the network
  e.respondWith(fetch(e.request).catch(function () {
    return caches.match('/offline').then(function (r) { return r || new Response('Can’t reach Stream. Is the computer on?', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }) })
  }))
})
