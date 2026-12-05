// Who may connect, signing in, profiles and the kids version.
// Part of Stream's server (../server.js).
import express from 'express'
import compression from 'compression'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import * as watchLog from '../stats.js'
import * as tailscale from '../tailscale.js'
import { CLOUD, DATA, ROOT, app, checkPassword, hasPassword, sign } from './config.js'
import { COLORS, KIDS_AGE, KID_AGES, MAX_PROFILES, kidsMode, meProfile, profileById, profileFile, profiles, saveProfiles, setProfiles, stores, who, writeProfileFile } from './storage.js'
import { ICON, csrf, csrfField, errorPage, esc, page } from './html.js'
import { fmtDur } from './stats-pages.js'
import { recCache } from './home.js'

// Only devices on this computer or your home network may connect.
const isLoopback = (ip = '') => /^(::ffff:)?127\./.test(ip) || ip === '::1'
export function isPrivate (ip = '') {
  ip = ip.replace(/^::ffff:/, '')
  return ip === '::1' || /^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^169\.254\./.test(ip) || tailscale.isTailscaleIp(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip)
}

// TVs fetch videos, subtitles and pictures through /c/<secret>/…: no login needed for those
// (a TV can't type a password), and other sites' players (the Chromecast's) are allowed to read them
export const CAST_TOKEN = crypto.randomBytes(12).toString('hex')

// Password for other devices (set on the Phone page, or PASSWORD=...). This computer itself never needs it.
// Logins are remembered (as hashes in data/sessions.json) until you log out or change the password.
const SESSIONS = path.join(DATA, 'sessions.json')
const tokenHash = t => crypto.createHash('sha256').update(String(t)).digest('hex')
export const sessions = new Set((() => { try { return JSON.parse(fs.readFileSync(SESSIONS, 'utf8')) } catch { return [] } })())
export const saveSessions = () => fs.writeFileSync(SESSIONS, JSON.stringify([...sessions]))
export const INTERNAL = crypto.randomBytes(24).toString('hex') // lets the subtitle maker (ffmpeg) read streams
// "On this computer": a direct connection from this machine. Requests passed on by a proxy
// running here (like Tailscale's HTTPS) come from other devices, so they don't count.
export const fromHere = req => !CLOUD && isLoopback(req.socket.remoteAddress) && !req.headers['x-forwarded-for'] && !req.headers['tailscale-user-login'] && !req.headers['x-forwarded-proto']
export const internal = req => fromHere(req) && typeof req.headers['x-internal'] === 'string' && sameSecret(req.headers['x-internal'], INTERNAL)
const loginFails = new Map()
const cookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p.length === 2))
const sameSecret = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest())
const signedLogin = t => { if (!CLOUD || !t) return false; const [tok, sig] = String(t).split('.'); return !!sig && sig === sign('login:' + tok) }

export const checkCsrf = (req, res, next) => (req.body?.csrf === csrf ? next() : res.status(403).send(page('Error', '<p>Form expired. Go back and reload the page.</p>')))

// ------------------------------------------------------------------ profiles
// Each device remembers who's using it (cookie "sp"). With more than one person and no choice
// yet, pages ask "Who's watching?" first.
const profileCookie = req => profileById(cookie(req).sp)
const setProfileCookie = (res, id) => res.append('Set-Cookie', `sp=${id}; SameSite=Lax; Path=/; Max-Age=31536000`)
// Body parsers finish outside the request's profile; this puts it back
export function inProfile (req, res, next) { who.run(req.profile, next) }
const wantsPage = req => req.method === 'GET' && /text\/html/.test(req.headers.accept || '')
const safeNext = n => (typeof n === 'string' && /^\/(?![\/\\])/.test(n) && !/^\/profiles\b/.test(n) ? n : '/')

