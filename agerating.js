// Age ratings (G, PG-13, BBFC 15, FSK 12, 0+…) for kids mode, from Wikidata (https://www.wikidata.org),
// which is free to use. IMDb's own downloads don't include them. Each title gets one age: the
// middle of what the rating boards that rated it say, so one odd rating doesn't decide it.
// Fetched together with the IMDb index, once a week; if Wikidata can't be reached, kids mode
// falls back on genres alone.

// Rating board (Wikidata property) -> { rating (Wikidata item) -> youngest age it's meant for }.
// Written out by hand: Wikidata's own "minimum age" on these is sometimes off (it lists FSK 18 as 16).
const BOARDS = {
  P1657: { // MPA (USA)
    Q18665330: 0, Q18665334: 8, Q29841078: 8, Q29841070: 8, Q50321114: 8, Q18665339: 13, Q18665344: 17, Q47274658: 18, Q18665349: 18
  },
  P2629: { // BBFC (UK)
    Q117744832: 0, Q23301853: 0, Q23301854: 8, Q47542319: 8, Q23301855: 12, Q23301856: 12, Q87129104: 14, Q4550895: 15, Q134777959: 15, Q47542338: 16, Q4557532: 18, Q7274429: 18, Q47542339: 18
  },
  P1981: { Q20644794: 0, Q20644795: 6, Q20644796: 12, Q20644797: 16, Q20644798: 18 }, // FSK (Germany)
  P3156: { // Australia
    Q26708075: 0, Q26708076: 8, Q98555618: 8, Q26708077: 13, Q98555619: 15, Q26708078: 15, Q26708079: 18, Q26708080: 18, Q26708081: 18, Q98602825: 18
  },
  P3216: { Q26678731: 0, Q26678732: 10, Q26678733: 12, Q26678734: 14, Q26678735: 16, Q26678736: 18 }, // ClassInd (Brazil)
  P2758: { Q23817729: 0, Q23817740: 12, Q23817741: 16, Q23817742: 18, Q23926014: 18, Q23925995: 18, Q23837002: 18 }, // CNC (France)
  P3834: { Q28980093: 0, Q28980099: 0, Q28980109: 12, Q28980118: 15, Q28980122: 18, Q28980127: 18 }, // RTC (Mexico)
  P3650: { Q28732981: 0, Q28732982: 6, Q28732983: 8, Q28732984: 10, Q28732985: 12, Q28732986: 14, Q28732987: 16 }, // JMK (Austria)
  P5970: { // Medierådet (Denmark)
    Q56887384: 0, Q56887459: 7, Q56887490: 11, Q80654859: 12, Q56887761: 15, Q80655145: 16, Q80656032: 16
  },
  P2363: { Q21571486: 0, Q21571487: 6, Q21571488: 12, Q21571489: 16, Q21571490: 18, Q21571491: 18 }, // NMHH (Hungary)
  P2747: { Q23830576: 0, Q23830577: 12, Q23830578: 16, Q23830579: 18, Q23830580: 18 }, // Hungary, older
  P3402: { Q27915574: 0, Q27915575: 12, Q27915580: 14, Q27915576: 15, Q27915577: 18, Q27915578: 18 }, // CNC (Romania)
  P2756: { Q23790275: 0, Q23790279: 12, Q23790282: 15, Q23790322: 18 }, // EIRIN (Japan)
  P2684: { Q23649980: 0, Q23649981: 6, Q23649982: 9, Q23649983: 12, Q83154238: 14, Q23649984: 16, Q83154241: 18 }, // Kijkwijzer (Netherlands)
  P2637: { // RARS (Russia)
    Q23308560: 0, Q106358273: 3, Q23308561: 6, Q106097206: 7, Q23308562: 12, Q23308563: 16, Q107010016: 17, Q23308564: 18
  },
  P3306: { // ICAA (Spain)
    Q27253939: 0, Q27253957: 0, Q27253940: 7, Q27253945: 12, Q27253947: 16, Q27253952: 18, Q27253956: 18, Q132396405: 18
  },
  P3428: { Q27925239: 0, Q27925240: 13, Q27925241: 16, Q27925242: 18 }, // INCAA (Argentina)
  P4437: { // FPB (South Africa)
    Q42012488: 0, Q42012492: 8, Q42012493: 7, Q42012498: 10, Q57273928: 10, Q57273885: 10, Q42012503: 13, Q76160448: 13, Q42012505: 16, Q42012509: 18, Q42012516: 18
  },
  P6657: { Q62383722: 0, Q62383683: 8, Q62383650: 14, Q62383151: 18 }, // CHVRS (Canada)
  P6658: { Q62365366: 0, Q62371961: 13, Q62372278: 16, Q62372622: 18 }, // RCQ (Quebec)
  P5150: { Q52692408: 3, Q52692410: 6, Q52692411: 12, Q52692412: 14, Q52692414: 16, Q52692415: 18 }, // IGAC (Portugal)
  P5201: { // IMDA (Singapore)
    Q52382289: 0, Q52382294: 8, Q52382301: 13, Q52382306: 16, Q52382328: 16, Q52382311: 18, Q52382322: 18, Q52382317: 21
  },
  P5152: { Q52412919: 0, Q52412925: 7, Q52412932: 12, Q52412939: 16, Q52412946: 18 }, // KAVI (Finland)
  P8874: { Q100711980: 0, Q100711983: 10, Q100711981: 10, Q100711984: 15, Q100711985: 18 }, // Hong Kong
  P7573: { // IFCO (Ireland)
    Q74434548: 0, Q74434523: 0, Q74434556: 8, Q74434526: 8, Q74434561: 12, Q74434531: 12, Q74434564: 15, Q74434535: 15, Q74434540: 16, Q74434569: 18, Q74434545: 18
  },
  P8652: { Q99385189: 0, Q99385195: 7, Q125153542: 10, Q99385198: 13, Q99385767: 16, Q99385768: 18 } // Netflix
}

