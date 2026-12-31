// Collects labelled chess.com players (closed for fair play vs. ordinary), analyses recent games with Stockfish, stores numbers only.
// Resumable: data/seen.txt holds hashes of players already looked at, data/results-*.json the finished ones. Run it again to continue.
import fs from 'node:fs'
import crypto from 'node:crypto'
import { execSync } from 'node:child_process'
import { analyzeGameMulti, summarize } from './src/analyze.js'
import { makePool } from './lib/uci.mjs'
import { normGame } from './lib/games.js'

const API = 'https://api.chess.com/pub', UA = { 'User-Agent': 'leeo-collect-research (open source fair-play study; contact via GitHub)' }
const env = (k, d) => +process.env[k] || d
const CMD = process.env.STOCKFISH_CMD || 'stockfish', THREADS = env('THREADS', 4), DEPTH = env('DEPTH', 12)
// DEPTHS (experiment): same games swept through every depth listed in one search per position, cheap since the search only runs once to the deepest depth
const DEPTHS = (process.env.DEPTHS || String(DEPTH)).split(',').map(Number)
const GAMES = env('GAMES', 100), MONTHS = env('MONTHS', 24)
const T_BANNED = env('TARGET_BANNED', 600), T_CLEAN = env('TARGET_CLEAN', 1500), DISC_MIN = env('DISCOVERY_MINUTES', 40), TOTAL_MIN = env('MAX_MINUTES', 330)
const DIR = process.env.DATA_DIR || 'data', RUN = process.env.RUN_ID || String(Date.now()), START = Date.now(), left = () => TOTAL_MIN * 60000 - (Date.now() - START)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const hash = u => crypto.createHash('sha1').update(u).digest('hex').slice(0, 10)
const idOf = u => String(u).replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop()
const YOUTH = /(^|[^a-z])(u\d{1,2}|junior|youth|kids?|school|schul|gyerek)([^a-z]|$)/i
fs.mkdirSync(DIR, { recursive: true })

// ---- earlier progress ----
const seenFile = DIR + '/seen.txt', seen = new Set(fs.existsSync(seenFile) ? fs.readFileSync(seenFile, 'utf8').split('\n').filter(Boolean) : [])
const prior = fs.readdirSync(DIR).filter(f => /^results-.*\.json$/.test(f)).flatMap(f => JSON.parse(fs.readFileSync(DIR + '/' + f, 'utf8')))
const count = l => prior.filter(r => r.label === l).length + results.filter(r => r.label === l).length
const banRatings = prior.filter(r => r.label === 'banned').map(r => r.rating)
const results = [], newSeen = [], joinedMap = new Map()
const mark = u => { const h = hash(u); if (seen.has(h)) return false; seen.add(h); newSeen.push(h); return true }
const PUSH = process.env.PUSH_BRANCH, statusFile = DIR + '/status.json', start0 = fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, 'utf8')) : {}
let lastPush = Date.now()
// progress for the live page: written on every save, pushed to the data branch every 15 minutes
const writeStatus = extra => fs.writeFileSync(statusFile, JSON.stringify({ done: false, banned: count('banned'), clean: count('clean'), targets: [T_BANNED, T_CLEAN], depths: DEPTHS, games: GAMES, emptyRuns: start0.emptyRuns || 0, runStarted: new Date(START).toISOString(), updated: new Date().toISOString(), ...extra }))
const save = () => { fs.writeFileSync(`${DIR}/results-${RUN}.json`, JSON.stringify(results)); if (newSeen.length) { fs.appendFileSync(seenFile, newSeen.join('\n') + '\n'); newSeen.length = 0 }
  writeStatus({ running: true })
  if (PUSH && Date.now() - lastPush > 15 * 60000) { lastPush = Date.now(); try { execSync(`git -C ${DIR} add -A && git -C ${DIR} -c user.name=collect-bot -c user.email=collect-bot@users.noreply.github.com commit -q -m progress && git -C ${DIR} push -q origin HEAD:${PUSH}`, { stdio: 'ignore' }) } catch {} } }

