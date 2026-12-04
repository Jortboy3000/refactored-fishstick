// Works out season and episode numbers from file and folder names, so shows play in
// the right order and the home page can say "S2 E5".
//
//   Show.Name.S02E05.1080p.mkv      -> { season: 2, episode: 5 }
//   Show 2x05.mp4                   -> { season: 2, episode: 5 }
//   Season 2/05 - Title.mp4         -> { season: 2, episode: 5 }
//   Show/Episode 5.mp4, E05.mp4     -> { season: null, episode: 5 }

const SE = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})(?![0-9])/i
const X = /(?:^|[^a-z0-9])(\d{1,2})x(\d{2,3})(?![0-9])/i
const SEASON_DIR = /(?:^|[\\/ ._-])(?:season|series|staffel|saison|temporada|s)[ ._-]?(\d{1,2})(?![0-9])/i
const EP = /(?:^|[^a-z0-9])(?:e|ep|episode|episodio|folge)[ ._-]?(\d{1,3})(?![0-9])/i
const LEADING = /^\s*(\d{1,3})(?![0-9])(?:\s*[-.)_]|\s+\S|$)/

export function parseEp (filePath) {
  if (!filePath) return null
  const parts = String(filePath).split(/[\\/]/)
  const base = parts.pop().replace(/\.[a-z0-9]{2,4}$/i, '')
  let m = SE.exec(base) || X.exec(base)
  if (m) return { season: Number(m[1]), episode: Number(m[2]) }
  const dir = parts.join('/')
  const sm = SEASON_DIR.exec(dir)
  m = EP.exec(base) || (sm ? LEADING.exec(base) : null)
  if (m) return { season: sm ? Number(sm[1]) : null, episode: Number(m[1]) }
  return null
}

export const epLabel = e => !e ? '' : e.season != null ? `S${e.season} E${e.episode}` : `Episode ${e.episode}`

// Season, then episode; files without numbers keep their natural (numeric-aware) name order
export function epCompare (a, b) {
  const ea = a.ep; const eb = b.ep
  if (ea && eb) return (ea.season ?? 0) - (eb.season ?? 0) || ea.episode - eb.episode || a.path.localeCompare(b.path, undefined, { numeric: true })
  return a.path.localeCompare(b.path, undefined, { numeric: true })
}

// "The.Expanse.S02E05.720p" and "The Expanse S02E06" -> "the expanse", so single-episode
// downloads of the same show can follow on from each other. '' when it isn't an episode.
export function showKey (title) {
  const t = String(title || '')
  const m = SE.exec(t) || X.exec(t)
  if (!m) return ''
  return t.slice(0, m.index).replace(/[._]+/g, ' ').replace(/[([]?\b(19|20)\d{2}\b[)\]]?/g, ' ').replace(/[^a-z0-9]+/gi, ' ').trim().toLowerCase()
}
