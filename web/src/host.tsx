import { computed, effect, signal } from '@preact/signals'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { explain } from './rounds'
import { connect, type Data } from './ws'
import { AnswerClock, Banner, Glyph, IMAGE, Qr, Scores, Stage, TimeBar, VIDEO, followRoundIntro, howToAnswer, roundIntro, withZeros, themeLevel, byDifficulty, ThemeLegend, effectsAt, finalEffects, outroVolume, whenLoaded, scoreKey, scoreTable, setTeams, unitName } from './ui'

const conn = connect('host')

const activated = signal(false)
const joinUrl = signal('')
const title = signal('')
const roundNames = signal<string[]>([])
const lobby = signal<Data>({ players: [], teams: [] })
const round = signal<Data>(null)
const track = signal<Data>(null)
const live = signal(false)
const ended = signal<Data>(null)
const holder = signal<Data>(null)
const paused = signal(false)
const scores = signal<Record<string, number>>({})
// Scores when the round began: the ranking shows what each team won in it, and how it moved.
let roundBefore: Record<string, number> = {}
const results = signal<Data>(null)
const elapsed = signal(0)
// verdict is the last answer validated in buzz mode; holderSince starts the answer countdown.
const verdict = signal<Data>(null)
let holderSince = 0
// auto: no gamemaster, so the TV shows the answer countdown; a gamemaster sees it on their own page.
const auto = signal(false)
// drawing lists the players who buzzed together: the TV spins among them before naming the winner.
const drawing = signal<string[] | null>(null)
let drawTimer: ReturnType<typeof setTimeout> | undefined
const answeredBy = signal<string[]>([])
// Who found each guess of this track, and the wrong answers, for the track end.
const foundBy = signal<Record<string, Data[]>>({})
const misses = signal<Data[]>([])
// Teams locked out after a wrong answer, until a track time.
const lockedUntil = signal<Record<string, number>>({})
const eliminated = signal<string[]>([])
const pick = signal<Data>(null)
const wagerRequest = signal<Data>(null)
const roundEnd = signal<Data>(null)
const tiebreak = signal<string[] | null>(null)
const banner = signal('')
// A banner is news: it leaves by itself.
let bannerTimer: ReturnType<typeof setTimeout> | undefined
effect(() => {
  clearTimeout(bannerTimer)
  if (banner.value) bannerTimer = setTimeout(() => (banner.value = ''), 6000)
})
// Index of a track the server already started before this page joined: no media-started to send, seek instead.
let startedBefore = -1

fetch('/api/join')
  .then((r) => r.json())
  .then((d) => (joinUrl.value = d.urls[0] ?? ''))

// Local track clock, mirroring the server's: it stops during pauses and while a player answers.
// It drives the countdown, the reveal steps and the hints; the server clock stays the reference for scoring.
let clockBase = 0
let clockSince: number | null = null
const clockNow = () => clockBase + (clockSince === null ? 0 : (performance.now() - clockSince) / 1000)
// With pauseOnBuzz off, the track keeps playing while a player answers.
const holderStops = () => !!holder.value && track.value?.pauseOnBuzz !== false
const clockRunning = computed(() => live.value && !paused.value && !holderStops() && !ended.value)
effect(() => {
  if (clockRunning.value && clockSince === null) clockSince = performance.now()
  if (!clockRunning.value && clockSince !== null) {
    clockBase = clockNow()
    clockSince = null
  }
})
setInterval(() => (elapsed.value = clockNow()), 100)