async function j(u, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(u, { headers: UA })
      if (r.ok) return r.json()
      if (r.status === 404 || r.status === 410) return null
      await sleep(20000 * (i + 1))
    } catch { await sleep(5000) }
  }
  return null
}

async function recent(u, n) {
  const a = await j(`${API}/player/${u}/games/archives`); if (!a) return []
  const out = []
  for (const url of a.archives.slice().reverse().slice(0, MONTHS)) {
    const m = await j(url); await sleep(70)
    for (const g of (m?.games || []).slice().reverse()) { if (g.rules !== 'chess' || !g.pgn || g.time_class === 'daily' || !g.rated) continue; const x = normGame(g.pgn, u, 'chesscom'); if (x) out.push(x); if (out.length >= n) return out }
  }
  return out
}
// bump this whenever sideFP's array (analyze.js) grows, so every result carries which fields it actually has -
// older records with a lower v simply predate that field and show null for it forever (usernames are never
// stored, only a one-way hash, so there is no way to go back and re-analyse an old account with new code)
const FP_VERSION = 25
const side = f => ({ n: f[0], acc: f[1], match: f[2], perfect: !!f[3], sh: { n: f[7] || 0, hit: f[8] || 0 }, td: f.slice(9, 15).length === 6 ? f.slice(9, 15) : [0, 0, 0, 0, 0, 0], tm: { c: f[4], s: f[5], q: f[6] }, clutch: f[15] ?? null, diffAcc: f[16] ?? null, run: f[17] ?? null, errDecided: f[18] ?? null, allDecided: f[19] ?? null })
const med = a => { const s = a.filter(Boolean).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null }
const pct = (a, p) => { const x = [...a].sort((m, n) => m - n); return x[Math.min(x.length - 1, Math.floor(p * x.length))] }

// ---- discovery: walk tournament participants, label them by the site's own account status ----
const banned = [], cleanCand = [], tq = [], seenT = new Set()
const pushTours = async u => { const t = await j(`${API}/player/${u}/tournaments`); for (const x of (t?.finished || []).slice(-8)) { const id = idOf(x.url || x['@id']); if (id && !seenT.has(id) && !YOUTH.test(id)) { seenT.add(id); tq.push(id) } } }
async function discover() {
  const lb = await j(`${API}/leaderboards`) || {}
  // a different random slice of each leaderboard every run, so chained runs reach new players
  for (const cat of ['live_rapid', 'live_blitz', 'live_bullet']) for (const p of (lb[cat] || []).sort(() => Math.random() - 0.5).slice(0, 25)) { await pushTours(p.username.toLowerCase()); await sleep(80) }
  tq.sort(() => Math.random() - 0.5)
  console.log('seed tournaments', tq.length)
  // players checked in an earlier run are not looked at again, but their other tournaments still lead to new ones. Without
  // this, once every leaderboard tournament has been walked, each run ends straight away with nothing found.
  const known = []
  const refill = async () => { while (!tq.length && known.length && Date.now() - START < DISC_MIN * 60000) { await pushTours(known.splice(Math.floor(Math.random() * known.length), 1)[0]); await sleep(80) } return tq.length }
  while (await refill() && Date.now() - START < DISC_MIN * 60000 && banned.length < 250 && cleanCand.length < 800) {
    const t = await j(`${API}/tournament/${tq.shift()}`); if (!t || YOUTH.test(t.name || '')) continue
    for (const pl of t.players || []) {
      const u = String(pl.username).toLowerCase(); if (!mark(u)) { known.push(u); continue }
      const p = await j(`${API}/player/${u}`); await sleep(70); if (!p) continue
      const st = p.status || '', bad = st.startsWith('closed:fair_play')
      if (p.joined) joinedMap.set(u, p.joined)
      if (bad) banned.push(u); else if (!st.startsWith('closed')) cleanCand.push(u)
      if (tq.length < 300 && (bad || Math.random() < 0.12)) await pushTours(u)
    }
    save()
  }
  console.log(`discovery done: ${banned.length} banned, ${cleanCand.length} clean candidates`)
}

