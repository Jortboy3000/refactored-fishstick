// Online sources often have every episode of a show as its own upload ("Bonanza - The Trail Gang",
// "Bonanza - Bitter Water", "The Dick Van Dyke Show #31: Never Name a Duck"). This puts those
// together as one show, so Discover shows one card for Bonanza instead of twenty.
import { parseEp } from './episodes.js'

// The show's name in an episode's title. Only clear episode-style titles count: a dash between
// show and episode, a number sign, S01E02, Season 2, or the show's name in quotes.
const SHOW_PATTERNS = [
  /^''\s*(.+?)\s*''/, /^"\s*(.+?)\s*"/, /^“\s*(.+?)\s*”/,
  /^(.+?)\s*#\s?\d{1,4}\b/,
  /^(.+?)[\s._-]+s\d{1,2}[\s._-]?e\d{1,3}\b/i,
  /^(.+?)[\s._-]+\d{1,2}x\d{2,3}\b/,
  /^(.+?)\s*[-–—:,]?\s*\b(?:season|series)\s*\d/i,
  /^(.+?)\s+[-–—]\s+\S/
]
// Words before a dash that aren't a show
const NOT_A_SHOW = /^(episode|part|chapter|trailer|promo|interview|news|the|a|an|video|film|movie|clip|tv|music|live|bonus|extra|extras|special|ep|vol|volume|disc|\d+)$/i

const key = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/^the /, '')

export function showName (title) {
  const t = String(title || '').trim()
  for (const re of SHOW_PATTERNS) {
    const m = re.exec(t)
    if (!m) continue
    const name = m[1].split(/\s+[-–—]\s+/)[0].replace(/[\s\-–—:,._]+$/, '').trim() // "Show - Episode Ep 2x08" -> "Show"
    const k = key(name)
    if (k.length >= 3 && !NOT_A_SHOW.test(k) && name.length < 80) return name
  }
  return ''
}
export const showKey = name => key(name)

// Results -> the same list with each show's episodes folded into one result:
//   { ...first episode, rid: 'show:<name>', title: name, show: { name, count }, sub: '12 episodes' }
// A show needs at least two episodes in the results. A result titled just as the show ("The Dick
// Van Dyke Show", "The Dick Van Dyke Show (Complete Series)") joins it too.
export function groupShows (results, min = 2) {
  const byKey = new Map()
  for (const r of results) {
    if (r.type !== 'video' || r.live) continue
    const name = showName(r.title)
    if (!name) continue
    const k = key(name)
    if (!byKey.has(k)) byKey.set(k, { name, members: [] })
    byKey.get(k).members.push(r)
  }
  const shows = new Map([...byKey].filter(([, g]) => g.members.length >= min))
  if (!shows.size) return results
  const taken = new Map() // result -> show key
  for (const [k, g] of shows) for (const r of g.members) taken.set(r, k)
  for (const r of results) {
    if (taken.has(r) || r.type !== 'video') continue
    const t = key(String(r.title).replace(/\(.*?\)|\[.*?\]/g, ' '))
    for (const k of shows.keys()) if ((k.includes(' ') && (t === k || t.startsWith(k + ' '))) || inShow(r.title, k)) { shows.get(k).members.push(r); taken.set(r, k); break }
  }
  const out = []
  const placed = new Set()
  for (const r of results) {
    const k = taken.get(r)
    if (!k) { out.push(r); continue }
    if (placed.has(k)) continue
    placed.add(k)
    const g = shows.get(k)
    const lead = g.members.find(m => m.poster) || g.members[0]
    out.push({
      ...lead, rid: 'show:' + g.name, title: g.name, adult: g.members.some(m => m.adult) || undefined,
      sub: `${g.members.length} episodes`, show: { name: g.name, count: g.members.length }
    })
  }
  return out
}