conn.on('lobby-update', (d) => {
  setTeams(d.teams)
  lobby.value = d
})
conn.on('state', (d) => {
  setTeams(d.lobby.teams)
  lobby.value = d.lobby
  title.value = d.configured?.title ?? ''
  roundNames.value = d.configured?.rounds ?? []
  auto.value = d.configured?.control === 'auto'
  round.value = d.round ?? null
  scores.value = scoreTable(d.scores)
  paused.value = !!d.paused
  holder.value = d.holder ?? null
  holderSince = performance.now()
  ended.value = d.trackEnd ?? null
  live.value = d.trackState === 'live' || d.trackState === 'ended'
  startedBefore = live.value ? d.track.index : -1
  // Set after the signals: the clock effect may already have run with the previous base.
  clockBase = d.elapsed ?? 0
  clockSince = clockRunning.value ? performance.now() : null
  elapsed.value = clockBase
  track.value = d.track ?? null
  pick.value = d.pick ?? null
  wagerRequest.value = d.wager ?? null
  tiebreak.value = d.tiebreak?.map(unitName) ?? null
  eliminated.value = (d.eliminated ?? []).map(unitName)
})
conn.on('theme-pick-request', (d) => {
  draft.value = null
  pick.value = d
  roundEnd.value = null
  track.value = null
})
conn.on('theme-picked', (d) => {
  banner.value = `Thème ${pick.value?.themes.find((th: Data) => th.id === d.theme)?.name ?? d.theme}, choisi par ${unitName(d)}`
  pick.value = null
})
conn.on('wager-request', (d) => {
  draft.value = null
  wagerRequest.value = d
  roundEnd.value = null
  track.value = null
})
conn.on('wagered', (d) => {
  if (!wagerRequest.value) return
  wagerRequest.value = {
    limits: wagerRequest.value.limits.map((l: Data) => (unitName(l) === unitName(d) ? { ...l, placed: true } : l)),
  }
})
conn.on('joker-used', (d) => (banner.value = `${unitName(d)} joue son joker : points doublés !`))
conn.on('round-end', (d) => (roundEnd.value = d))
conn.on('eliminated', (d) => {
  eliminated.value = [...eliminated.value, ...d.units.map(unitName)]
  if (d.units.length) banner.value = `Éliminé : ${d.units.map(unitName).join(', ')}`
})
conn.on('tiebreak', (d) => (tiebreak.value = d.units.map(unitName)))
// When the owner's own buzz ends its advantage, the news waits for its answer.
let openToAll = false
// ownerAlone: the theme owner still plays alone. shortcut: a TV reloaded mid-track goes by the clock only.
const ownerAlone = signal(false)
// briefing: a new track first shows what to find, for BRIEF ms, and its media waits.
const BRIEF = 4000
const briefing = signal(false)
let briefTimer = 0
conn.on('head-start-over', () => {
  ownerAlone.value = false
  if (holder.value) openToAll = true
  else banner.value = 'À tous de jouer !'
})
conn.on('configured', (d) => {
  title.value = d.title
  roundNames.value = d.rounds ?? []
  auto.value = d.control === 'auto'
})
conn.on('game-start', (d) => {
  // The cinematic opens the game; the first track waits for it, its clock only starts once this screen plays the media.
  cinematic.value = activated.value && !matchMedia('(prefers-reduced-motion: reduce)').matches
  title.value = d.title
  scores.value = {}
  results.value = null
  round.value = null
  eliminated.value = []
})
conn.on('team-draw', (d) => {
  setTeams(d.teams.map((t: Data) => t.team))
  scores.value = scoreTable(d.teams)
  eliminated.value = []
  // The ranking of the round before lists players who now play in teams.
  roundEnd.value = null
  draft.value = d
})
conn.on('team-split', (d) => {
  scores.value = scoreTable(d.results)
  eliminated.value = d.units.map(unitName)
})
conn.on('round-start', (d) => {
  round.value = d
  banner.value = ''
  roundBefore = { ...scores.value }
})
conn.on('track-start', (d) => {
  ownerAlone.value = !!d.owner && d.headStart > 0
  briefing.value = true
  clearTimeout(briefTimer)
  briefTimer = window.setTimeout(() => (briefing.value = false), BRIEF)
  draft.value = null
  clockBase = 0
  clockSince = null
  elapsed.value = 0
  live.value = false
  ended.value = null
  holder.value = null
  answeredBy.value = []
  foundBy.value = {}
  misses.value = []
  lockedUntil.value = {}
  verdict.value = null
  pick.value = null
  wagerRequest.value = null
  roundEnd.value = null
  track.value = d
})
conn.on('answered', (d) => {
  const who = d.team ?? d.name
  if (!answeredBy.value.includes(who)) answeredBy.value = [...answeredBy.value, who]
})
conn.on('timer-start', () => (live.value = true))
conn.on('buzz-accepted', (d) => {
  holder.value = d
  // A tie is drawn first (d.draw seconds): the answer countdown starts once the winner is named.
  const draw = (d.draw ?? 0) * 1000
  holderSince = performance.now() + draw
  verdict.value = null
  clearTimeout(drawTimer)
  drawing.value = draw ? d.candidates : null
  drawTimer = setTimeout(() => (drawing.value = null), draw)
})
// The gamemaster's verdict (or the automatic one) stays on screen a few seconds.
let verdictTimer: ReturnType<typeof setTimeout> | undefined
conn.on('answer-result', (d) => {
  holder.value = null
  if (openToAll) banner.value = 'À tous de jouer !'
  openToAll = false
  drawing.value = null
  verdict.value = d
  if (d.correct) {
    const found = { ...foundBy.value }
    ;(d.guesses?.length ? d.guesses : [d.guess]).forEach((g: string, i: number) => (found[g] = [{ ...d, answer: d.answers?.[g], points: i === 0 ? d.points : 0 }]))
    foundBy.value = found
  } else misses.value = [...misses.value, d]
  clearTimeout(verdictTimer)
  verdictTimer = setTimeout(() => (verdict.value = null), 4000)
})
conn.on('lockout', (d) => (lockedUntil.value = { ...lockedUntil.value, [unitName(d)]: clockNow() + d.duration }))
conn.on('track-end', (d) => {
  openToAll = false
  if (banner.value === 'À tous de jouer !') banner.value = ''
  // Answers typed on phones stay hidden during the track: the end tells who found what.
  const found: Record<string, Data[]> = { ...foundBy.value }
  const wrong: Record<string, Data> = {}
  for (const r of d.results ?? []) {
    const u = r.team ?? r.name
    if (r.correct) found[r.guess] = [...(found[r.guess] ?? []), r]
    else wrong[u] = { ...r, points: (wrong[u]?.points ?? 0) + r.points }
  }
  if (d.results) {
    foundBy.value = found
    misses.value = Object.values(wrong)
  }
  ended.value = d
  holder.value = null
})
conn.on('game-paused', () => (paused.value = true))
conn.on('game-resumed', () => {
  // The server gives the holder a full answer time again after a pause.
  holderSince = performance.now()
  paused.value = false
})
conn.on('score-update', (d) => (scores.value = { ...scores.value, [scoreKey(d)]: d.score }))
conn.on('game-end', (d) => {
  results.value = d
  draft.value = null
  track.value = null
  live.value = false
  // The podium replaces whatever was pending: a theme pick, wagers, the last round's ranking.
  pick.value = null
  wagerRequest.value = null
  roundEnd.value = null
})