const pool = makePool(THREADS, CMD)
async function one(u, label) {
  const games = await recent(u, GAMES); if (games.length < 20) return
  const rate = med(games.map(g => g.my))
  // clean players must match the banned ones' rating range, so rating differences cannot fake a signal
  if (label === 'clean' && banRatings.length >= 5 && (rate < pct(banRatings, 0.1) - 150 || rate > pct(banRatings, 0.9) + 150)) return
  let lastProg = 0
  // one search per position to the deepest depth, snapshotting every depth in DEPTHS along the way
  const byD = Object.fromEntries(DEPTHS.map(d => [d, []]))
  for (let i = 0; i < games.length; i++) { if (left() < 8 * 60000) break; const g = games[i]
    try {
      const a = await analyzeGameMulti(g, pool, DEPTHS)
      if (a) for (const d of DEPTHS) { const bd = a.byDepth[d], s = summarize(g, { v: 2, d, ev: bd.ev, ev2: bd.ev2, best: bd.best, sans: a.sans, ucis: a.ucis, ph: a.ph, clk: a.clk }); byD[d].push({ g, s }) }
    } catch {}
    if (Date.now() - lastProg > 4000) { lastProg = Date.now(); writeStatus({ running: true, current: { user: hash(u), done: i + 1, total: games.length } }) } }
  const shape = rows => rows.filter(r => r.s.fp && r.s.fp.me[0] >= 14).map(r => ({ g: { t: r.g.t, speed: r.g.speed, my: r.g.my, opp: r.g.opp, score: r.g.score, oppName: r.g.oppName ? hash(r.g.oppName.toLowerCase()) : '', mx: r.s.mx, mn: r.s.mn }, me: side(r.s.fp.me), op: side(r.s.fp.op), dr: r.g.my >= 100 && r.g.opp >= 100 ? r.g.my - r.g.opp : null }))
  const Gs = Object.fromEntries(DEPTHS.map(d => [d, shape(byD[d])])), G = Gs[DEPTHS[0]]
  if (G.length < 15) return
  const rating = med(G.map(x => x.g.my)); if (label === 'banned') banRatings.push(rating)
  results.push({ id: hash(u), label, rating, speed: G[0].g.speed, n: G.length, v: FP_VERSION, joined: joinedMap.get(u) || null, G, ...(DEPTHS.length > 1 ? { Gs, depths: DEPTHS } : {}) }); save()
  console.log(`#${results.length} ${label} rating ${rating} games ${G.length}`)
}

if (count('banned') >= T_BANNED && count('clean') >= T_CLEAN) { console.log('targets reached'); writeStatus({ done: true, running: false }); process.exit(0) }
await discover()
// two clean players for every banned one, banned first
const queue = [], cc = cleanCand.sort(() => Math.random() - 0.5)
for (let i = 0, c = 0; i < banned.length || c < cc.length; i++) { if (i < banned.length) queue.push([banned[i], 'banned']); for (let k = 0; k < 2 && c < cc.length; k++) queue.push([cc[c++], 'clean']) }
for (const [u, label] of queue) {
  if (left() < 6 * 60000) break
  if (count('banned') >= T_BANNED && count('clean') >= T_CLEAN) break
  if (count(label) >= (label === 'banned' ? T_BANNED : T_CLEAN)) continue // that group is full
  try { await one(u, label) } catch (e) { console.log('skip', e.message) }
}
save()
const st = { done: count('banned') >= T_BANNED && count('clean') >= T_CLEAN, emptyRuns: results.length ? 0 : (start0.emptyRuns || 0) + 1, running: false }
writeStatus(st); console.log('status', fs.readFileSync(statusFile, 'utf8'))
pool.terminate(); process.exit(0)
