// Settings, automatic subtitles, artwork and phone access.
// Part of Stream's server (../server.js).
import fs from 'node:fs'
import path from 'node:path'
import * as imdb from '../imdb.js'
import * as subs from '../subtitles.js'
import * as art from '../artwork.js'
import * as collections from '../collections.js'
import QRCode from 'qrcode'
import * as localname from '../localname.js'
import * as tailscale from '../tailscale.js'
import { CLOUD, DATA, ENV_HOST, ENV_PASSWORD, PORT, app, hasPassword, hashPassword, lanOn, network, readJson, saveNetwork } from './config.js'
import { active, allStores, catalog, find, kind, stopTorrent } from './storage.js'
import { ICON, csrfField, errorPage, esc, page, ratingFor } from './html.js'
import { checkCsrf, fromHere, saveSessions, sessions } from './access.js'
import { artworkSettings, subsSettings } from './status.js'
import { lanUrls, listen } from './network.js'

// ------------------------------------------------------------------ automatic subtitles
// New movies and shows are queued for subtitles as they arrive (on by default). A show that gains
// episodes is queued again; the job skips episodes that already have subtitles. Torrents count once
// they've been opened, since making subtitles means downloading the whole video.
const AUTO_FILE = path.join(DATA, 'autosubs.json')
export let auto = readJson(AUTO_FILE, null)
const saveAuto = () => fs.writeFileSync(AUTO_FILE, JSON.stringify(auto))
const autoSig = i => i.origin === 'folder' || i.origin === 'upload' ? String(i.files.filter(f => kind(f) === 'video').length) : '1'
const autoEligible = i => i.type === 'video' && (i.origin !== 'folder' && i.origin !== 'upload' ? true : autoSig(i) !== '0')
// Mark everything in the library now as seen, so turning this on doesn't queue the whole backlog
function autoSnapshot () { auto.seen = Object.fromEntries(catalog.filter(autoEligible).map(i => [i.id, autoSig(i)])) }

var autoTimer // var: save() can run before this line during startup
export function autoSubsSoon () { clearTimeout(autoTimer); autoTimer = setTimeout(autoSubsSweep, 3000) }
function autoSubsSweep () {
  if (!auto?.on || !subs.tools().ffmpeg) return
  let changed = false
  for (const i of catalog) {
    if (!autoEligible(i)) continue
    const sig = autoSig(i)
    if (auto.seen[i.id] === sig) continue
    auto.seen[i.id] = sig
    subs.enqueue(i.id, i.title, { lang: auto.lang, translate: auto.translate })
    changed = true
  }
  // forget items that left the library
  for (const id of Object.keys(auto.seen)) if (!find(id)) { delete auto.seen[id]; changed = true }
  if (changed) saveAuto()
}
var artTimer
export function artworkSoon () { clearTimeout(artTimer); artTimer = setTimeout(() => { const ids = [...catalog.map(i => i.id), ...allStores().flatMap(st => st.watchlist.map(w => w.id)), ...collections.all().flatMap(c => c.items.map(e => e.id))]; art.request(ids); art.fillCredits(ids) }, 4000) }

