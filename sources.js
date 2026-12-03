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

function iaSource ({ key, name, blurb, type, filter, sort = 'downloads desc' }) {
  return {
    key, name, blurb, type,
    async search (q) {
      const query = q ? `(${q}) AND ${filter}` : filter
      const url = `${IA}/advancedsearch.php?q=${encodeURIComponent(query + ' AND NOT mediatype:collection')}` +
        '&fl[]=identifier&fl[]=title&fl[]=year&fl[]=creator&rows=' + LIMIT + '&output=json' +
        (q ? '' : `&sort[]=${encodeURIComponent(sort)}`)
      const d = await getJson(url)
      return d.response.docs.map(x => ({
        src: key, rid: x.identifier, title: strip(first(x.title)) || x.identifier, type,
        poster: iaCover(x.identifier), sub: [x.year, strip(first(x.creator))].filter(Boolean).join(' · ')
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
  async search (q) {
    const d = await getJson(`https://sepiasearch.org/api/v1/search/videos?count=${LIMIT}&nsfw=false&isLive=false` +
      (q ? '&search=' + encodeURIComponent(q) : '&sort=-views'))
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

// ------------------------------------------------------------------ the list, in the order shown
export const SOURCES = [
  iaSource({ key: 'ia-films', name: 'Archive films', blurb: 'Feature films, cartoons, newsreels and more from the Internet Archive', type: 'video', filter: 'mediatype:movies AND (collection:feature_films OR collection:classic_cartoons OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films)', sort: 'week desc' }),
  iaSource({ key: 'ia-tv', name: 'Archive TV & video', blurb: 'Classic TV, documentaries and everything else on the Internet Archive', type: 'video', filter: 'mediatype:movies AND collection:(classic_tv OR prelinger OR documentaries OR newsandpublicaffairs OR classic_tv_commercials)' }),
  peertube,
  iaSource({ key: 'ia-music', name: 'Archive music & concerts', blurb: 'Live concerts, old records and netlabel music from the Internet Archive', type: 'audio', filter: 'mediatype:audio AND collection:(etree OR georgeblood OR 78rpm OR netlabels)' }),
  radio,
  podcasts,
  iaSource({ key: 'librivox', name: 'LibriVox audiobooks', blurb: 'Free public-domain audiobooks read by volunteers', type: 'audio', filter: 'collection:librivoxaudio' }),
  gutenberg,
  iaSource({ key: 'ia-books', name: 'Archive books', blurb: 'Millions of scanned books and texts from the Internet Archive', type: 'book', filter: 'mediatype:texts AND format:EPUB AND collection:(americana OR toronto OR gutenberg OR internetarchivebooks)' }),
  openverse,
  iaGutenberg
]
export const SOURCE = Object.fromEntries(SOURCES.map(s => [s.key, s]))
export const VISIBLE = SOURCES.filter(s => s.key !== 'ia-gutenberg')
