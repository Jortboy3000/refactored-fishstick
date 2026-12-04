// Library search that forgives typos and looks beyond titles: cast, director, genre,
// year or decade ("80s"), episode and track names, and the description.
//
// Each item becomes a "doc" of weighted fields. Every word you type has to match
// something; the closest kind of match counts most (whole word > start of a word > typo).

export const fold = s => String(s || '')
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim()

const words = s => fold(s).split(' ').filter(Boolean)
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'with', 'by', 'to', 'for'])

// Words that mean a kind of thing rather than a title
const TYPE_WORDS = {
  movie: 'video', movies: 'video', film: 'video', films: 'video', tv: 'video', show: 'video', shows: 'video', series: 'video', video: 'video', videos: 'video',
  music: 'audio', album: 'audio', albums: 'audio', song: 'audio', songs: 'audio', audio: 'audio', podcast: 'audio', podcasts: 'audio', audiobook: 'audio',
  book: 'book', books: 'book', ebook: 'book', ebooks: 'book', comic: 'book', comics: 'book'
}

// Damerau-Levenshtein distance, giving up early once it's over max
function distance (a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev2 = null; let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let best = i
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1)
      cur.push(v); if (v < best) best = v
    }
    if (best > max) return max + 1
    prev2 = prev; prev = cur
  }
  return prev[b.length]
}
const allowed = len => (len >= 8 ? 2 : len >= 4 ? 1 : 0)

// How well one typed word matches one word of a field: 1 exact, .8 start of word, .6 typo
function wordMatch (q, w) {
  if (q === w) return 1
  if (q.length >= 2 && w.startsWith(q)) return 0.8 - Math.min(0.2, (w.length - q.length) * 0.02)
  // numbers (years, S01E02) must be exact: one digit off is a different thing
  const max = /\d/.test(q) ? 0 : allowed(q.length)
  if (max && distance(q, w, max) <= max) return 0.6
  // "spiderman" vs "spider": long typed word starting with a field word, and the reverse
  if (q.length >= 5 && w.length >= 4 && q.startsWith(w)) return 0.45
  return 0
}

// fields: [{ text, weight, kind }]; built once per item and reused until the item changes
export function makeDoc (fields) {
  return fields.filter(f => f.text).map(f => ({ ...f, words: [...new Set(words(f.text))], folded: fold(f.text) }))
}

// A decade like "80s", "1980s" or a year like "1984"
function timeToken (t) {
  let m = /^(\d{2})s$/.exec(t)
  if (m) { const d = Number(m[1]); const base = d >= 30 ? 1900 + d : 2000 + d; return { from: base, to: base + 9 } }
  m = /^((?:18|19|20)\d)0s$/.exec(t)
  if (m) return { from: Number(m[1]) * 10, to: Number(m[1]) * 10 + 9 }
  m = /^(18|19|20)\d\d$/.exec(t)
  if (m) return { from: Number(t), to: Number(t) }
  return null
}

export function parseQuery (q) {
  const all = words(q)
  const tokens = all.filter(t => !STOP.has(t) || all.length === 1)
  const out = { text: fold(q), tokens: [], type: null, years: null }
  for (const t of tokens) {
    const tt = timeToken(t)
    if (tt) { out.years = tt; continue }
    if (TYPE_WORDS[t] && tokens.length > 1) { out.type = TYPE_WORDS[t]; continue }
    out.tokens.push(t)
  }
  return out
}

// Score one doc against a parsed query. Returns { score, why } or null when it doesn't match.
// year: the item's year (number) for decade/year filters; type: the item's type.
export function score (doc, pq, { year, type } = {}) {
  if (pq.years && !(year >= pq.years.from && year <= pq.years.to)) return null
  if (pq.type && type !== pq.type) return null
  if (!pq.tokens.length) return pq.years || pq.type ? { score: 1, why: null } : null
  let total = 0; let why = null; let whyScore = 0
  for (const t of pq.tokens) {
    let best = 0; let bestField = null
    for (const f of doc) {
      let m = 0
      for (const w of f.words) { const v = wordMatch(t, w); if (v > m) m = v; if (m === 1) break }
      // descriptions only count whole words or word starts, or typos would match too much
      if (f.strict && m < 0.7) m = 0
      // a typed word inside a longer one ("man" in "batman")
      if (!m && !f.strict && t.length >= 4 && f.folded.includes(t)) m = 0.35
      const v = m * f.weight
      if (v > best) { best = v; bestField = f }
    }
    if (!best) return null
    total += best
    if (bestField && bestField.kind !== 'title' && best > whyScore) { whyScore = best; why = bestField }
  }
  // The whole phrase in the title, or the title starting with it, ranks first
  const title = doc.find(f => f.kind === 'title')
  if (title && pq.text) {
    if (title.folded === pq.text) total += 30
    else if (title.folded.startsWith(pq.text)) total += 15
    else if (title.folded.includes(pq.text)) total += 8
  }
  return { score: total, why: why && whyScore >= (doc.find(f => f.kind === 'title')?.weight || 10) * 0.3 ? why : null }
}

// Closest known word for each typed word, for "Showing results for …" and online search
export function correct (pq, vocab) {
  let changed = false
  const fixed = pq.tokens.map(t => {
    if (vocab.has(t) || t.length < 4 || /\d/.test(t)) return t
    const max = allowed(t.length)
    let best = null; let bestD = max + 1
    for (const w of vocab) {
      if (Math.abs(w.length - t.length) > max) continue
      const d = distance(t, w, max)
      if (d < bestD || (d === bestD && best && w < best)) { bestD = d; best = w }
    }
    if (best && bestD <= max) { changed = true; return best }
    return t
  })
  return changed ? fixed.join(' ') : null
}

export const vocabOf = docs => {
  const v = new Set()
  for (const d of docs) for (const f of d) if (f.kind !== 'desc') for (const w of f.words) if (w.length >= 3) v.add(w)
  return v
}