export default function Host() {
  if (!activated.value) {
    // Browsers only allow sound after a user gesture on the page.
    return (
      <main
        class="host activate"
        onClick={() => (activated.value = true)}
      >
        <Banner />
        <p>Cliquez pour activer l'écran de jeu et le son</p>
      </main>
    )
  }
  if (cinematic.value) return <Cinematic />
  if (draft.value) return <TeamDraw d={draft.value} />
  return (
    <main class="host">
      {paused.value && (
        <div class="pause-screen">
          <p class="d">Pause</p>
          <p class="cap">En attente du maître du jeu</p>
        </div>
      )}
      {banner.value && <p class="banner toast">{banner.value}</p>}
      {tiebreak.value && <p class="banner">Mort subite : {tiebreak.value.join(' contre ')}</p>}
      {roundIntro.value ? (
        <>
          {roundEnd.value ? <Ranking data={roundEnd.value} /> : <TvBar middle={<span class="cap">{title.value}</span>} />}
          <RoundIntro d={roundIntro.value} after={!!roundEnd.value} />
        </>
      ) : roundEnd.value && !pick.value && !wagerRequest.value ? (
        <Ranking data={roundEnd.value} />
      ) : pick.value ? (
        <ThemePick />
      ) : wagerRequest.value ? (
        <Wagers />
      ) : track.value ? (
        <TrackView />
      ) : results.value ? (
        <Podium data={results.value} />
      ) : (
        <LobbyView />
      )}
    </main>
  )
}

// TvBar is the top bar of every TV screen: the name, what is going on, where we are.
// Launch cinematic: the seven strings of Linos' lyre are drawn, a hand plucks them in silence to the
// rhythm of the Seikilos song, the oldest Greek melody that survives whole, and the name rises on its
// last chord. Times are seconds from the start; the name follows the same clock in style.css (.cinematic).
const cinematic = signal(false)
// The scale of the song, an octave down for a warmer string: e g a b c# d e'.
const STRINGS = [164.81, 196, 220, 246.94, 277.18, 293.66, 329.63]
// Each pluck: string, time, strength. "Hoson zês, phainou": a e' e', c# d e' d; then the chord of a.
const PLUCKS: [number, number, number][] = [
  [2, 1.0, 0.8],
  [6, 1.26, 0.9],
  [6, 1.78, 1],
  [4, 2.56, 0.7],
  [5, 2.82, 0.75],
  [6, 3.08, 0.85],
  [5, 3.34, 0.9],
  [2, 4.2, 0.9],
  [4, 4.33, 0.85],
  [6, 4.48, 1],
]
const CINEMATIC_END = 8
const easeOut = (x: number) => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3

// pluckedString models a plucked string (Karplus-Strong): a burst of noise circulates in a loop as
// long as one period and loses its high end at each turn, like a gut string. No media file needed.
function pluckedString(ctx: AudioContext, freq: number, strength: number): AudioBuffer {
  const period = Math.round(ctx.sampleRate / freq)
  const loop = new Float32Array(period)
  for (let i = 0; i < period; i++) loop[i] = Math.random() * 2 - 1
  // A soft pluck with the finger: the burst is smoothed before it starts to ring.
  for (let pass = 0; pass < 8; pass++) for (let i = 0; i < period; i++) loop[i] = (loop[i] + loop[(i + 1) % period]) / 2
  const buffer = ctx.createBuffer(1, ctx.sampleRate * 4, ctx.sampleRate)
  const out = buffer.getChannelData(0)
  for (let i = 0; i < out.length; i++) {
    const at = i % period
    out[i] = loop[at] * strength
    loop[at] = 0.997 * 0.5 * (loop[at] + loop[(at + 1) % period])
  }
  return buffer
}

// lyre is where the plucked strings of an AudioContext sound: quiet, what brightness is left rounded off.
const lyres = new WeakMap<AudioContext, AudioNode>()
function lyre(audio: AudioContext): AudioNode {
  let master = lyres.get(audio)
  if (!master) {
    const gain = audio.createGain()
    gain.gain.value = 0.14
    const soften = audio.createBiquadFilter()
    soften.type = 'lowpass'
    soften.frequency.value = 2200
    gain.connect(soften).connect(audio.destination)
    lyres.set(audio, (master = gain))
  }
  return master
}

// pluck plays string s of the lyre, `at` seconds from now.
function pluck(audio: AudioContext, s: number, strength: number, at = 0) {
  const note = audio.createBufferSource()
  note.buffer = pluckedString(audio, STRINGS[s], strength)
  note.connect(lyre(audio))
  note.start(audio.currentTime + at)
}

// Team draw: the captains step forward one by one, each on a string of the lyre, then the players are
// dealt to them in turn, a note each, and the teams hold with their starting score. Quick, but every
// name is read out on the top line as it lands. A click or a key skips it; with reduced motion the
// teams show at once.
const draft = signal<Data | null>(null)
const CAPTAIN_STEP = 1400
const MEMBER_STEP = 550
const DRAFT_HOLD = 6000