// ------------------------------------------------------------------ kids mode
// A child's profile can watch, save to My List and carry on where they were. Everything else
// (adding or removing things, settings, switching person) asks for a grown-up first: a sum most
// small children can't do. Not a lock, just a speed bump. A right answer counts for 15 minutes.
export const grownUp = req => { const [until, sig] = String(cookie(req).gu || '').split('.'); return !!sig && sig === sign('gu:' + until) && Number(until) > Date.now() }
const sumSig = (a, b, t) => sign(`sum:${a}x${b}@${t}`).slice(0, 16)
export function askGrownUp (req, why, next = req.originalUrl) {
  const a = 6 + crypto.randomInt(14); const b = 3 + crypto.randomInt(7); const t = Date.now()
  return page('Ask a grown-up', `<div class="grownup"><div class="grownup-face" aria-hidden="true">🙋</div>
    <h1>Ask a grown-up</h1><p class="muted">${esc(why)}. A grown-up can answer this to carry on.</p>
    <form method="post" action="/grownup" class="panel grownup-form">${csrfField}<input type="hidden" name="next" value="${esc(next.startsWith('/') && !next.startsWith('//') ? next : '/')}">
      <input type="hidden" name="q" value="${a}.${b}.${t}.${sumSig(a, b, t)}">
      <label>What is ${a} × ${b}?<input name="answer" inputmode="numeric" autocomplete="off" autofocus required></label>
      <button class="primary wide">Carry on</button></form>
    <p><a class="btn ghost" href="/">Back to ${esc(meProfile().name)}’s Home</a></p></div>`, { cls: 'kids-gate' })
}
const gateTries = new Map()
// Daily limit (any person can have one, it's on the person form): time watched today, from stats.
// A grown-up can add half an hour at a time.
const extraTime = new Map() // profile id -> { day, secs }
const todaySecs = pid => Object.values(watchLog.load(pid).days[watchLog.dayKey()] || {}).reduce((a, b) => a + b, 0)
const allowance = p => { const e = extraTime.get(p.id); return p.limit * 60 + (e?.day === watchLog.dayKey() ? e.secs : 0) }
export const timeUp = (p = meProfile()) => !!p.limit && todaySecs(p.id) >= allowance(p)
const timeUpPage = req => page('That’s all for today', `<div class="grownup timeup-page"><div class="grownup-face" aria-hidden="true">🌙</div>
  <h1>That’s all for today</h1><p class="muted">${esc(meProfile().name)} has watched ${fmtDur(todaySecs(meProfile().id))} today. See you tomorrow!</p>
  <div class="btns" style="justify-content:center"><a class="btn primary" href="/">Home</a><a class="btn ghost" href="/kids/more?next=${encodeURIComponent(req.originalUrl)}">A grown-up can allow 30 more minutes</a></div></div>`, { cls: 'kids-gate' })
// What a child can do on their own
const KIDS_GET_BLOCK = /^\/(add|status|settings|tidy|phone|profiles|kids\/more)\b/
const KIDS_POST_OK = /^\/(api\/(progress|continue|watchlist|foryou\/nope|cast\/|intro|party\/)|item\/[^/]+\/continue$|series\/[^/]+\/follow$|grownup$|logout$)/
export const avatar = (p, big) => `<span class="avatar${big ? ' big' : ''}" style="--c:${COLORS[p.color % COLORS.length]}" aria-hidden="true">${esc([...p.name.trim()][0] || '?').toUpperCase()}</span>`
function cleanName (v, except) {
  const name = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 24)
  if (!name) return { error: 'Type a name.' }
  if (profiles.some(p => p.id !== except && p.name.toLowerCase() === name.toLowerCase())) return { error: `There's already someone called ${name}.` }
  return { name }
}
const colorField = sel => `<fieldset class="colors"><legend>Colour</legend>${COLORS.map((c, i) =>
  `<label class="swatch" style="--c:${c}"><input type="radio" name="color" value="${i}"${i === sel ? ' checked' : ''}><span class="sr">Colour ${i + 1}</span></label>`).join('')}</fieldset>`