const ENDPOINT = 'https://query.wikidata.org/sparql'
const AGENT = 'Stream/1.0 (personal media app; age ratings for kids mode)'

async function board (prop, tries = 3) {
  const query = `SELECT ?imdb ?v WHERE { ?x wdt:${prop} ?v ; wdt:P345 ?imdb . }`
  for (let n = 1; ; n++) {
    try {
      const res = await fetch(`${ENDPOINT}?query=${encodeURIComponent(query)}`, { headers: { accept: 'text/tab-separated-values', 'user-agent': AGENT }, signal: AbortSignal.timeout(90_000) })
      if (!res.ok) throw new Error(`Wikidata ${res.status}`)
      const rows = []
      for (const line of (await res.text()).split('\n').slice(1)) {
        const m = line.match(/^"(tt\d+)"\t<http:\/\/www\.wikidata\.org\/entity\/(Q\d+)>/)
        if (m) rows.push([m[1], m[2]])
      }
      return rows
    } catch (e) {
      if (n >= tries) throw e
      await new Promise(resolve => setTimeout(resolve, 3000 * n))
    }
  }
}

// tt id -> age. Boards that fail are skipped; if all fail this throws.
export async function fetchAges ({ log = console.log } = {}) {
  const seen = new Map() // tt id -> [ages]
  const props = Object.keys(BOARDS)
  let ok = 0
  const work = async () => {
    for (let p; (p = props.shift());) {
      try {
        for (const [tt, q] of await board(p)) {
          const age = BOARDS[p][q]
          if (age == null) continue
          const list = seen.get(tt)
          if (list) list.push(age); else seen.set(tt, [age])
        }
        ok++
      } catch (e) { log(`Age ratings: ${p} skipped (${e.message})`) }
    }
  }
  await Promise.all([work(), work(), work()]) // Wikidata asks for no more than a few at a time
  if (!ok) throw new Error('Wikidata could not be reached')
  const ages = new Map()
  for (const [tt, list] of seen) ages.set(tt, middle(list))
  return ages
}

// The middle rating, leaning older when there's an even number
export function middle (list) {
  const s = [...list].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}