function TeamDraw({ d }: { d: Data }) {
  const teams: Data[] = d.teams
  // The deal, in order: every captain, then one player per team in turn.
  const deal: { team: number; name: string; captain: boolean }[] = teams.map((t, i) => ({ team: i, name: t.captain, captain: true }))
  for (let row = 0; teams.some((t) => t.members.length > row); row++)
    teams.forEach((t, i) => t.members.length > row && deal.push({ team: i, name: t.members[row], captain: false }))
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches
  const [dealt, setDealt] = useState(still ? deal.length : 0)
  const audio = useRef<AudioContext | null>(null)
  useEffect(() => {
    const end = () => (draft.value = null)
    addEventListener('keydown', end)
    return () => {
      removeEventListener('keydown', end)
      audio.current?.close()
    }
  }, [])
  useEffect(() => {
    audio.current ??= new AudioContext()
    if (dealt === deal.length) {
      // The chord of a closes the draw, as it closes the launch.
      if (!still) [2, 4, 6].forEach((s, i) => pluck(audio.current!, s, 0.9, i * 0.13))
      const t = setTimeout(() => (draft.value = null), DRAFT_HOLD)
      return () => clearTimeout(t)
    }
    const next = deal[dealt]
    const t = setTimeout(
      () => {
        pluck(audio.current!, next.captain ? next.team % STRINGS.length : (dealt * 2) % STRINGS.length, next.captain ? 1 : 0.6)
        setDealt(dealt + 1)
      },
      dealt === 0 ? 900 : next.captain || deal[dealt - 1].captain ? CAPTAIN_STEP : MEMBER_STEP,
    )
    return () => clearTimeout(t)
  }, [dealt])

  const done = dealt === deal.length
  // The name just drawn stands out, until the teams are complete.
  const last = dealt > 0 && !done ? deal[dealt - 1] : null
  const shown = (team: number, name: string) => deal.findIndex((x) => x.team === team && x.name === name) < dealt
  return (
    <main class="host draft" onClick={() => (draft.value = null)}>
      <p class="cap muted">
        {done ? 'Les équipes sont faites' : !last || last.captain ? 'Tirage des capitaines' : 'Tirage des équipes'}
        {d.fair && ' · équipes équilibrées sur les scores'}
      </p>
      <p class="d now" aria-live="polite">
        {done ? 'À vous de jouer !' : !last ? '…' : last.captain ? `${last.name} est capitaine` : `${last.name} rejoint ${teams[last.team].captain}`}
      </p>
      <div class="teams" style={{ '--n': teams.length }}>
        {teams.map((t, i) => (
          <section key={t.team} class={shown(i, t.captain) ? 'team on' : 'team'}>
            <p class="cap muted">Capitaine</p>
            <h2 class={last?.team === i && last.captain ? 'new' : undefined}>
              <Glyph team={t.team} />
              {shown(i, t.captain) ? t.captain : '?'}
            </h2>
            <ul>
              {t.members.map((name: string) => (
                <li key={name} class={!shown(i, name) ? undefined : last?.team === i && last.name === name ? 'in new' : 'in'}>
                  {name}
                </li>
              ))}
            </ul>
            <p class={done ? 'start in' : 'start'}>
              {t.team} · départ à <strong>{t.score}</strong> pts
            </p>
          </section>
        ))}
      </div>
    </main>
  )
}

function Cinematic() {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const c = canvas.current!
    const g = c.getContext('2d')!
    const started = performance.now()
    let frame = 0
    const draw = () => {
      const t = (performance.now() - started) / 1000
      if (t >= CINEMATIC_END) {
        cinematic.value = false
        return
      }
      const w = (c.width = c.clientWidth * devicePixelRatio)
      const h = (c.height = c.clientHeight * devicePixelRatio)
      const top = h * 0.24
      const bottom = h * 0.76
      const color = getComputedStyle(c).color
      // The strings leave as the name comes.
      g.globalAlpha = 1 - easeOut((t - 5) / 1.1)
      STRINGS.forEach((_, i) => {
        const x = w / 2 + (i - 3) * w * 0.052
        // Drawn from the top, one after the other.
        const end = top + (bottom - top) * easeOut((t - i * 0.07) / 0.8)
        // A plucked string bows out between its two fixed ends and settles; plucks add up.
        let bow = 0
        let swing = 0
        for (const [s, at, strength] of PLUCKS) {
          if (s !== i || t < at) continue
          const amp = w * 0.012 * strength * Math.exp(-(t - at) / 0.7)
          bow += amp * Math.cos((t - at) * (38 + i * 5))
          swing += amp
        }
        g.strokeStyle = g.fillStyle = color
        // The eye sees a fast string as a faint lens: the space it sweeps.
        if (swing > 0.5) {
          g.save()
          g.globalAlpha *= 0.14
          g.beginPath()
          g.moveTo(x, top)
          g.quadraticCurveTo(x + swing * 2, (top + end) / 2, x, end)
          g.quadraticCurveTo(x - swing * 2, (top + end) / 2, x, top)
          g.fill()
          g.restore()
        }
        // Low strings are thicker.
        g.lineWidth = h * (0.0042 - i * 0.0004)
        g.beginPath()
        g.moveTo(x, top)
        g.quadraticCurveTo(x + bow * 2, (top + end) / 2, x, end)
        g.stroke()
      })
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    const end = () => (cinematic.value = false)
    addEventListener('keydown', end)
    return () => {
      cancelAnimationFrame(frame)
      removeEventListener('keydown', end)
    }
  }, [])
  return (
    <main class="host cinematic" onClick={() => (cinematic.value = false)}>
      <canvas ref={canvas} aria-hidden="true" />
      <h1 class="logo">Linos</h1>
    </main>
  )
}