const LIMITS = [0, 30, 45, 60, 90, 120, 180]
// The checkboxes and limit on the person form: kids never see adult titles
const profileFlags = body => {
  const kids = body.kids === '1'
  const limit = LIMITS.includes(Number(body.limit)) ? Number(body.limit) : 0
  const age = KID_AGES.includes(Number(body.age)) ? Number(body.age) : KIDS_AGE
  return { ...(kids ? { kids: true, age } : {}), ...(body.adult === '1' && !kids ? { adult: true } : {}), ...(limit ? { limit } : {}) }
}
const profileForm = ({ title, action, p = { name: '', color: profiles.length % COLORS.length }, error, next, del }) => page(title, `<div class="profiles-page narrow">
  <h1>${title}</h1>${error ? `<p class="error">${esc(error)}</p>` : ''}
  <form method="post" action="${action}" class="panel profile-form">${csrfField}<input type="hidden" name="next" value="${esc(next || '/')}">
    <label>Name<input name="name" value="${esc(p.name)}" maxlength="24" autocomplete="off" autofocus required></label>
    ${colorField(p.color)}
    <label class="check kids-check"><input type="checkbox" name="kids" value="1"${p.kids ? ' checked' : ''}> Kids <span class="muted small">Only films and cartoons for children, a simpler Stream, and a grown-up’s sum to add or remove things or switch person.</span></label>
    <label class="sel kids-limit"><span>Age</span><select name="age">${KID_AGES.map(a => `<option value="${a}"${(p.age || KIDS_AGE) === a ? ' selected' : ''}>${a === 16 ? '16 and over' : `Up to ${a}`}</option>`).join('')}</select>
      <span class="muted small">For Kids: only what’s rated for this age or younger. From 12, more than family films and cartoons.</span></label>
        <label class="sel kids-limit"><span>Daily limit</span><select name="limit">${LIMITS.map(m => `<option value="${m}"${(p.limit || 0) === m ? ' selected' : ''}>${m ? fmtDur(m * 60) + ' a day' : 'No limit'}</option>`).join('')}</select>
      <span class="muted small">When it’s used up, playing stops until tomorrow (a grown-up can allow more).</span></label>
    <label class="check adult-check"><input type="checkbox" name="adult" value="1"${p.adult ? ' checked' : ''}> Show adult titles <span class="muted small">Off by default. When it’s off, adult films and the Adult genre are hidden for this person. Never for Kids.</span></label>
    <div class="btns"><button class="primary">Save</button><a class="btn ghost" href="/profiles${next && next !== '/' ? `?next=${encodeURIComponent(next)}` : ''}">Cancel</a></div>
  </form>${del || ''}</div>`, { bare: true, cls: 'center' })

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
  app.use((req, res, next) => {
    if (!CLOUD) return isPrivate(req.socket.remoteAddress) ? next() : res.status(403).end('Forbidden')
    // On the web a password is optional: set PASSWORD in the Vercel project to ask for one
    next()
  })
  app.use(`/c/${CAST_TOKEN}`, (req, res, next) => {
    if (!/^\/(stream|hls|subs|gensubs|art)\//.test(req.path)) return res.sendStatus(404)
    req.cast = true
    res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range, Content-Type', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range',
      'transferMode.dlna.org': 'Streaming', 'contentFeatures.dlna.org': 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000' })
    if (req.method === 'OPTIONS') return res.sendStatus(204)
    req.originalUrl = req.url // without the /c/<secret> part
    app.handle(req, res, next)
  })

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': `default-src 'self'; img-src 'self' https: http: data: blob:; media-src 'self' blob:${CLOUD ? ' https:' : ''}; style-src 'self' 'unsafe-inline'; frame-src 'self' blob:; object-src 'none'; frame-ancestors 'self'; form-action 'self'`,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    })
    next()
  })
  // Pages, scripts and data are sent compressed (much faster on a phone); video and pictures aren't affected
  app.use(compression())
  app.use('/static', express.static(path.join(ROOT, 'public')))

  // Installing Stream as an app on a phone or computer ("Add to Home Screen")
  app.get('/manifest.webmanifest', (req, res) => {
    res.type('application/manifest+json').send(JSON.stringify({
      name: 'Stream',
      short_name: 'Stream',
      description: 'Your movies, shows, music and books',
      id: '/',
      start_url: '/?from=app',
      scope: '/',
      display: 'standalone',
      orientation: 'any',
      background_color: '#0b0b0f',
      theme_color: '#0b0b0f',
      icons: [
        { src: '/static/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/static/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/static/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
      ],
      shortcuts: [
        { name: 'Continue watching', url: '/?from=app', icons: [{ src: '/static/icons/icon-192.png', sizes: '192x192' }] },
        { name: 'My List', url: '/list', icons: [{ src: '/static/icons/icon-192.png', sizes: '192x192' }] },
        { name: 'Search', url: '/search', icons: [{ src: '/static/icons/icon-192.png', sizes: '192x192' }] },
        { name: 'Discover', url: '/discover', icons: [{ src: '/static/icons/icon-192.png', sizes: '192x192' }] }
      ]
    }))
  })
  // Only used over https (Tailscale) or on this computer: lets the app install fully and shows
  // a friendly page when the computer running Stream is off
  app.get('/sw.js', (req, res) => res.set({ 'Content-Type': 'text/javascript', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }).sendFile(path.join(ROOT, 'public/sw.js')))
  app.get('/offline', (req, res) => res.send(page('Offline', `<div class="empty-hero"><h1>Can’t reach Stream</h1>
  <p>The computer Stream runs on seems to be off, asleep, or on another network.</p>
  <div class="btns" style="justify-content:center"><a class="btn primary" href="/">Try again</a></div></div>`, { nav: '' })))
  app.use(express.urlencoded({ extended: false, limit: '512kb' }))

  app.get('/login', (req, res) => !hasPassword() ? res.redirect('/') : res.send(page('Log in', `<div class="login"><div class="brand big"><b>▶</b> Stream</div>
  <form method="post" action="/login" class="panel"><label>Password<input type="password" name="password" autofocus></label><button class="primary wide">Log in</button></form></div>`, { bare: true, cls: 'center' })))
  app.post('/login', (req, res) => {
    const ip = req.socket.remoteAddress
    const fails = (loginFails.get(ip) || []).filter(t => Date.now() - t < 5 * 60_000)
    if (fails.length >= 5) return res.status(429).send(errorPage('Too many tries. Wait 5 minutes.', '/login'))
    if (!hasPassword() || !checkPassword(String(req.body.password || ''))) {
      loginFails.set(ip, [...fails, Date.now()])
      return res.status(401).send(errorPage('Wrong password.', '/login'))
    }
    let token = crypto.randomBytes(24).toString('hex')
    if (CLOUD) token = `${token}.${sign('login:' + token)}` // every copy of the web version can check it
    else { sessions.add(tokenHash(token)); saveSessions() }
    res.set('Set-Cookie', `ts_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${CLOUD ? '; Secure' : ''}`).redirect('/')
  })
  app.use((req, res, next) => {
    if (!hasPassword() || fromHere(req) || sessions.has(tokenHash(cookie(req).ts_session)) || signedLogin(cookie(req).ts_session) || internal(req) || req.cast) return next()
    if (req.method === 'GET' && req.accepts('html')) return res.redirect('/login')
    res.status(401).end()
  })
  app.use('/vendor/hls.min.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/hls.js/dist/hls.light.min.js')))
  app.use('/vendor/epub.min.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/epubjs/dist/epub.min.js')))
  app.use('/vendor/jszip.min.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/jszip/dist/jszip.min.js')))

  app.post('/logout', checkCsrf, (req, res) => {
    sessions.delete(tokenHash(cookie(req).ts_session))
    saveSessions()
    res.set('Set-Cookie', 'ts_session=; Max-Age=0; Path=/').redirect('/login')
  })
  app.use((req, res, next) => {
    req.profile = (profileCookie(req) || profiles[0]).id
    who.run(req.profile, next)
  })
  app.use((req, res, next) => {
    if (profiles.length < 2 || profileCookie(req) || !wantsPage(req) || /^\/(profiles|login|offline)\b/.test(req.path)) return next()
    res.redirect(`/profiles?next=${encodeURIComponent(req.originalUrl)}`)
  })
  app.post('/grownup', checkCsrf, (req, res) => {
    const ip = req.socket.remoteAddress
    const tries = (gateTries.get(ip) || []).filter(t => Date.now() - t < 60_000)
    const [a, b, t, sig] = String(req.body.q || '').split('.')
    const next = String(req.body.next || '/')
    const ok = tries.length < 5 && sig && sumSig(a, b, t) === sig && Date.now() - Number(t) < 10 * 60_000 && Number(req.body.answer) === Number(a) * Number(b)
    if (!ok) { gateTries.set(ip, [...tries, Date.now()]); return res.status(403).send(askGrownUp(req, tries.length >= 4 ? 'Too many tries. Wait a minute' : 'That’s not right', next)) }
    const until = Date.now() + 15 * 60_000
    const tok = `${until}.${sign('gu:' + until)}`
    res.append('Set-Cookie', `gu=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=900`)
    res.redirect(/^\/(?![\/\\])/.test(next) ? next : '/')
  })
  // Things only the version on your computer can do
  app.use((req, res, next) => {
    if (!CLOUD || !/^\/(add|bulk|import|folders|upload|phone|api\/cast)\b/.test(req.path)) return next()
    res.status(404).send(page('Not on the web', `<div class="grownup"><div class="grownup-face" aria-hidden="true">💻</div><h1>Only on your computer</h1>
    <p class="muted">The web version of Stream plays the free online libraries. Adding torrents and your own files, and casting to the TV, work in Stream on your computer.</p>
    <p><a class="btn primary" href="/discover">Discover free films</a></p></div>`))
  })
  app.use((req, res, next) => {
    if (!kidsMode() || grownUp(req) || req.cast || internal(req)) return next()
    if (req.method === 'GET' && !KIDS_GET_BLOCK.test(req.path)) return next()
    if (req.method === 'POST' && KIDS_POST_OK.test(req.path)) return next()
    const why = /^\/profiles/.test(req.path) ? 'Switching person needs a grown-up' : 'Only grown-ups can do that'
    if (req.method === 'GET' && wantsPage(req)) return res.status(403).send(askGrownUp(req, why, req.originalUrl))
    if (req.method === 'POST' && /^\/profiles/.test(req.path)) return res.status(403).send(askGrownUp(req, why, '/profiles'))
    if (req.method === 'POST' && /^\/item\/([^/]+)\//.test(req.path)) return res.status(403).send(askGrownUp(req, why, req.path.split('/').slice(0, 3).join('/')))
    res.status(403).send(req.accepts('html') ? askGrownUp(req, why, '/') : '')
  })
  app.use((req, res, next) => {
    if (!/^\/item\/[^/]+\/(view|play|start)\b/.test(req.path) || !timeUp()) return next()
    res.send(timeUpPage(req))
  })
  app.get('/kids/more', (req, res) => {
    const p = meProfile()
    if (!p.limit || (kidsMode() && !grownUp(req))) return res.redirect('/')
    const day = watchLog.dayKey()
    // 30 minutes more from now (or from the limit, if they're not over it yet)
    const base = Math.max(todaySecs(p.id), allowance(p))
    extraTime.set(p.id, { day, secs: base + 30 * 60 - p.limit * 60 })
    res.redirect(safeNext(String(req.query.next || '/')).replace(/^\/kids\/more.*/, '/'))
  })

  app.get('/profiles', (req, res) => {
    const next = safeNext(req.query.next)
    const edit = req.query.edit === '1'
    const cur = profileCookie(req)
    const tiles = profiles.map(p => edit
      ? `<a class="who" href="/profiles/${p.id}/edit">${avatar(p, true)}<span class="who-name">${esc(p.name)}</span><span class="muted small">Edit</span></a>`
      : `<form method="post" action="/profiles/pick">${csrfField}<input type="hidden" name="id" value="${p.id}"><input type="hidden" name="next" value="${esc(next)}">
       <button class="who${cur?.id === p.id ? ' on' : ''}">${avatar(p, true)}<span class="who-name">${esc(p.name)}</span>${p.kids ? `<span class="kids-tag">Kids · ${(p.age || 8) >= 16 ? '16+' : 'up to ' + (p.age || 8)}</span>` : ''}</button></form>`).join('')
    const add = profiles.length < MAX_PROFILES ? `<a class="who add" href="/profiles/new?next=${encodeURIComponent(next)}"><span class="avatar big add" aria-hidden="true">${ICON.plus}</span><span class="who-name">Add person</span></a>` : ''
    res.send(page('Who’s watching?', `<div class="profiles-page">
    <h1>${edit ? 'Edit people' : 'Who’s watching?'}</h1>
    <div class="who-grid">${tiles}${add}</div>
    <p class="muted small">${profiles.length < 2 && !edit ? 'Add a person to give them their own My List and Continue watching. The library is shared.' : 'Everyone has their own My List and Continue watching. The library is shared.'}</p>
    <div class="btns" style="justify-content:center">${edit ? `<a class="btn primary" href="/profiles?next=${encodeURIComponent(next)}">Done</a>` : `<a class="btn ghost" href="/profiles?edit=1&next=${encodeURIComponent(next)}">Edit people</a><a class="btn ghost" href="/stats">Stats</a>`}
    ${cur && !edit ? `<a class="btn ghost" href="${esc(next)}">Cancel</a>` : ''}</div></div>`, { bare: true, cls: 'center' }))
  })
  app.post('/profiles/pick', checkCsrf, (req, res) => {
    const p = profileById(String(req.body.id || ''))
    if (!p) return res.redirect('/profiles')
    setProfileCookie(res, p.id)
    res.redirect(safeNext(req.body.next))
  })

  app.get('/profiles/new', (req, res) => {
    if (profiles.length >= MAX_PROFILES) return res.redirect('/profiles')
    res.send(profileForm({ title: 'Add a person', action: '/profiles/new', next: safeNext(req.query.next) }))
  })
  app.post('/profiles/new', checkCsrf, (req, res) => {
    if (profiles.length >= MAX_PROFILES) return res.redirect('/profiles')
    const color = Math.abs(parseInt(req.body.color, 10) || 0) % COLORS.length
    const { name, error } = cleanName(req.body.name)
    if (error) return res.status(400).send(profileForm({ title: 'Add a person', action: '/profiles/new', p: { name: String(req.body.name || ''), color, ...profileFlags(req.body) }, error, next: safeNext(req.body.next) }))
    let id; do id = crypto.randomBytes(4).toString('hex'); while (profileById(id) || id === 'main')
    profiles.push({ id, name, color, ...profileFlags(req.body) })
    saveProfiles()
    // the person who added them carries on as themselves; the new person picks their tile
    if (!profileCookie(req)) setProfileCookie(res, profiles[0].id)
    res.redirect(`/profiles?next=${encodeURIComponent(safeNext(req.body.next))}`)
  })
  app.get('/profiles/:id/edit', (req, res) => {
    const p = profileById(req.params.id)
    if (!p) return res.redirect('/profiles?edit=1')
    const del = profiles.length > 1 ? `<details class="danger-zone"><summary>Remove ${esc(p.name)}</summary>
    <form method="post" action="/profiles/${p.id}/delete" onsubmit="return confirm('Remove ${esc(p.name).replace(/'/g, '&#39;')}? Their My List and Continue watching are deleted. The library stays.')">${csrfField}
    <p class="muted small">Deletes their My List and what they've watched. Nothing in the library is touched.</p><button class="ghost danger">Remove</button></form></details>` : ''
    res.send(profileForm({ title: 'Edit person', action: `/profiles/${p.id}/edit`, p, next: '/profiles?edit=1', del }))
  })
  app.post('/profiles/:id/edit', checkCsrf, (req, res) => {
    const p = profileById(req.params.id)
    if (!p) return res.redirect('/profiles?edit=1')
    const color = Math.abs(parseInt(req.body.color, 10) || 0) % COLORS.length
    const { name, error } = cleanName(req.body.name, p.id)
    if (error) return res.status(400).send(profileForm({ title: 'Edit person', action: `/profiles/${p.id}/edit`, p: { name: String(req.body.name || ''), color, ...profileFlags(req.body) }, error, next: '/profiles?edit=1' }))
    for (const k of ['kids', 'adult', 'limit', 'age']) delete p[k]
    Object.assign(p, { name, color }, profileFlags(req.body))
    recCache.delete(p.id)
    saveProfiles()
    res.redirect('/profiles?edit=1')
  })
  app.post('/profiles/:id/delete', checkCsrf, (req, res) => {
    const p = profileById(req.params.id)
    if (!p || profiles.length < 2) return res.redirect('/profiles?edit=1')
    setProfiles(profiles.filter(x => x !== p))
    saveProfiles()
    stores.delete(p.id)
    watchLog.forget(p.id)
    if (p.id === 'main') { writeProfileFile('main', 'progress', {}); writeProfileFile('main', 'watchlist', []); fs.rmSync(profileFile('main', 'history'), { force: true }) } else fs.rmSync(path.join(DATA, 'profiles', p.id), { recursive: true, force: true })
    res.redirect('/profiles?edit=1')
  })
}
