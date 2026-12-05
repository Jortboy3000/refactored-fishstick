// Outside catalogs you can browse and play from the Discover tab.
// Each source has:
//   search(q)  -> [result]   (q empty = popular / featured)
//   details(rid) -> item     (title, type, poster, description, files[{ name, url, size }])
// A result is { src, rid, title, type, poster, sub }.
import { XMLParser } from 'fast-xml-parser'

const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; Stream/1.0; personal media app)' }
const LIMIT = 40

async function getJson (url, timeout = 15_000) {
  const r = await fetch(url, { headers: { ...UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeout) })
  if (r.status === 429) throw new Error('busy right now (rate limited), try again later')
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`)
  return r.json()
}
async function getText (url, timeout = 20_000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeout) })
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`)
  return r.text()
}
const strip = s => String(Array.isArray(s) ? s.join(' ') : s ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim()
const first = v => (Array.isArray(v) ? v[0] : v)
const extOf = (url, fallback) => { const m = /\.([a-z0-9]{2,5})(?:$|\?)/i.exec(new URL(url).pathname); return m ? m[1].toLowerCase() : fallback }
const safeName = s => String(s || 'file').replace(/[\\/:*?"<>|\0]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150) || 'file'

// ------------------------------------------------------------------ Internet Archive
const IA = 'https://archive.org'
const iaCover = id => `${IA}/services/img/${encodeURIComponent(id)}`

// Marks adult material, so it's only shown to people who chose to see it
export const ADULT_WORDS = /\b(porn\w*|xxx|softcore|hard ?core sex|erotica|erotic|eroticism|nudity|nude|nudes|nudist|naturist|nsfw|stag films?|sexploitation|smut|playboy|penthouse|hentai|fetish|bdsm|adult films?|adult movies?|x-rated)\b/i
const RIP_RE = /\b(dvd ?rip|br ?rip|web ?rip|web-?dl|hd ?rip|bluray|x26[45]|h\.?26[45]|xvid|hevc|720p|1080p|2160p|hdtv|camrip|hdcam|yify|rarbg)\b/i

function iaSource ({ key, name, blurb, type, filter, sort = 'downloads desc', pool = LIMIT, alwaysSort = false }) {
  return {
    key, name, blurb, type,
    async search (q) {
      const ask = (query, rows, sorted) => getJson(`${IA}/advancedsearch.php?q=${encodeURIComponent(query + ' AND NOT mediatype:collection')}` +
        '&fl[]=identifier&fl[]=title&fl[]=year&fl[]=creator&fl[]=subject&rows=' + rows + '&output=json' +
        (sorted ? `&sort[]=${encodeURIComponent(sort)}` : '')).then(d => d.response.docs)
      // A search looks at titles first (the Archive's own ranking lets descriptions swamp them:
      // "bonanza" found council meetings before Bonanza), then everything else
      const words = q.replace(/[^\p{L}\p{N}\s'-]+/gu, ' ').trim()
      const [titled, rest] = await Promise.all([
        q && words ? ask(`title:(${words}) AND ${filter}`, Math.max(LIMIT, pool / 2), true).catch(() => []) : [],
        ask(q ? `(${q}) AND ${filter}` : filter, q ? Math.max(LIMIT, pool / 2) : pool, !q || alwaysSort)
      ])
      const seen = new Set()
      const docs = [...titled, ...rest].filter(x => !seen.has(x.identifier) && seen.add(x.identifier))
      // Skip re-uploads of commercial releases (they get taken down and aren't what these shelves are for)
      return docs.filter(x => !RIP_RE.test(`${first(x.title)} ${x.identifier}`)).map(x => ({
        src: key, rid: x.identifier, title: strip(first(x.title)) || x.identifier, type,
        poster: iaCover(x.identifier), sub: [x.year, strip(first(x.creator))].filter(Boolean).join(' · '),
        // uploads nobody checks: "sex" in the name or tags is enough to keep it to people who chose adult titles
        ...((t => ADULT_WORDS.test(t) || /\bsex\w*/i.test(t))(`${first(x.title)} ${[].concat(x.subject || []).join(' ')}`) ? { adult: true } : {})
      }))
    },
    details: id => iaDetails(id, type)
  }
}

// Pick the best playable copy of each file. The Archive makes several versions
// (e.g. .mpeg original + .mp4 + _512kb.mp4); keep one per original.
const VIDEO_PREF = ['h.264', 'h.264 IA', 'MPEG4', 'HiRes MPEG4', '512Kb MPEG4', 'Ogg Video']
const AUDIO_PREF = ['VBR MP3', 'MP3', '128Kbps MP3', '64Kbps MP3', 'Ogg Vorbis', 'Flac', '24bit Flac']
const BOOK_PREF = ['EPUB', 'Text PDF', 'Image Container PDF', 'Additional Text PDF', 'DjVuTXT']

async function iaDetails (id, type) {
  const d = await getJson(`${IA}/metadata/${encodeURIComponent(id)}`)
  if (!d.metadata) throw new Error('This item is no longer available on the Internet Archive')
  if (d.is_dark) throw new Error('This item has been taken down from the Internet Archive')
  const m = d.metadata
  const kind = type || ({ movies: 'video', audio: 'audio', etree: 'audio', texts: 'book' })[m.mediatype] || 'other'
  const pref = kind === 'video' ? VIDEO_PREF : kind === 'audio' ? AUDIO_PREF : BOOK_PREF
  const groups = new Map()
  for (const f of d.files || []) {
    if (f.private === 'true' || f.private === true) continue // lending-only copies can't be streamed
    const rank = pref.indexOf(f.format)
    const isSub = /\.(srt|vtt)$/i.test(f.name) && !/asr/i.test(f.name)
    if (rank < 0 && !isSub) continue
    const base = (f.source === 'derivative' && f.original ? f.original : f.name)
    const group = isSub ? f.name : base.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/(_512kb|_256kb|_64kb|_vbr|\.ia)$/i, '').toLowerCase()
    const prev = groups.get(group)
    if (!prev || (rank >= 0 && rank < prev.rank)) groups.set(group, { f, rank: isSub ? 99 : rank })
  }
  let files = [...groups.values()].map(({ f }) => ({
    name: safeName(f.name.split('/').pop()),
    url: `${IA}/download/${encodeURIComponent(id)}/${f.name.split('/').map(encodeURIComponent).join('/')}`,
    size: Number(f.size) || 0
  }))
  // Books: one EPUB or PDF is enough
  if (kind === 'book') {
    const best = BOOK_PREF.map(fmt => [...groups.values()].find(g => g.f.format === fmt)).find(Boolean)
    files = best ? files.filter(x => x.name === safeName(best.f.name.split('/').pop())) : []
  }
  return {
    title: strip(first(m.title)) || id, type: kind, poster: iaCover(id),
    description: strip(m.description).slice(0, 1500), license: m.licenseurl || '',
    year: m.year || m.date || '', creator: strip(first(m.creator)), files,
    link: `${IA}/details/${encodeURIComponent(id)}`
  }
}

// ------------------------------------------------------------------ Project Gutenberg (falls back to the Archive's copy)
const gutenberg = {
  key: 'gutenberg', name: 'Project Gutenberg', blurb: '75,000+ free classic ebooks', type: 'book',
  async search (q) {
    try {
      const d = await getJson(`https://gutendex.com/books/?${q ? 'search=' + encodeURIComponent(q) : 'sort=popular'}`, 20_000)
      return d.results.slice(0, LIMIT).map(b => ({
        src: 'gutenberg', rid: String(b.id), title: b.title, type: 'book',
        poster: b.formats['image/jpeg'] || '', sub: b.authors.map(a => a.name).join(', ')
      }))
    } catch {
      // Gutendex is down: use the Archive's mirror of Gutenberg instead
      return (await iaGutenberg.search(q)).map(r => ({ ...r, src: 'ia-gutenberg' }))
    }
  },
  async details (id) {
    const b = await getJson(`https://gutendex.com/books/${encodeURIComponent(id)}`, 30_000)
    const f = b.formats
    const url = f['application/epub+zip'] || f['text/plain; charset=utf-8'] || f['text/plain; charset=us-ascii'] || f['text/plain']
    if (!url) throw new Error('No readable format for this book')
    const ext = f['application/epub+zip'] ? 'epub' : 'txt'
    return {
      title: b.title, type: 'book', poster: f['image/jpeg'] || '', description: (b.summaries || []).join(' ').slice(0, 1500),
      creator: b.authors.map(a => a.name).join(', '), license: 'Public domain in the USA',
      files: [{ name: safeName(b.title) + '.' + ext, url, size: 0 }], link: `https://www.gutenberg.org/ebooks/${id}`
    }
  }
}
const iaGutenberg = iaSource({ key: 'ia-gutenberg', name: 'Gutenberg (Archive copy)', blurb: '', type: 'book', filter: 'collection:gutenberg' })

// ------------------------------------------------------------------ PeerTube (every instance, via SepiaSearch)
const peertube = {
  key: 'peertube', name: 'PeerTube', blurb: 'Videos from hundreds of independent PeerTube servers', type: 'video',
  async search (q, categories = []) {
    const d = await getJson(`https://sepiasearch.org/api/v1/search/videos?count=${LIMIT}&nsfw=false&isLive=false` +
      categories.map(c => '&categoryOneOf=' + c).join('') + (q ? '&search=' + encodeURIComponent(q) : '&sort=-views'))
    return d.data.map(v => ({
      src: 'peertube', rid: `${v.account.host}~${v.uuid}`, title: v.name, type: 'video',
      poster: v.thumbnailUrl || v.previewUrl || '', sub: [v.channel?.displayName, v.account.host].filter(Boolean).join(' · ')
    }))
  },
  async details (rid) {
    const [host, uuid] = rid.split('~')
    if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error('Bad PeerTube address')
    const v = await getJson(`https://${host}/api/v1/videos/${encodeURIComponent(uuid)}`)
    // Plain MP4 files: "files" (web videos) or inside the HLS playlist; prefer the highest up to 1080p
    const all = [...(v.files || []), ...((v.streamingPlaylists || []).flatMap(p => p.files || []))]
      .filter(f => f.fileUrl && /\.mp4(\?|$)/.test(f.fileUrl))
      .sort((a, b) => (b.resolution?.id || 0) - (a.resolution?.id || 0))
    const pick = all.find(f => (f.resolution?.id || 0) <= 1080) || all[0]
    if (!pick) throw new Error('This video has no downloadable file (the server only allows streaming in its own player)')
    return {
      title: v.name, type: 'video', poster: v.previewPath ? `https://${host}${v.previewPath}` : '',
      description: strip(v.description).slice(0, 1500), creator: v.channel?.displayName || v.account?.displayName || '',
      license: v.licence?.label || '', files: [{ name: safeName(v.name) + '.mp4', url: pick.fileUrl, size: pick.size || 0 }],
      link: v.url || `https://${host}/w/${uuid}`
    }
  }
}

// ------------------------------------------------------------------ Podcasts (Apple's directory + the show's own feed)
const podcasts = {
  key: 'podcasts', name: 'Podcasts', blurb: 'Millions of shows from the Apple Podcasts directory', type: 'audio',
  async search (q) {
    const url = `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=${LIMIT}&term=${encodeURIComponent(q || 'podcast')}`
    // Apple sometimes refuses a burst of requests; one retry after a pause usually works
    const d = await getJson(url).catch(() => new Promise(r => setTimeout(r, 1500)).then(() => getJson(url)))
    return d.results.filter(p => p.feedUrl).map(p => ({
      src: 'podcasts', rid: String(p.collectionId), title: p.collectionName, type: 'audio',
      poster: p.artworkUrl600 || p.artworkUrl100 || '', sub: p.artistName
    }))
  },
  async details (id) {
    const d = await getJson(`https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}`)
    const p = d.results?.[0]
    if (!p?.feedUrl) throw new Error('This podcast has no public feed')
    const feed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@' }).parse(await getText(p.feedUrl))
    const ch = feed?.rss?.channel || {}
    const items = [].concat(ch.item || []).filter(i => i.enclosure?.['@url']).slice(0, 300)
    // Newest first. The 3-digit prefix keeps that order when the app sorts by name.
    const files = items.map((i, n) => {
      const url = i.enclosure['@url']
      const ext = extOf(url, /video/.test(i.enclosure['@type'] || '') ? 'mp4' : 'mp3')
      return { name: `${String(n + 1).padStart(3, '0')} ${safeName(strip(i.title) || 'Episode ' + (n + 1))}.${ext}`, url, size: Number(i.enclosure['@length']) || 0 }
    })
    return {
      title: p.collectionName, type: 'audio', poster: p.artworkUrl600 || '', creator: p.artistName,
      description: strip(ch.description || ch['itunes:summary']).slice(0, 1500), files, link: p.collectionViewUrl || p.feedUrl
    }
  }
}

// ------------------------------------------------------------------ Live radio
const RADIO = 'https://all.api.radio-browser.info'
const radioResult = s => ({
  src: 'radio', rid: s.stationuuid, title: s.name.trim(), type: 'audio', poster: /^https:/.test(s.favicon) ? s.favicon : '',
  sub: [s.country, (s.tags || '').split(',').slice(0, 2).join(', ')].filter(Boolean).join(' · ')
})
const radio = {
  key: 'radio', name: 'Live radio', blurb: '50,000+ internet radio stations worldwide', type: 'audio',
  async search (q) {
    const d = await getJson(q
      ? `${RADIO}/json/stations/search?name=${encodeURIComponent(q)}&limit=${LIMIT}&hidebroken=true&order=clickcount&reverse=true`
      : `${RADIO}/json/stations/topclick/${LIMIT}?hidebroken=true`)
    return d.map(radioResult)
  },
  async details (id) {
    const [s] = await getJson(`${RADIO}/json/stations/byuuid/${encodeURIComponent(id)}`)
    if (!s) throw new Error('Station not found')
    const ext = ({ MP3: 'mp3', AAC: 'aac', 'AAC+': 'aac', OGG: 'ogg', OPUS: 'opus' })[(s.codec || '').toUpperCase()] || 'mp3'
    return {
      title: s.name.trim(), type: 'audio', poster: /^https:/.test(s.favicon) ? s.favicon : '', live: true,
      description: [s.country, s.language, s.tags].filter(Boolean).join(' · '),
      files: [{ name: `Live ${s.bitrate ? s.bitrate + ' kbps' : ''}.${ext}`, url: s.url_resolved || s.url, size: 0 }], link: s.homepage || ''
    }
  }
}

// ------------------------------------------------------------------ Openverse (Creative Commons audio)
const openverse = {
  key: 'openverse', name: 'Openverse', blurb: 'Creative Commons music and sounds', type: 'audio',
  async search (q) {
    let d
    try { d = await getJson(`https://api.openverse.org/v1/audio/?page_size=${LIMIT}&q=${encodeURIComponent(q || 'music')}`) } catch (e) {
      throw new Error(/401|rate/.test(e.message) ? 'Openverse is limiting anonymous use right now. Try again later.' : e.message)
    }
    return d.results.map(a => ({ src: 'openverse', rid: a.id, title: a.title, type: 'audio', poster: a.thumbnail || '', sub: a.creator || '' }))
  },
  async details (id) {
    const a = await getJson(`https://api.openverse.org/v1/audio/${encodeURIComponent(id)}/`)
    return {
      title: a.title, type: 'audio', poster: a.thumbnail || '', creator: a.creator || '',
      license: `${(a.license || '').toUpperCase()} ${a.license_version || ''}`.trim(), description: a.attribution || '',
      files: [{ name: safeName(a.title) + '.' + extOf(a.url, 'mp3'), url: a.url, size: a.filesize || 0 }], link: a.foreign_landing_url || ''
    }
  }
}


// ------------------------------------------------------------------ NASA Image and Video Library
const nasa = {
  key: 'nasa', name: 'NASA', blurb: 'Launches, missions, documentaries and audio from NASA', type: 'video',
  async search (q) {
    const d = await getJson(`https://images-api.nasa.gov/search?media_type=video,audio&page_size=${LIMIT}&q=${encodeURIComponent(q || 'mission')}`)
    return d.collection.items.map(i => {
      const m = i.data[0]
      return {
        src: 'nasa', rid: m.nasa_id, title: m.title, type: m.media_type === 'audio' ? 'audio' : 'video',
        poster: i.links?.find(l => l.render === 'image' || /\.(jpe?g|png)$/i.test(l.href))?.href || '',
        sub: [String(m.date_created || '').slice(0, 4), m.center].filter(Boolean).join(' · ')
      }
    })
  },
  async details (id) {
    const [meta, assets] = await Promise.all([
      getJson(`https://images-api.nasa.gov/search?nasa_id=${encodeURIComponent(id)}`),
      getJson(`https://images-api.nasa.gov/asset/${encodeURIComponent(id)}`)
    ])
    const item = meta.collection.items[0]
    const m = item?.data?.[0] || {}
    const urls = assets.collection.items.map(a => a.href.replace(/^http:/, 'https:'))
    const isAudio = m.media_type === 'audio'
    // Prefer a medium-size MP4 (plays everywhere, starts fast), then large, then original
    const pick = isAudio
      ? urls.find(u => /~128k\.mp3$/i.test(u)) || urls.find(u => /\.(mp3|m4a|wav)$/i.test(u))
      : ['~medium.mp4', '~large.mp4', '~mobile.mp4', '~orig.mp4', '.mp4'].map(e => urls.find(u => u.toLowerCase().endsWith(e))).find(Boolean)
    if (!pick) throw new Error('No playable file for this NASA item')
    const subs = urls.filter(u => /\.(srt|vtt)$/i.test(u)).slice(0, 2)
    const base = safeName(m.title || id)
    return {
      title: m.title || id, type: isAudio ? 'audio' : 'video', creator: m.center || 'NASA', year: String(m.date_created || '').slice(0, 4),
      poster: item?.links?.[0]?.href || urls.find(u => /~(large|medium|thumb)\.jpg$/i.test(u)) || '',
      description: strip(m.description).slice(0, 1500), license: 'Public domain (NASA)',
      files: [{ name: `${base}.${extOf(pick, isAudio ? 'mp3' : 'mp4')}`, url: pick, size: 0 },
        ...subs.map(u => ({ name: `${base}.${extOf(u, 'srt')}`, url: u, size: 0 }))],
      link: `https://images.nasa.gov/details/${encodeURIComponent(id)}`
    }
  }
}

// ------------------------------------------------------------------ Wikimedia Commons
const COMMONS = 'https://commons.wikimedia.org/w/api.php?format=json&action=query'
function commonsSource ({ key, name, blurb, type, filetype, fallback }) {
  return {
    key, name, blurb, type,
    async search (q) {
      const d = await getJson(`${COMMONS}&generator=search&gsrnamespace=6&gsrlimit=${LIMIT}&gsrsearch=${encodeURIComponent(`filetype:${filetype} ${q || fallback}`)}&prop=imageinfo&iiprop=url|size|extmetadata&iiurlwidth=500`)
      return Object.values(d.query?.pages || {}).sort((a, b) => a.index - b.index).map(p => {
        const ii = p.imageinfo?.[0] || {}
        const meta = ii.extmetadata || {}
        return {
          src: key, rid: p.title, title: strip(meta.ObjectName?.value) || p.title.replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' '),
          type, poster: ii.thumburl || '', sub: [strip(meta.Artist?.value).slice(0, 40), meta.LicenseShortName?.value].filter(Boolean).join(' · ')
        }
      })
    },
    async details (title) {
      const d = await getJson(`${COMMONS}&titles=${encodeURIComponent(title)}&prop=imageinfo&iiprop=url|size|mime|extmetadata&iiurlwidth=800`)
      const p = Object.values(d.query?.pages || {})[0]
      const ii = p?.imageinfo?.[0]
      if (!ii) throw new Error('File not found on Wikimedia Commons')
      const meta = ii.extmetadata || {}
      const url = ii.url.split('?')[0]
      return {
        title: strip(meta.ObjectName?.value) || title.replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' '), type,
        poster: ii.thumburl || '', description: strip(meta.ImageDescription?.value).slice(0, 1500), creator: strip(meta.Artist?.value).slice(0, 100),
        license: meta.LicenseShortName?.value || '', year: strip(meta.DateTimeOriginal?.value).slice(0, 4),
        files: [{ name: safeName(title.replace(/^File:/, '')), url, size: ii.size || 0 }], link: ii.descriptionurl || ''
      }
    }
  }
}

// ------------------------------------------------------------------ Open Library (books readable via the Internet Archive)
const openlibrary = {
  key: 'openlibrary', name: 'Open Library', blurb: 'Millions of books, with free public copies read through the Internet Archive', type: 'book',
  async search (q) {
    const d = await getJson(`https://openlibrary.org/search.json?ebook_access=public&has_fulltext=true&limit=${LIMIT}&fields=key,title,author_name,first_publish_year,cover_i,ia` +
      `&q=${encodeURIComponent(q || 'subject:classics')}${q ? '' : '&sort=readinglog'}`, 25_000)
    return d.docs.filter(b => b.ia?.length).map(b => ({
      src: 'openlibrary', rid: JSON.stringify({ k: b.key, ia: b.ia.filter(x => !/librivox/i.test(x)).slice(0, 12) }),
      title: b.title, type: 'book', poster: b.cover_i ? `https://covers.openlibrary.org/b/id/${b.cover_i}-L.jpg` : '',
      sub: [(b.author_name || []).slice(0, 2).join(', '), b.first_publish_year].filter(Boolean).join(' · ')
    }))
  },
  async details (rid) {
    const { k, ia } = JSON.parse(rid)
    // Several scans exist; use the first with a freely readable EPUB/PDF (old Gutenberg mirrors only have plain text, so try them last)
    const order = [...ia.filter(x => !/gut$/i.test(x)), ...ia.filter(x => /gut$/i.test(x))]
    let lastErr
    for (const id of order.slice(0, 8)) {
      try {
        const d = await iaDetails(id, 'book')
        if (d.files.length) return { ...d, link: `https://openlibrary.org${k}` }
      } catch (e) { lastErr = e }
    }
    throw new Error(lastErr ? lastErr.message : 'No free copy of this book can be streamed (the others are lending-only)')
  }
}

// ------------------------------------------------------------------ Library of Congress
function locSource ({ key, name, blurb, type, path, format }) {
  const media = r => r.video || r.audio || r.media || ''
  return {
    key, name, blurb, type,
    async search (q) {
      const d = await getJson(`https://www.loc.gov/${path}/?fo=json&at=results&c=${LIMIT}&fa=online-format:${format}${q ? '&q=' + encodeURIComponent(q) : ''}`, 30_000)
      return (d.results || []).filter(r => (r.resources || []).some(media)).map(r => ({
        src: key, rid: r.id.replace(/^https?:\/\/www\.loc\.gov/, ''), title: strip(r.title), type,
        poster: [].concat(r.image_url || [])[0]?.replace(/^\/\//, 'https://') || '',
        sub: strip([].concat(r.date || [])[0] || [].concat(r.contributor || [])[0] || '')
      }))
    },
    async details (p) {
      if (!/^\/(item|resource)\//.test(p)) throw new Error('Bad Library of Congress address')
      const d = await getJson(`https://www.loc.gov${p}?fo=json`, 30_000)
      const it = d.item || {}
      const res = (d.resources || []).filter(media)
      if (!res.length) throw new Error('This item has no playable media')
      const title = strip(it.title || d.title) || 'Untitled'
      return {
        title, type, poster: res.find(r => r.image)?.image || [].concat(it.image_url || [])[0] || '',
        description: strip([].concat(it.summary || it.description || [])[0]).slice(0, 1500),
        creator: strip([].concat(it.contributor_names || it.contributors || [])[0] || ''), year: strip(it.date || '').slice(0, 4),
        license: strip([].concat(it.rights_advisory || [])[0] || '').slice(0, 60),
        files: res.slice(0, 50).map((r, n) => {
          const url = media(r)
          return { name: `${res.length > 1 ? String(n + 1).padStart(3, '0') + ' ' : ''}${safeName(title)}.${extOf(url, type === 'video' ? 'mp4' : 'mp3')}`, url, size: 0 }
        }),
        link: `https://www.loc.gov${p}`
      }
    }
  }
}

// ------------------------------------------------------------------ SomaFM (curated, listener-supported radio)
const somafm = {
  key: 'somafm', name: 'SomaFM', blurb: 'Dozens of ad-free, hand-curated radio channels', type: 'audio',
  _channels: null,
  async channels () {
    if (!this._channels || Date.now() - this._channels.at > 3600_000) this._channels = { at: Date.now(), list: (await getJson('https://somafm.com/channels.json')).channels }
    return this._channels.list
  },
  async search (q) {
    const needle = (q || '').toLowerCase()
    return (await this.channels())
      .filter(c => !needle || `${c.title} ${c.description} ${c.genre}`.toLowerCase().includes(needle))
      .sort((a, b) => (Number(b.listeners) || 0) - (Number(a.listeners) || 0))
      .map(c => ({ src: 'somafm', rid: c.id, title: c.title, type: 'audio', poster: c.xlimage || c.largeimage || c.image, sub: `${c.genre.replace(/\|/g, ', ')} · ${c.listeners} listening` }))
  },
  async details (id) {
    const c = (await this.channels()).find(x => x.id === id)
    if (!c) throw new Error('Channel not found')
    return {
      title: c.title, type: 'audio', live: true, poster: c.xlimage || c.largeimage || c.image, description: c.description,
      creator: c.dj ? 'DJ ' + c.dj : 'SomaFM', files: [{ name: 'Live 128 kbps.mp3', url: `https://ice1.somafm.com/${encodeURIComponent(id)}-128-mp3`, size: 0 }],
      link: `https://somafm.com/${encodeURIComponent(id)}/`
    }
  }
}

// ------------------------------------------------------------------ Audius (artists upload and share their music free)
const AUDIUS = 'https://api.audius.co/v1'
const audiusArt = a => a?.['480x480'] || a?.['1000x1000'] || a?.['150x150'] || ''
const audius = {
  key: 'audius', name: 'Audius', blurb: 'Music shared free by independent artists', type: 'audio',
  async search (q) {
    const d = await getJson(q ? `${AUDIUS}/tracks/search?query=${encodeURIComponent(q)}&limit=${LIMIT}&app_name=StreamApp` : `${AUDIUS}/tracks/trending?limit=${LIMIT}&app_name=StreamApp`)
    return (d.data || []).filter(t => t.is_streamable !== false).map(t => ({
      src: 'audius', rid: t.id, title: t.title, type: 'audio', poster: audiusArt(t.artwork), sub: [t.user?.name, t.genre].filter(Boolean).join(' · ')
    }))
  },
  async details (id) {
    const { data: t } = await getJson(`${AUDIUS}/tracks/${encodeURIComponent(id)}?app_name=StreamApp`)
    return {
      title: t.title, type: 'audio', poster: audiusArt(t.artwork), creator: t.user?.name || '', description: strip(t.description).slice(0, 1500),
      year: String(t.release_date || '').slice(0, 4), license: t.license || '',
      files: [{ name: safeName(t.title) + '.mp3', url: `${AUDIUS}/tracks/${encodeURIComponent(id)}/stream?app_name=StreamApp`, size: 0 }],
      link: t.permalink ? `https://audius.co${t.permalink}` : ''
    }
  }
}

// ------------------------------------------------------------------ ccMixter (Creative Commons remixes and instrumentals)
const ccmixter = {
  key: 'ccmixter', name: 'ccMixter', blurb: 'Creative Commons music, remixes and instrumentals', type: 'audio',
  async search (q) {
    const d = await getJson(`https://ccmixter.org/api/query?f=json&limit=${LIMIT}&${q ? 'search=' + encodeURIComponent(q) : 'sort=rank'}`)
    return d.map(t => ({ src: 'ccmixter', rid: String(t.upload_id), title: t.upload_name, type: 'audio', poster: '', sub: [t.user_real_name || t.user_name, t.license_name].filter(Boolean).join(' · ') }))
  },
  async details (id) {
    const [t] = await getJson(`https://ccmixter.org/api/query?f=json&ids=${encodeURIComponent(id)}`)
    if (!t) throw new Error('Track not found')
    const files = (t.files || []).filter(f => /audio/.test(f.file_format_info?.mime_type || '') || /\.(mp3|ogg|flac)$/i.test(f.download_url))
    return {
      title: t.upload_name, type: 'audio', poster: '', creator: t.user_real_name || t.user_name, license: t.license_name || '',
      description: strip(t.upload_description_plain || t.upload_description).slice(0, 1500), year: String(t.upload_date || '').slice(-4),
      files: files.slice(0, 1).map(f => ({ name: safeName(t.upload_name) + '.' + extOf(f.download_url, 'mp3'), url: f.download_url, size: Number(f.file_rawsize) || 0 })),
      link: t.file_page_url || ''
    }
  }
}

// ------------------------------------------------------------------ the list, in the order shown
export const SOURCES = [
  iaSource({ key: 'ia-films', name: 'Archive films', blurb: 'Feature films, cartoons, newsreels and more from the Internet Archive', type: 'video', filter: 'mediatype:movies AND (collection:feature_films OR collection:classic_cartoons OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films)', pool: 200 }),
  iaSource({ key: 'ia-tv', name: 'Archive TV & video', blurb: 'Classic TV, documentaries and everything else on the Internet Archive', type: 'video', filter: 'mediatype:movies AND collection:(classic_tv OR prelinger OR documentaries OR newsandpublicaffairs OR classic_tv_commercials)', pool: 200 }),
  iaSource({ key: 'ia-silent', name: 'Silent films', blurb: 'Chaplin, Keaton, Lloyd and the silent era', type: 'video', filter: 'mediatype:movies AND collection:silent_films', pool: 200 }),
  nasa,
  commonsSource({ key: 'commons-video', name: 'Wikimedia video', blurb: 'Public-domain and Creative Commons video from Wikimedia Commons', type: 'video', filetype: 'video', fallback: 'documentary' }),
  locSource({ key: 'loc-films', name: 'Library of Congress films', blurb: 'Early cinema, newsreels and oral histories', type: 'video', path: 'film-and-videos', format: 'video' }),
  peertube,
  iaSource({ key: 'ia-music', name: 'Archive music & concerts', blurb: 'Live concerts, old records and netlabel music from the Internet Archive', type: 'audio', filter: 'mediatype:audio AND collection:(etree OR georgeblood OR 78rpm OR netlabels)' }),
  audius,
  ccmixter,
  locSource({ key: 'loc-audio', name: 'Library of Congress audio', blurb: 'Historic recordings, including the National Jukebox (1900–1925)', type: 'audio', path: 'audio', format: 'audio' }),
  commonsSource({ key: 'commons-audio', name: 'Wikimedia audio', blurb: 'Recordings, speeches and music from Wikimedia Commons', type: 'audio', filetype: 'audio', fallback: 'music' }),
  radio,
  somafm,
  podcasts,
  iaSource({ key: 'ia-otr', name: 'Old-time radio', blurb: 'Radio dramas, comedies and mysteries from the 1930s–50s', type: 'audio', filter: 'collection:oldtimeradio' }),
  iaSource({ key: 'librivox', name: 'LibriVox audiobooks', blurb: 'Free public-domain audiobooks read by volunteers', type: 'audio', filter: 'collection:librivoxaudio' }),
  gutenberg,
  openlibrary,
  iaSource({ key: 'ia-books', name: 'Archive books', blurb: 'Millions of scanned books and texts from the Internet Archive', type: 'book', filter: 'mediatype:texts AND format:EPUB AND collection:(americana OR toronto OR gutenberg OR internetarchivebooks)' }),
  openverse,
  iaGutenberg,
  // All video on the Internet Archive: series pages and "Fill the gaps" look here for missing episodes
  iaSource({ key: 'ia-video', name: 'Internet Archive', blurb: '', type: 'video', filter: 'mediatype:movies' })
]
export const SOURCE = Object.fromEntries(SOURCES.map(s => [s.key, s]))
export const VISIBLE = SOURCES.filter(s => s.key !== 'ia-gutenberg' && s.key !== 'ia-video')

// ------------------------------------------------------------------ genres
// IMDb's genre names. Each is searched on the Internet Archive by subject tags and collections, plus
// PeerTube categories and a few sources that fit (NASA for documentaries). Adult is only offered
// to people who switched it on; every other genre leaves adult material out.
const NOT_ADULT = ' AND NOT subject:(porn OR pornography OR erotica OR erotic OR softcore OR sexploitation OR nudity OR nude OR xxx OR "adult film" OR burlesque OR striptease)'
export const GENRES = [
  { key: 'Documentary', label: 'Documentaries', blurb: 'Real stories: history, science, nature, space and people', ia: 'subject:(documentary OR documentaries) OR collection:(documentaries)', pt: [13, 15], more: ['nasa'] },
  { key: 'Action', ia: 'subject:(action)' },
  { key: 'Adventure', ia: 'subject:(adventure OR swashbuckler)' },
  { key: 'Animation', ia: 'subject:(animation OR animated OR cartoon OR cartoons OR anime) OR collection:(classic_cartoons)' },
  { key: 'Biography', ia: 'subject:(biography OR biographical OR biopic)' },
  { key: 'Comedy', ia: 'subject:(comedy OR comedies OR slapstick) OR collection:(comedy_films)', pt: [9] },
  { key: 'Crime', ia: 'subject:(crime OR gangster OR gangsters OR detective)' },
  { key: 'Drama', ia: 'subject:(drama)' },
  { key: 'Family', label: 'Family & kids', ia: 'subject:("family film" OR "family films" OR "children\'s film" OR "children\'s films" OR "family movie" OR "kids movie")', pt: [17] },
  { key: 'Fantasy', ia: 'subject:(fantasy OR fairy tale)' },
  { key: 'Film-Noir', label: 'Film noir', ia: 'subject:("film noir" OR noir) OR collection:(film_noir)' },
  { key: 'History', ia: 'subject:(history OR historical)' },
  { key: 'Horror', ia: 'subject:(horror) OR collection:(sci-fi_horror)' },
  { key: 'Music', ia: 'subject:(concert OR concerts OR "music video" OR "music documentary")', pt: [1] },
  { key: 'Musical', label: 'Musicals', ia: 'subject:(musical OR musicals)' },
  { key: 'Mystery', ia: 'subject:(mystery OR whodunit)' },
  { key: 'Romance', ia: 'subject:(romance OR romantic)' },
  { key: 'Sci-Fi', label: 'Sci-fi', ia: 'subject:("science fiction" OR sci-fi OR scifi)' },
  { key: 'Sport', ia: 'subject:(sport OR sports)', pt: [5] },
  { key: 'Thriller', ia: 'subject:(thriller OR suspense)' },
  { key: 'War', ia: 'subject:(war OR "world war" OR wwii)' },
  { key: 'Western', label: 'Westerns', ia: 'subject:(western OR westerns OR cowboy)' },
  { key: 'News', ia: 'collection:(newsandpublicaffairs) OR subject:(newsreel OR newsreels OR news)', pt: [11] },
  { key: 'Adult', blurb: 'Vintage adult films, erotica and burlesque from the Internet Archive', adult: true, ia: 'subject:(erotica OR erotic OR softcore OR sexploitation OR "stag film" OR "stag films" OR "adult film" OR burlesque OR striptease OR pinup)' }
].map(g => ({ label: g.key, blurb: '', ...g }))
// Clips that aren't the thing itself
const NOT_A_FILM = /\b(trailers?|teasers?|sample \d*|samples|gameplay|let'?s play|bloopers?|promo|tv spots?|commercials?|bumpers?|ytp|youtube poop|60fps|reupload|unboxing|exploring)\b|^sample\b/i
export const GENRE = Object.fromEntries(GENRES.map(g => [g.key, g]))

// A source-like object for one genre (search(q) -> results), so it's cached like the others
const genreSources = new Map()
export function genreSource (g) {
  if (genreSources.has(g.key)) return genreSources.get(g.key)
  const ia = iaSource({ key: 'ia-films', name: g.label, blurb: '', type: 'video', filter: `mediatype:movies AND (${g.ia})${g.adult ? '' : NOT_ADULT}`, pool: 200, alwaysSort: true })
  const src = {
    key: 'genre-' + g.key, name: g.label, blurb: g.blurb, type: 'video', genre: g.key,
    async search (q) {
      const jobs = [ia.search(q)]
      if (g.pt && !g.adult) jobs.push(peertube.search(q, g.pt))
      for (const k of g.more || []) if (SOURCE[k]) jobs.push(SOURCE[k].search(q))
      const got = await Promise.allSettled(jobs)
      if (got.every(r => r.status === 'rejected')) throw got[0].reason
      const seen = new Set()
      return got.flatMap(r => r.status === 'fulfilled' ? r.value : [])
        .filter(x => !seen.has(x.src + '|' + x.rid) && seen.add(x.src + '|' + x.rid) && !NOT_A_FILM.test(x.title))
        .map(x => g.adult ? { ...x, adult: true } : x)
    }
  }
  genreSources.set(g.key, src)
  return src
}