// ------------------------------------------------------------------ phone
const qr = url => QRCode.toString(url, { type: 'svg', margin: 2, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } })
const onlyHere = (req, res, next) => (fromHere(req) ? next() : res.status(403).send(errorPage('Change this on the computer Stream runs on.', '/phone')))

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
  // ------------------------------------------------------------------ settings
  // Everything you set once, in one place (Status is for what's happening right now)
  app.get('/settings', (req, res) => {
    const sec = (id, title, body) => `<section class="set-sec" id="${id}"><h2>${title}</h2>${body}</section>`
    res.send(page('Settings', `<div class="narrow-page settings"><h1>Settings</h1>
    ${sec('tv', 'TV mode', `<p class="muted">A big-screen Stream for a TV or a computer plugged into one: move with the arrow keys or a TV remote, OK to choose, Back to go back. Smart TVs and TV sticks get it by themselves. This is remembered on each screen.</p>
      <p class="btns"><a class="btn small" href="/?tv=1">Turn on here</a><a class="btn small ghost" href="/settings?tv=0">Turn off here</a></p>`)}
    ${sec('people', 'People', `<p class="muted">Everyone gets their own My List, Continue watching and shows they follow. Kids get a simpler Stream with an age limit.</p><p class="btns"><a class="btn small" href="/profiles?edit=1">Edit people</a></p>`)}
    ${sec('posters', 'Posters &amp; info', artworkSettings())}
    ${CLOUD ? '' : sec('subtitles', 'Subtitles', subsSettings())}
    ${sec('imdb', 'IMDb ratings', `<div data-live="imdb"><p class="muted">${(s => s.state === 'ready' ? `${s.count.toLocaleString()} titles, updated ${new Date(s.builtAt).toLocaleDateString()}. Refreshed automatically every week.` : s.state === 'building' || s.state === 'loading' ? 'Downloading IMDb’s data files (about 240 MB, takes a minute or two)…' : s.state === 'error' ? `Couldn’t download IMDb’s data: ${esc(s.error)}` : process.env.IMDB === 'off' ? 'Turned off (IMDB=off).' : 'Not downloaded yet.')(imdb.status())}${imdb.status().error && imdb.status().state === 'ready' ? ` Last refresh failed: ${esc(imdb.status().error)}` : ''}</p>
    ${process.env.IMDB !== 'off' && imdb.status().state !== 'building' ? `<form method="post" action="/imdb/refresh">${csrfField}<button class="ghost small">${imdb.status().state === 'ready' ? 'Refresh now' : 'Download now'}</button></form>` : ''}</div>`)}
    ${CLOUD ? '' : sec('phone', 'Phones and away from home', `<p class="muted">Use Stream on your phone on the same Wi-Fi, or anywhere with Tailscale.</p><p class="btns"><a class="btn small" href="/phone">Set it up</a></p>`)}
    ${sec('library', 'Library', `<p class="btns"><a class="btn small" href="/tidy">Library check: bad files, duplicates, names</a><a class="btn small" href="/stats">Stats</a>${CLOUD ? '' : '<a class="btn small" href="/add">Folders and adding</a>'}</p>`)}
    ${sec('about', 'About', `<p class="muted">${process.env.STREAM_VERSION ? `Stream ${esc(process.env.STREAM_VERSION)} for Windows. Updates show up by the Stream icon next to the clock.` : CLOUD ? 'Stream on the web.' : 'Stream.'} Free and legal sources only: open libraries, public domain and Creative Commons.</p>`)}
  </div>`, { nav: 'settings' }))
  })

  app.post('/stop-all', checkCsrf, async (req, res) => {
    for (const id of [...active.keys()]) await stopTorrent(id, false)
    res.redirect('/status')
  })
  if (!auto) { auto = { on: true, lang: 'en', translate: false, seen: {} }; autoSnapshot(); saveAuto() }
  if (!CLOUD) setInterval(autoSubsSweep, 5 * 60_000).unref()

  app.post('/subs/auto', checkCsrf, (req, res) => {
    const on = req.body.on === '1'
    if (on && !auto.on) autoSnapshot() // only videos added from now on
    auto = { ...auto, on, lang: subs.LANGS[req.body.lang] ? String(req.body.lang) : auto.lang, translate: req.body.translate === '1' }
    saveAuto()
    res.redirect('/settings#subtitles')
  })

  // ------------------------------------------------------------------ artwork
  art.init(DATA, async id => {
    const w = allStores().map(st => st.watchlist.find(x => x.id === id)).find(Boolean)
    const item = find(id) || (w && { ...w, origin: 'remote' })
    if (!item || item.live) return null
    const local = item.origin === 'folder' || item.origin === 'upload'
    const firstOf = k => local ? item.files.filter(f => kind(f) === k).sort()[0] : null
    if (item.type === 'video' || item.type === 'auto') {
      if (imdb.status().state === 'loading' || imdb.status().state === 'building') return { wait: true }
      const r = ratingFor(item)
      const video = firstOf('video')
      if (r) return { kind: 'film', imdb: r.id, tv: /series|mini/i.test(r.type || ''), frameInput: video && !item.coverFile ? path.join(item.dir, video) : null }
      if (video && !item.coverFile) return { kind: 'frame', input: path.join(item.dir, video) }
      return null
    }
    if (item.type === 'audio' && local && !item.coverFile) {
      const a = firstOf('audio')
      return a ? { kind: 'album', title: item.title, input: path.join(item.dir, a) } : null
    }
    if (item.type === 'book' && !item.poster && !item.coverFile) return { kind: 'book', title: imdb.parseRelease(item.title).title, author: item.creator || '' }
    return null
  })
  artworkSoon()
  app.get('/phone', async (req, res) => {
    const urls = lanOn() ? [`http://${localname.hostName()}:${PORT}`, ...lanUrls()] : []
    const here = fromHere(req)
    const msg = { on: 'Phone access is on.', off: 'Phone access is off.', pw: hasPassword() ? 'Password saved. Other devices need to log in again.' : 'Password removed.' }[req.query.done] || ''
    const codes = await Promise.all(urls.map(async u => `<div class="qr-card"><div class="qr">${await qr(u)}</div><a href="${esc(u)}">${esc(u.replace('http://', ''))}</a></div>`))
    const fixed = !!ENV_HOST
    const ts = lanOn() ? await tailscale.info() : null
    const tsUrls = ts?.running ? [...new Set([ts.name, ...ts.ips].filter(Boolean))].map(h => `http://${h}:${PORT}`) : []
    const tsCodes = await Promise.all(tsUrls.slice(0, 1).map(async u => `<div class="qr-card"><div class="qr">${await qr(u)}</div><a href="${esc(u)}">${esc(u.replace('http://', ''))}</a></div>`))
    const https = ts?.running ? await tailscale.serveStatus(PORT).catch(() => ({ on: false })) : { on: false }
    const httpsCode = https.on ? `<div class="qr-card"><div class="qr">${await qr(https.url)}</div><a href="${esc(https.url)}">${esc(https.url.replace('https://', ''))}</a></div>` : ''
    const httpsMsg = { https: 'Secure address is on.', nohttps: 'Secure address is off.' }[req.query.done] || ''
    const httpsErr = String(req.query.err || '').slice(0, 300); const httpsLink = /^https:\/\/login\.tailscale\.com\/[\w/?=&.-]+$/.test(String(req.query.link || '')) ? String(req.query.link) : ''
    const httpsPart = !ts?.running ? '' : `<h3 id="https">Secure address (https)</h3>
    ${httpsMsg ? `<p class="note">${esc(httpsMsg)}</p>` : ''}${httpsErr ? `<p class="error">${esc(httpsErr)}${httpsLink ? ` <a href="${esc(httpsLink)}" target="_blank" rel="noopener">Turn it on here</a>, then try again.` : ''}</p>` : ''}
    ${https.on
      ? `<p>Open this on your phone (with Tailscale on) to <b>install Stream as a full app</b>, at home or away:</p><div class="qr-list">${httpsCode}</div>
         <p class="muted small">Only your own Tailscale devices can open it. The password, if you set one, still applies.</p>
         ${here ? `<form method="post" action="/phone/https">${csrfField}<input type="hidden" name="on" value="0"><button class="ghost small">Turn the secure address off</button></form>` : ''}`
      : `<p class="muted small">Android only installs Stream as a full-screen app from an https address. Tailscale can give this computer one, free, that only your devices can open.</p>
         ${here ? `<form method="post" action="/phone/https">${csrfField}<input type="hidden" name="on" value="1"><button class="ghost">Turn on a secure address</button></form>` : '<p class="muted small">Turn it on from the computer Stream runs on.</p>'}`}`
    const installHelp = `<h2 id="install">Install it as an app</h2>
    <div id="install-now" class="install-now" hidden><button type="button" class="btn primary" id="install-btn">${ICON.plus} Install Stream</button><span class="muted small">Adds Stream to your home screen or apps, opening full screen.</span></div>
    <p id="installed-note" class="note" hidden>You’re using the installed app.</p>
    <ul class="help">
      <li><b>iPhone or iPad (Safari):</b> tap Share <span class="muted">(the square with an arrow)</span>, then <b>Add to Home Screen</b>. It opens full screen like an app.</li>
      <li><b>Android (Chrome):</b> tap <b>⋮</b>, then <b>Add to Home screen</b>. From an http:// address it’s a shortcut that opens in Chrome; for a proper full-screen app, use the secure https address under “Away from home”.</li>
      <li><b>Computer (Chrome or Edge):</b> the install icon at the right end of the address bar, or menu → <b>Install Stream</b>.</li>
    </ul>`
    const away = !lanOn() ? '' : `<h2 id="tailscale">Away from home</h2>
    ${ts.running
      ? `<p>Tailscale is on. On your phone, open the Tailscale app (signed in with the same account), then go to:</p>
         <div class="qr-list">${tsCodes.join('')}</div>
         ${tsUrls.length > 1 ? `<p class="muted small">Also works: ${tsUrls.slice(1).map(u => `<a href="${esc(u)}">${esc(u.replace('http://', ''))}</a>`).join(' · ')}</p>` : ''}
         <p class="muted small">Works on mobile data or any Wi-Fi. Only your own Tailscale devices can reach it. Video uses your phone's data, so watch the data plan.</p>`
      : ts.installed
        ? '<p>Tailscale is installed but not connected. Open Tailscale on this computer and sign in (or switch it on), then reload this page.</p>'
        : `<p>Watch on mobile data or anywhere else with <b>Tailscale</b>, a free app that privately links your own devices. Nothing to change on your router.</p>
           <ol class="help">
             <li>On this computer, install Tailscale from <b>tailscale.com/download</b> (Windows: or run <code>winget install Tailscale.Tailscale</code>) and sign in.</li>
             <li>On your phone, install <b>Tailscale</b> from the App Store or Play Store and sign in with the <b>same account</b>.</li>
             <li>Reload this page. Your away-from-home address and QR code show up here.</li>
           </ol>`}`
    res.send(page('Phone', `<div class="narrow-page"><h1>Use it on your phone</h1>
    ${msg ? `<p class="note">${esc(msg)}</p>` : ''}
    ${lanOn()
      ? `${urls.length > 1 ? `<p>On your phone, on the <b>same Wi-Fi</b>, type this into the browser:</p><p><b class="big-addr">${esc(urls[0].replace('http://', ''))}</b></p>
           <p class="muted small">If that name doesn't open (some Android phones don't support it), scan a code instead — point the camera at it.</p>
           <div class="qr-list">${codes.slice(1).join('')}</div>
`
         : '<p>Phone access is on, but this computer doesn’t seem to be on a home network right now.</p>'}`
      : '<p>Right now Stream only opens on this computer. Turn on phone access to watch on your phone, tablet or TV browser. Only devices on your home network can connect; the internet can’t.</p>'}
    ${fixed
      ? `<p class="muted">Phone access is set by the HOST setting when Stream starts (HOST=${esc(ENV_HOST)}).</p>`
      : here
        ? `<form method="post" action="/phone" class="panel phone-form">${csrfField}
            ${lanOn()
              ? `<input type="hidden" name="lan" value="0"><button class="ghost">Turn phone access off</button>`
              : `<input type="hidden" name="lan" value="1"><button class="primary">Turn on phone access</button>`}
          </form>`
        : `<p class="muted">Change these settings on the computer Stream runs on.</p>
           ${hasPassword() ? `<form method="post" action="/logout">${csrfField}<button class="ghost">Log out on this device</button></form>` : ''}`}
    ${installHelp}
    ${here && !ENV_PASSWORD ? `<details class="panel"><summary>${hasPassword() ? 'Password: on' : 'Password (optional, off)'}</summary>
        <p class="muted small">Without one, anyone on your Wi-Fi can open Stream. With one, other devices ask for it once; this computer never does.</p>
        <form method="post" action="/phone/password">${csrfField}<label>${hasPassword() ? 'New password' : 'Password'}<input type="password" name="password" minlength="4" required autocomplete="new-password"></label>
        <button class="ghost small">Save</button></form>
        ${hasPassword() ? `<form method="post" action="/phone/password">${csrfField}<input type="hidden" name="remove" value="1"><button class="ghost small">Remove password</button></form>` : ''}</details>` : ''}
    ${lanOn() && here ? `<h2>Phone can’t open it?</h2><ul class="help">
      <li>Make sure the phone is on the same Wi-Fi, not mobile data.</li>
      ${process.env.STREAM_APP === 'windows' ? '<li><b>Windows:</b> run the Stream installer again (download it from the Releases page) and tick <b>Let phones and tablets on my Wi-Fi use Stream</b>.</li>' : ''}
      <li><b>Windows:</b> when it asked “Allow Node.js through the firewall?”, it needed <b>Allow</b> with <b>Private networks</b> ticked.
        If you missed that, open PowerShell <b>as administrator</b> and run:
        <pre class="copy">New-NetFirewallRule -DisplayName "Stream" -Direction Inbound -Protocol TCP -LocalPort ${PORT} -Action Allow -Profile Private</pre></li>
      <li><b>Windows:</b> your Wi-Fi must be a <b>Private</b> network: Settings → Network &amp; internet → Wi-Fi → your network → Private network.</li>
      <li><b>Mac:</b> if it asks whether node may accept incoming connections, choose Allow.</li>
      <li>Some routers keep devices apart (“guest network” or “AP/client isolation”). Use the main Wi-Fi.</li></ul>` : ''}
    ${away}${httpsPart}
  </div>`, { nav: 'phone' }))
  })
  app.post('/phone', checkCsrf, onlyHere, (req, res) => {
    if (ENV_HOST) return res.redirect('/phone')
    const on = req.body.lan === '1'
    network.lan = on
    saveNetwork()
    res.set('Connection', 'close').redirect(303, '/phone?done=' + (on ? 'on' : 'off'))
    res.on('finish', () => setTimeout(listen, 200))
  })
  app.post('/phone/https', checkCsrf, onlyHere, async (req, res) => {
    try {
      if (req.body.on === '1') await tailscale.serveOn(PORT)
      else await tailscale.serveOff()
      res.redirect(303, '/phone?done=' + (req.body.on === '1' ? 'https' : 'nohttps') + '#https')
    } catch (err) {
      res.redirect(303, `/phone?err=${encodeURIComponent(err.message)}${err.link ? '&link=' + encodeURIComponent(err.link) : ''}#https`)
    }
  })
  app.post('/phone/password', checkCsrf, onlyHere, (req, res) => {
    if (ENV_PASSWORD) return res.redirect(303, '/phone')
    const pw = String(req.body.password || '')
    if (req.body.remove === '1') delete network.hash
    else if (pw.length < 4) return res.status(400).send(errorPage('Pick a password of at least 4 characters.', '/phone'))
    else network.hash = hashPassword(pw)
    saveNetwork()
    sessions.clear(); saveSessions()
    res.redirect(303, '/phone?done=pw')
  })
}