// The episodes of one show among results, in order: by season and episode when the titles say,
// otherwise as the source listed them. Each gets { season, episode } when known.
export function showEpisodes (results, name) {
  const k = key(name)
  const grouped = groupShows(results, 1)
  const me = grouped.find(r => r.show && key(r.show.name) === k)
  if (!me) return []
  const members = results.filter(r => {
    if (r.type !== 'video') return false
    const n = showName(r.title)
    if (n && key(n) === k) return true
    const t = key(String(r.title).replace(/\(.*?\)|\[.*?\]/g, ' '))
    return k.includes(' ') && (t === k || t.startsWith(k + ' '))
  })
  const withEp = members.map((r, i) => {
    const t = String(r.title)
    const e = parseEp(t.replace(/\s+/g, '.')) || (/\b(?:season|series)\s*(\d{1,2})\b/i.exec(t) ? { season: Number(/\b(?:season|series)\s*(\d{1,2})\b/i.exec(t)[1]), episode: null } : null) ||
      (/#\s?(\d{1,4})\b/.exec(t) ? { season: null, episode: Number(/#\s?(\d{1,4})\b/.exec(t)[1]) } : null)
    return { r, i, season: e?.season ?? null, episode: e?.episode ?? null }
  })
  return withEp.sort((a, b) => (a.season ?? 999) - (b.season ?? 999) || (a.episode ?? 1e6) - (b.episode ?? 1e6) || a.i - b.i)
}

// ------------------------------------------------------------------ series across downloads and sources
// Which series a title belongs to, and which season(s) or episode it holds:
//   "Friends.S01E05.720p" -> { name: 'Friends', season: 1, episode: 5 }
//   "Fargo.S01-S04.COMPLETE" -> { name: 'Fargo', seasons: [1,2,3,4] }
//   "Breaking Bad Season 2" / "The.Expanse.S02.1080p" -> { name, season: 2 }
//   "Bonanza - The Trail Gang" -> { name: 'Bonanza' }
//   "The Office Complete Series" -> { name: 'The Office', complete: true }
// key is the same for every way of writing the name ("The Office (US)" and "the.office.us").
const SERIES_PATTERNS = [
  [/^(.+?)[\s._-]+s(\d{1,2})[\s._-]?e(\d{1,3})(?![0-9])/i, m => ({ season: +m[2], episode: +m[3] })],
  [/^(.+?)[\s._-]+(\d{1,2})x(\d{2,3})(?![0-9])/i, m => ({ season: +m[2], episode: +m[3] })],
  [/^(.+?)[\s._-]+s(\d{1,2})[\s._-]*(?:-|to)[\s._-]*s?(\d{1,2})(?![0-9e])/i, m => ({ seasons: range(+m[2], +m[3]) })],
  [/^(.+?)[\s._-]+(?:season|series)s?[\s._-]*(\d{1,2})[\s._-]*(?:-|to|&)[\s._-]*(\d{1,2})(?![0-9])/i, m => ({ seasons: range(+m[2], +m[3]) })],
  [/^(.+?)[\s._-]+s(\d{1,2})(?![0-9e])/i, m => ({ season: +m[2] })],
  [/^(.+?)[\s._,:–—-]+(?:season|series)[\s._-]*(\d{1,2})(?![0-9])/i, m => ({ season: +m[2] })],
  [/^(.+?)[\s._-]+(?:the[\s._-]+)?complete[\s._-]+(?:series|collection|seasons?)\b/i, () => ({ complete: true })]
]
const range = (a, b) => b >= a && b - a < 40 ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : [a]
const cleanName = s => s.replace(/[._]+/g, ' ').split(/\s+[-–—]\s+/)[0].replace(/[([]\s*(19|20)\d{2}\s*[)\]]/g, ' ').replace(/\b(19|20)\d{2}\s*$/, ' ')
  .replace(/\s+/g, ' ').replace(/[\s\-–—:,]+$/, '').trim()

export function seriesOf (title) {
  const t = String(title || '').trim()
  for (const [re, f] of SERIES_PATTERNS) {
    const m = re.exec(t)
    if (!m) continue
    const name = cleanName(m[1])
    const k = key(name.replace(/\(.*?\)/g, ' ')) || key(name)
    if (k.length >= 2 && !NOT_A_SHOW.test(k)) return { name: name.replace(/\s*\((?:19|20)\d{2}\)\s*$/, ''), key: k, ...f(m) }
  }
  const name = showName(t) // "Show - Episode", "Show #31"
  if (name) {
    const ep = /#\s?(\d{1,4})\b/.exec(t)
    return { name, key: key(name.replace(/\(.*?\)/g, ' ')) || key(name), ...(ep ? { episode: +ep[1] } : {}) }
  }
  return null
}
// The key a show name gives, the same way seriesOf makes it
export const seriesKey = name => key(String(name || '').replace(/\(.*?\)/g, ' ')) || key(name)

// Does this title belong to the show with this key? Beyond what seriesOf finds, titles that
// start with the show's name ("Bonanza R 1 B", "Bonanza public domain episodes") and titles that
// name it alongside an episode ('"The Emperor Norton" — Season 7, Episode 23, of Bonanza') count.
const EPISODE_HINT = /["“”]|\bseason\b|\bseries\b|\bepisodes?\b|\bep\.?\s*\d|\bs\d{1,2}\s*-?\s*e|\d{1,2}x\d{2}|#\s?\d/i
export function inShow (title, k) {
  if (!k) return false
  const own = seriesOf(title)
  if (own?.key === k) return true
  // Clearly its own thing ("Commercials During The Dick Van Dyke Show S01E01"), unless that name is
  // just an episode's name in quotes ('"The Emperor Norton" — Season 7, Episode 23, of Bonanza')
  if (own && !/^\s*["“]/.test(title)) return false
  const t = ' ' + key(String(title).replace(/\(.*?\)|\[.*?\]/g, ' ')) + ' '
  if (k.length >= 4 && t.startsWith(' ' + k + ' ')) return true
  return k.length >= 4 && t.includes(' ' + k + ' ') && EPISODE_HINT.test(title)
}
// Season and episode written out in a title: "Season 7, Episode 23", "S01- Ep.29", "Ep 2x08"
export function looseEp (title) {
  const t = String(title)
  let m = /\bseason\s*(\d{1,2})\s*,?\s*episode\s*(\d{1,3})\b/i.exec(t) || /\bs\s?(\d{1,2})\s*-?\s*e(?:p\.?)?\s*(\d{1,3})\b/i.exec(t) || /\b(\d{1,2})x(\d{2,3})\b/.exec(t)
  if (m) return { season: +m[1], episode: +m[2] }
  m = /\bseason\s*(\d{1,2})\b/i.exec(t)
  return m ? { season: +m[1], episode: null } : null
}