function TvBar({ middle, right, warn }: { middle?: preact.ComponentChildren; right?: preact.ComponentChildren; warn?: boolean }) {
  return (
    <header class={warn ? 'tvbar warn' : 'tvbar'}>
      <span class="logo">Linos</span>
      {middle}
      <strong>{right}</strong>
    </header>
  )
}

followRoundIntro(conn)

// RoundIntro announces a round and how its answers are given; the gamemaster starts it.
function RoundIntro({ d, after }: { d: Data; after: boolean }) {
  return (
    <div class={after ? 'intro round-intro after' : 'intro round-intro'}>
      <p class="cap muted">
        {after ? 'Manche suivante' : `Manche ${d.index + 1}${roundNames.value.length ? ` / ${roundNames.value.length}` : ''}`} · {d.tracks} piste{d.tracks > 1 ? 's' : ''}
      </p>
      <p class="d" style={after ? undefined : { fontSize: `min(18vh, ${130 / Math.max(13, d.name.length)}vw)` }}>
        {d.name}
      </p>
      <p class="cap">{howToAnswer(d)}</p>
      {!after && (
        <ul class="rules">
          {explain(d).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <p class="muted">Le maître du jeu lance la manche</p>
    </div>
  )
}

const roundLabel = () => (round.value ? <span class="cap">{round.value.name}</span> : undefined)

function LobbyView() {
  const players: Data[] = lobby.value.players
  const ready = players.filter((p) => p.ready).length
  const teams: string[] = lobby.value.teams
  return (
    <>
      <TvBar middle={<span class="cap">{title.value}</span>} right={`${players.length} joueur${players.length > 1 ? 's' : ''}`} />
      <div class="lobby">
        {joinUrl.value ? <Qr url={joinUrl.value} caption="Scannez pour jouer" /> : <div />}
        <div class="team-columns">
          {[...teams, ''].map((team) => {
            const members = players.filter((p) => (p.team ?? '') === team)
            if (team === '' && members.length === 0) return null
            return (
              <section key={team} class={team ? '' : 'solo'}>
                <h2>
                  <Glyph team={team} />
                  {team || (teams.length ? 'Sans équipe' : 'Joueurs')}
                  <small>
                    {members.filter((p) => p.ready).length}/{members.length}
                  </small>
                </h2>
                <Players players={members} />
              </section>
            )
          })}
        </div>
      </div>
      <footer class="lobby-foot">
        <p>
          <span>
            <b class="d">{ready}</b> / {players.length} prêts
          </span>
          <span class="muted">Le maître du jeu lance la partie</span>
        </p>
        <div class="timebar">
          <span style={{ width: `${players.length ? (ready / players.length) * 100 : 0}%` }} />
        </div>
      </footer>
    </>
  )
}

function Players({ players }: { players: Data[] }) {
  return (
    <ul class="players">
      {players.map((p: Data) => (
        <li key={p.name}>
          <span>
            {p.name}
            {p.captain && <small class="inline"> capitaine</small>}
          </span>
          {p.connected === false ? <span class="warn">déconnecté</span> : p.ready ? <span class="good">✓ prêt</span> : <span class="muted">… pas prêt</span>}
        </li>
      ))}
    </ul>
  )
}

function ThemePick() {
  const p = pick.value
  // The team in big, sized to stay on one line; its captain, who holds the choice, under it.
  const unit = unitName(p.picker)
  const captain = p.picker.team && p.chooser
  return (
    <>
      <TvBar middle={roundLabel()} right="Choix du thème" />
      <h1 class="d pick-unit" style={{ fontSize: `min(18vh, ${130 / Math.max(8, unit.length)}vw)` }}>
        <Glyph team={p.picker?.team} />
        {unit}
      </h1>
      <p class="holder">{captain ? `${captain} choisit le thème…` : 'choisit le thème…'}</p>
      <ThemeLegend themes={p.themes} />
      <ul class="theme-tiles" style={{ '--n': p.themes.length }}>
        {byDifficulty(p.themes).map((th: Data) => (
          <li key={th.id} class={`d ${themeLevel(th, p.themes)}`}>
            {th.name}
          </li>
        ))}
      </ul>
    </>
  )
}

function Wagers() {
  const limits: Data[] = wagerRequest.value.limits
  return (
    <>
      <TvBar middle={roundLabel()} right={`${limits.filter((l) => l.placed).length} / ${limits.length} ont misé`} />
      <div class="board">
        <div>
          <h1 class="d">
            Faites
            <br />
            vos mises
          </h1>
          <p class="holder">{limits.some((l) => l.team) ? 'Chaque équipe' : 'Chacun'} mise jusqu'à {limits.length > 1 && limits.every((l) => l.max === limits[0].max) ? `${limits[0].max} points` : 'son score'}, en secret, sur son téléphone.</p>
          <p class="holder good">Juste : + la mise</p>
          <p class="holder bad">Raté : − la mise</p>
        </div>
        <ul class={limits.length > 8 ? 'wagers many' : 'wagers'}>
          {limits.map((l) => (
            <li key={unitName(l)} class={l.placed ? 'placed' : ''}>
              <span>
                <Glyph team={l.team} />
                {unitName(l)}
              </span>
              <span class="muted">{scores.value[unitName(l)] ?? 0} pts</span>
              {l.placed ? <span class="tag fill-good">✓ a misé</span> : <span class="tag warn">en attente</span>}
            </li>
          ))}
        </ul>
      </div>
    </>
  )
}

// Ranking between rounds: bars, points won in the round, places moved, eliminated teams struck out.
function Ranking({ data }: { data: Data }) {
  const rows: Data[] = data.results
  const max = Math.max(1, ...rows.map((r) => r.score))
  const before = Object.entries(roundBefore)
    .sort((a, b) => b[1] - a[1])
    .map((e) => e[0])
  return (
    <section class="ranking">
      <TvBar middle={<span class="cap">Fin de la manche {data.name}</span>} right={roundNames.value.length ? `${data.index + 1} / ${roundNames.value.length}` : undefined} />
      <h1 class="d">Classement</h1>
      <ol>
        {rows.map((r, i) => {
          const u = unitName(r)
          const out = eliminated.value.includes(u)
          const won = r.score - (roundBefore[u] ?? 0)
          const was = before.indexOf(u)
          const moved = was < 0 ? '' : was > i ? `▲ ${was - i}` : was < i ? `▼ ${i - was}` : '='
          return (
            <li key={u} class={out ? 'out' : i === 0 ? 'first' : ''} style={{ animationDelay: `${i * 0.12}s` }}>
              <span class="d">{i + 1}</span>
              <span class="who">
                <Glyph team={r.team} />
                {u}
              </span>
              <span class="bar">
                <i style={{ width: `${(Math.max(0, r.score) / max) * 100}%` }} />
              </span>
              <span class="d pts">{r.score}</span>
              <span class="delta">
                {out ? (
                  <span class="tag bad">Éliminée</span>
                ) : (
                  <>
                    {won !== 0 && <span class={won > 0 ? 'good' : 'bad'}>{won > 0 ? `+${won}` : won} </span>}
                    <span class="muted">{moved}</span>
                  </>
                )}
              </span>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

// Podium at the end of the game: the top three on steps, the others below, confetti for the winners.
function Podium({ data }: { data: Data }) {
  const rows: Data[] = data.results
  const aborted = data.reason === 'aborted'
  const confetti = useMemo(
    () =>
      Array.from({ length: 26 }, () => ({
        left: `${Math.random() * 100}%`,
        size: `${10 + Math.random() * 14}px`,
        delay: `${-Math.random() * 3.4}s`,
        duration: `${2.6 + Math.random() * 1.8}s`,
        opacity: 0.35 + Math.random() * 0.6,
      })),
    [],
  )
  const step = (r: Data | undefined, place: number) =>
    r && (
      <div class={`s${place}`}>
        <b>
          <Glyph team={r.team} />
          {unitName(r)}
        </b>
        <span class={place === 1 ? '' : 'muted'}>{r.score} pts</span>
        <div class="block d">{place}</div>
      </div>
    )
  return (
    <section class="podium">
      {!aborted && rows.length > 0 && (
        <div class="confetti" aria-hidden="true">
          {confetti.map((c, i) => (
            <i key={i} style={{ left: c.left, width: c.size, height: c.size, animationDelay: c.delay, animationDuration: c.duration, opacity: c.opacity }} />
          ))}
        </div>
      )}
      <TvBar middle={<span class="cap">{aborted ? 'Partie annulée' : 'Résultats finaux'}</span>} right={title.value} />
      {rows[0] && (
        <>
          <p class="cap muted">{aborted ? 'En tête à l’arrêt' : 'Et les gagnants sont…'}</p>
          <h1 class="d winner">
            <Glyph team={rows[0].team} />
            {unitName(rows[0])}
          </h1>
        </>
      )}
      <div class="steps">
        {step(rows[1], 2)}
        {step(rows[0], 1)}
        {step(rows[2], 3)}
      </div>
      {rows.length > 3 && (
        <ol class={rows.length > 17 ? 'rest many' : 'rest'} style={{ '--n': rows.length - 3 }}>
          {rows.slice(3).map((r, i) => {
            const out = eliminated.value.includes(unitName(r))
            return (
              <li key={unitName(r)} class={out ? 'out' : ''}>
                <span>
                  {i + 4}. <Glyph team={r.team} />
                  {out ? <s>{unitName(r)}</s> : unitName(r)}
                  {out && <span class="bad"> éliminée</span>}
                </span>
                <b>{r.score} pts</b>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}

// useJackets returns the pictures embedded in the tags of the given audio files, once loaded:
// a file without one is left out.
function useJackets(files: (string | undefined)[]) {
  const [found, setFound] = useState<string[]>([])
  const urls = files.filter((f): f is string => !!f && !VIDEO.test(f) && !IMAGE.test(f)).map((f) => f.replace('/media/', '/cover/'))
  const key = urls.join(' ')
  useEffect(() => {
    setFound([])
    const probes = urls.map((u) => {
      const img = new Image()
      img.onload = () => setFound((seen) => urls.filter((x) => x === u || seen.includes(x)))
      img.src = u
      return img
    })
    return () => probes.forEach((img) => (img.onload = null))
  }, [key])
  return found
}

// Verdict shows who was right or wrong, what they found and the points.
function Verdict({ d }: { d: Data }) {
  const who = d.team ? `${d.name} (${d.team})` : d.name
  const found: string[] = d.guesses?.length ? d.guesses : d.guess ? [d.guess] : []
  return (
    <p class={d.correct ? 'verdict good d' : 'verdict bad d'}>
      {d.correct ? `✔ ${who} : ${found.join(', ')}` : `✘ ${who} : raté`}
      {d.points ? ` ${d.points > 0 ? '+' : ''}${d.points}` : ''}
    </p>
  )
}

// Roulette spins a strip of the tied names and lands on the winner, the holder.
function Roulette({ names, winner, seconds }: { names: string[]; winner: string; seconds: number }) {
  // The longest name sets the size: every name stays on one row of the strip.
  const longest = Math.max(...names.map((n) => n.length))
  const strip = [...Array.from({ length: 12 }, (_, i) => names[i % names.length]), winner]
  return (
    <div class="roulette">
      <p>{names.length} buzz en même temps : Linos tire au sort…</p>
      <div class="window" style={{ fontSize: `min(20vh, ${150 / longest}vw)` }}>
        <ul class="strip d" style={{ '--rows': strip.length, '--spin': `${seconds}s` }}>
          {strip.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      </div>
      <ul class="candidates">
        {names.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </div>
  )
}

const mediaUrl = (name: string) => '/media/' + name.split('/').map(encodeURIComponent).join('/')

function TrackView() {
  const t = track.value
  const video = useRef<HTMLVideoElement>(null)
  const reported = useRef(startedBefore)
  // After the end, another file may play the outro: the whole song after its bass line alone.
  const outroFile = !!ended.value && !!t.outroMedia
  const src = outroFile ? t.outroMedia : t.media
  const effects = ended.value ? finalEffects(t.reveal, src) : effectsAt(t.reveal, elapsed.value)
  const steps: Data[] = t.reveal ?? []
  const stepsShown = ended.value ? steps.length : steps.filter((s) => s.at <= elapsed.value).length
  const locked = Object.entries(lockedUntil.value).filter(([, until]) => until > elapsed.value)
  // A track with nothing to look at (sound only) leaves its half of the screen to the standings.
  // Once the track has ended its jacket shows, and the one of the song played as outro: the
  // sample, then the hit made with it. A picture set by the pack comes first.
  const picture = VIDEO.test(src) || IMAGE.test(src) || !!effects.image
  const jackets = useJackets(ended.value && !effects.image ? [t.media, t.outroMedia] : [])
  const holding = !!holder.value && !drawing.value

  const reportStarted = () => {
    if (reported.current === t.index) return
    reported.current = t.index
    conn.send('media-started')
  }

  useEffect(() => {
    const v = video.current
    if (!v) return
    whenLoaded(v, () => {
      // Joining mid-track: resume the media where the server clock is.
      v.currentTime = t.start + (startedBefore === t.index ? clockNow() * t.playbackRate : 0)
      v.playbackRate = t.playbackRate
      if (!briefing.value) v.play().catch(() => {})
    })
  }, [t.index])

  // The outro file starts at its own position, at normal speed.
  useEffect(() => {
    const v = video.current
    if (!outroFile || !v) return
    whenLoaded(v, () => {
      v.currentTime = t.outroStart ?? 0
      v.play().catch(() => {})
    })
  }, [outroFile, t.index])

  // The media plays unless the game is paused or someone holds the hand, or its outro is over.
  const outroOver = useRef(false)
  useEffect(
    () =>
      effect(() => {
        const v = video.current
        if (!v) return
        if (briefing.value || paused.value || holderStops() || outroOver.current) v.pause()
        else v.play().catch(() => {})
      }),
    [t.index],
  )

  // After the end, the media keeps playing, unveiled, for its outro, then fades out and stops.
  useEffect(() => {
    const v = video.current
    if (!ended.value) outroOver.current = false
    if (!ended.value || !v) return
    const began = performance.now()
    const fade = () => {
      v.volume = outroVolume(t.outro ?? 0, (performance.now() - began) / 1000)
      if (v.volume > 0) return
      outroOver.current = true
      v.pause()
      clearInterval(id)
    }
    const id = setInterval(fade, 100)
    fade()
    return () => clearInterval(id)
  }, [!!ended.value, t.index])

  return (
    <>
      <TvBar
        warn={!!drawing.value}
        middle={drawing.value ? <span class="tag fill-warn">Égalité de buzz</span> : roundLabel()}
        right={`Piste ${t.roundTrack} / ${t.roundTracks}`}
      />
      {holder.value && drawing.value && <Roulette key={holderSince} names={drawing.value} winner={holder.value.name} seconds={holder.value.draw} />}
      {verdict.value && <Verdict d={verdict.value} />}
      <div class="board">
        <div class={picture ? '' : 'no-picture'}>
          {/* The holder shows in the left column: what is to find stays where it is. */}
          {holding && (
            <div class="hand" style={{ '--fit': `${70 / Math.max(11, holder.value.name.length)}vw` }}>
              <p class="d">{holder.value.name}</p>
              {holder.value.team && (
                <p class="cap">
                  <Glyph team={holder.value.team} />
                  {holder.value.team}
                </p>
              )}
              <p class="d sub">{t.via === 'device' ? 'répond sur son téléphone' : 'a la main !'}</p>
              {auto.value && <AnswerClock key={holderSince} total={holder.value.answerTime} since={holderSince} />}
            </div>
          )}
          <Stage
            key={`${t.index}${outroFile ? '-outro' : ''}`}
            src={src}
            effects={effects}
            imageUrl={mediaUrl}
            mediaRef={video}
            onStarted={outroFile ? undefined : reportStarted}
          />
          {jackets.length > 0 && (
            <p class="jackets">
              {jackets.map((j) => (
                <img key={j} src={j} alt="" />
              ))}
            </p>
          )}
          {steps.length > 0 && (
            <p class="reveal-steps">
              <span class="cap muted">
                Révélation {stepsShown} / {steps.length}
              </span>
              <span aria-hidden="true">
                {steps.map((_, i) => (
                  <i key={i} class={i < stepsShown ? 'on' : ''} />
                ))}
              </span>
            </p>
          )}
          {ended.value && <TrackPoints />}
          {(ended.value || !picture) && !holding && (
            <>
              <p class="cap muted">Classement</p>
              <Scores scores={withZeros(scores.value, lobby.value)} />
            </>
          )}
        </div>
        <div>
          {t.owner && (
            <p class="tag">
              <Glyph team={t.owner.team} />
              Thème de {unitName(t.owner)}
            </p>
          )}
          {!live.value && !ended.value && (
            <div class="intro brief">
              <p class="cap">{t.theme ?? round.value?.name ?? 'Prêts ?'}</p>
              <p class="cap muted">À trouver</p>
              {t.guesses.map((g: Data) => (
                <p class="d" key={g.label} style={{ fontSize: `min(11vh, ${62 / Math.max(8, ...t.guesses.map((x: Data) => x.label.length))}vw)` }}>
                  {g.label}
                </p>
              ))}
            </div>
          )}
          {live.value && !ended.value && (
            <>
              <p>
                {t.mode === 'buzz' && clockRunning.value && !holder.value && <span class="tag fill-good">{ownerAlone.value ? `✓ Buzz : ${unitName(t.owner)} seul` : '✓ Buzz ouverts'}</span>}
              </p>
              <div class={holder.value ? 'clock held' : 'clock'}>
                <span class="d countdown">{Math.max(0, Math.ceil(t.duration - elapsed.value))}</span>
                {clockRunning.value && (
                  <span class="eq" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                    <i />
                    <i />
                    <i />
                    <i />
                  </span>
                )}
              </div>
              <TimeBar left={t.duration - elapsed.value} total={t.duration} />
            </>
          )}
          {ended.value ? (
            <TrackAnswers guesses={ended.value.guesses} />
          ) : (
            <>
              <ul class="to-find">
                {t.guesses.map((g: Data) => {
                  const f = foundBy.value[g.label]?.[0]
                  return (
                    <li key={g.label} class={f ? 'yes' : ''}>
                      {f ? `✓ ${g.label} : ${f.answer ?? ''}` : `${g.label} ?`}
                      {f && <small> {f.team ?? f.name}</small>}
                    </li>
                  )
                })}
              </ul>
              {answeredBy.value.length > 0 && <p>Ont répondu : {answeredBy.value.join(', ')}</p>}
              {(t.hints ?? [])
                .filter((h: Data) => h.at <= elapsed.value)
                .map((h: Data, i: number) => (
                  <p class="hint" key={h.at}>
                    <b class="cap">Indice {i + 1}</b>
                    {h.text.replace(/^indice\s*\d*\s*:\s*/i, '')}
                  </p>
                ))}
              {locked.length > 0 && (
                <p class="muted">
                  Bloqués :{' '}
                  {locked.map(([u, until]) => (
                    <span key={u}>
                      {' '}
                      {u} {Math.ceil(until - elapsed.value)} s
                    </span>
                  ))}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </>
  )
}

// TrackAnswers reveals each guess and who found it.
function TrackAnswers({ guesses }: { guesses: Data[] }) {
  return (
    <>
      <ul class="found">
        {guesses.map((g) => {
          const fs = foundBy.value[g.label] ?? []
          return (
            <li key={g.label} class={fs.length ? 'yes' : ''}>
              <span class={fs.length ? 'good' : 'muted'}>{fs.length ? '✓' : '–'}</span>
              <span class="cap muted">{g.label}</span>
              <b>{g.type === 'text' ? g.answers[0] : String(g.answer)}</b>
              {fs.length ? (
                <span>
                  {fs.map((f) => (
                    <span key={f.name}>
                      <Glyph team={f.team} />
                      {f.name} {f.points > 0 && <b class="good">+{f.points}</b>}{' '}
                    </span>
                  ))}
                </span>
              ) : (
                <span class="muted">personne</span>
              )}
            </li>
          )
        })}
      </ul>
      {misses.value.length > 0 && (
        <>
          <p class="cap muted">Mauvaises réponses</p>
          {misses.value.map((m, i) => (
            <p key={i}>
              <span class="bad">✘</span> <Glyph team={m.team} />
              {m.name} {m.points < 0 && <b class="bad">{m.points}</b>}
            </p>
          ))}
        </>
      )}
    </>
  )
}

// TrackPoints sums what each team won on this track.
function TrackPoints() {
  const won: Record<string, number> = {}
  for (const d of [...Object.values(foundBy.value).flat(), ...misses.value]) won[d.team ?? d.name] = (won[d.team ?? d.name] ?? 0) + (d.points ?? 0)
  const rows = Object.entries(won).filter(([, p]) => p !== 0)
  if (rows.length === 0) return null
  return (
    <>
      <p class="cap muted">Points de cette piste</p>
      <ul class="scores">
        {rows.map(([u, p]) => (
          <li key={u}>
            <span>
              <Glyph team={lobby.value.teams.includes(u) ? u : null} />
              {u}
            </span>
            <b class={p > 0 ? 'good' : 'bad'}>{p > 0 ? `+${p}` : p}</b>
          </li>
        ))}
      </ul>
    </>
  )
}
