import { computed, effect, signal } from '@preact/signals'
import { useState } from 'preact/hooks'
import { explain } from './rounds'
import { connect, store, type Data } from './ws'
import { AnswerClock, Answers, Banner, Glyph, Results, TimeBar, chooserName, scoreKey, scoreTable, followRoundIntro, howToAnswer, roundIntro, setTeams, signed, themeLevel, byDifficulty, ThemeLegend, unitName } from './ui'

const TOKEN = 'linos-player'
// A reconnection invite (QR code shown by control) replaces a lost token, once.
let invite = new URLSearchParams(location.search).get('invite')
const conn = connect('player', () => (invite ? { invite } : { token: store(TOKEN) ?? '' }))

const me = signal('')
const pendingName = signal('')
const state = signal('lobby')
const lobby = signal<Data>({ players: [], teams: [] })
const track = signal<Data>(null)
const ended = signal<Data>(null)
const holder = signal<Data>(null)
const canBuzz = signal(false)
// drawing holds the winner's name while the TV spins a tie; holderSince starts the answer countdown,
// shown to the holder in auto control, where the time is enforced.
const drawing = signal(false)
const auto = signal(false)
let holderSince = 0
let drawTimer: ReturnType<typeof setTimeout> | undefined
const paused = signal(false)
const feedback = signal('')
// result is this phone's last answer, shown big: found and the points, or missed.
const result = signal<Data>(null)
// Points this phone won or lost on the track, one entry per answer: the end of the track sums them.
const gained = signal<number[]>([])
const scores = signal<Record<string, number>>({})
const results = signal<Data>(null)
const kicked = signal(false)
// Phone answers: whether the track clock runs, the guesses this phone no longer answers
// (answered in simultaneous mode, found in buzz mode) and whether the holder already sent an answer.
const live = signal(false)
const done = signal<string[]>([])
const sent = signal(false)
const tick = signal(0)
// buzzNote says why the buzzer is closed for this phone after a wrong answer of its team.
const buzzNote = signal('')
// Track time until which this phone's team may not buzz after a wrong answer.
const lockedUntil = signal(0)
// Round features: theme pick, wagers, jokers, eliminations, tiebreak and the last round notice.
const pick = signal<Data>(null)
const wagerRequest = signal<Data>(null)
const wagered = signal(false)
const jokers = signal(0)
const doubled = signal(false)
const eliminated = signal<string[]>([])
const tiebreak = signal<string[] | null>(null)
const notice = signal('')
// MyTeam tells a player their team, its captain and their teammates, when a round is announced.
function MyTeam() {
  const players: Data[] = lobby.value.players
  const team = players.find((p) => p.name === me.value)?.team
  if (!team) return null
  const captain = players.find((p) => p.team === team && p.captain)?.name
  const mates = players.filter((p) => p.team === team && p.name !== me.value && p.name !== captain)
  return (
    <p class="my-team">
      <Glyph team={team} />
      <b>{team}</b>
      <br />
      {captain === me.value ? 'Vous êtes capitaine' : `Capitaine : ${captain}`}
      {mates.length > 0 && ` · avec ${mates.map((p) => p.name).join(', ')}`}
    </p>
  )
}

const myUnit = () => lobby.value.players.find((p: Data) => p.name === me.value)?.team || me.value
setInterval(() => tick.value++, 250)

// Track clock, as on the TV: it stops during pauses and while a player answers, so the countdown,
// the lockout and the choices shown after a delay follow the server's clock.
let clockBase = 0
let clockSince: number | null = null
const clockNow = () => clockBase + (clockSince === null ? 0 : (performance.now() - clockSince) / 1000)
const clockRunning = computed(() => live.value && !paused.value && !(holder.value && track.value?.pauseOnBuzz !== false))
effect(() => {
  if (clockRunning.value && clockSince === null) clockSince = performance.now()
  if (!clockRunning.value && clockSince !== null) {
    clockBase = clockNow()
    clockSince = null
  }
})

conn.on('welcome', (d) => {
  store(TOKEN, d.token)
  if (invite) history.replaceState(null, '', '/play')
  invite = null
  me.value = d.name
  state.value = d.state
})
conn.on('state', (d) => {
  setTeams(d.lobby.teams)
  state.value = d.state
  lobby.value = d.lobby
  track.value = d.track ?? null
  ended.value = d.trackEnd ?? null
  holder.value = d.holder ?? null
  holderSince = performance.now()
  drawing.value = false
  auto.value = d.configured?.control === 'auto'
  canBuzz.value = !!d.canBuzz
  paused.value = !!d.paused
  scores.value = scoreTable(d.scores)
  live.value = d.trackState === 'live'
  done.value = (d.track?.mode === 'simultaneous' ? d.answered : d.found) ?? []
  sent.value = !!d.holder && !d.canAnswer
  pick.value = d.pick ?? null
  wagerRequest.value = d.wager ?? null
  wagered.value = !!d.wager?.limits.find((l: Data) => unitName(l) === myUnit())?.placed
  jokers.value = d.jokers ?? jokers.value
  doubled.value = !!d.doubled
  eliminated.value = (d.eliminated ?? []).map(unitName)
  tiebreak.value = d.tiebreak?.map(unitName) ?? null
  // Set after the signals: the clock effect may already have run with the previous base.
  clockBase = d.elapsed ?? 0
  clockSince = clockRunning.value ? performance.now() : null
})
conn.on('theme-pick-request', (d) => {
  // The previous track leaves the screen: only the pick shows.
  track.value = null
  ended.value = null
  pick.value = d
  notice.value = ''
  result.value = null
  feedback.value = ''
})
// themeName gives the name of a theme offered in the pick, known by its id.
const themeName = (id: string) => pick.value?.themes.find((th: Data) => th.id === id)?.name ?? id
conn.on('theme-picked', (d) => {
  notice.value = `Thème « ${themeName(d.theme)} » choisi par ${unitName(d)}`
  pick.value = null
})
conn.on('wager-request', (d) => {
  track.value = null
  ended.value = null
  wagerRequest.value = d
  wagered.value = false
  result.value = null
  feedback.value = ''
})
conn.on('wagered', (d) => {
  if (unitName(d) === myUnit()) wagered.value = true
})
conn.on('joker-used', (d) => {
  if (unitName(d) !== myUnit()) return
  jokers.value--
  doubled.value = true
})
conn.on('eliminated', (d) => (eliminated.value = [...eliminated.value, ...d.units.map(unitName)]))
conn.on('tiebreak', (d) => (tiebreak.value = d.units.map(unitName)))
conn.on('team-draw', (d) => {
  scores.value = scoreTable(d.teams)
  jokers.value = d.jokers
  doubled.value = false
  eliminated.value = []
})
conn.on('team-split', (d) => {
  scores.value = scoreTable(d.results)
  jokers.value = d.jokers[me.value] ?? 0
  doubled.value = false
  eliminated.value = d.units.map(unitName)
})
conn.on('round-end', (d) => (notice.value = `Fin de la manche ${d.name}`))
conn.on('lobby-update', (d) => {
  setTeams(d.teams)
  lobby.value = d
  if (d.state === 'lobby' || d.state === 'ready') state.value = d.state
  if (pendingName.value && d.players.some((p: Data) => p.name === pendingName.value)) {
    me.value = pendingName.value
    pendingName.value = ''
  }
})
// During a game the screen stays on: a locked phone loses its connection. Browsers allow it on HTTPS
// (and localhost) only; on a plain-HTTP local network the server's grace covers short locks.
let wakeLock: WakeLockSentinel | null = null
async function keepAwake() {
  if (state.value !== 'in-progress' || wakeLock || document.hidden || !navigator.wakeLock) return
  try {
    wakeLock = await navigator.wakeLock.request('screen')
    wakeLock.addEventListener('release', () => (wakeLock = null))
  } catch {
    // refused (battery saver, no user gesture yet): the grace still applies
  }
}
effect(() => {
  if (state.value === 'in-progress') keepAwake()
  else wakeLock?.release()
})
document.addEventListener('visibilitychange', keepAwake)

// What the server refuses, said to a player. A guess found meanwhile by someone else is not worth a word.
const REFUSALS: Record<string, string> = {
  'unknown-guess': '',
  'wrong-state': 'Trop tard, ou pas encore le moment.',
  'not-allowed': 'Vous ne pouvez pas jouer cette piste.',
  locked: 'Vous êtes bloqué quelques secondes.',
  'no-buzz': 'On ne buzze pas sur cette piste.',
  'no-joker': 'Plus de joker disponible.',
  'invalid-wager': 'Mise impossible : entre 0 et votre score.',
  'not-your-pick': "Ce n'est pas à vous de choisir.",
  'not-your-turn': "Ce n'est pas votre tour.",
  'name-taken': 'Ce pseudonyme est déjà pris.',
  'invalid-name': 'Pseudonyme invalide.',
  'teams-fixed': 'Choisissez une des équipes proposées.',
  'too-many-teams': "Trop d'équipes : rejoignez-en une.",
  'oral-answers': 'Sur cette manche, on répond à voix haute.',
}
let errorTimer: ReturnType<typeof setTimeout> | undefined
conn.on('error', (d) => {
  pendingName.value = ''
  conn.error.value = REFUSALS[d.code] ?? conn.error.value
  // A refusal is news: it leaves by itself.
  clearTimeout(errorTimer)
  errorTimer = setTimeout(() => (conn.error.value = ''), 6000)
  // Teammates answering at the same time: not an error for them.
  // or answering just as the track ends.
  if (d.code === 'wrong-state' && ended.value) conn.error.value = ''
  if (d.code === 'team-answered') {
    conn.error.value = ''
    feedback.value = 'Votre équipe a déjà répondu.'
  }
  // Stale invite: join with the stored token instead; conn.error tells why.
  if (d.code === 'invalid-invite') {
    invite = null
    history.replaceState(null, '', '/play')
    conn.send('join', { token: store(TOKEN) ?? '' })
  }
})
conn.on('game-start', (d) => {
  state.value = 'in-progress'
  results.value = null
  scores.value = {}
  jokers.value = d.jokers
  eliminated.value = []
  tiebreak.value = null
})
conn.on('track-start', (d) => {
  track.value = d
  notice.value = ''
  ended.value = null
  holder.value = null
  canBuzz.value = false
  feedback.value = ''
  result.value = null
  live.value = false
  done.value = []
  gained.value = []
  sent.value = false
  lockedUntil.value = 0
  buzzNote.value = d.owner && d.headStart > 0 && unitName(d.owner) !== myUnit() ? `${unitName(d.owner)} joue d'abord seul sur son thème` : ''
  pick.value = null
  wagerRequest.value = null
  clockBase = 0
  clockSince = null
})
conn.on('timer-start', () => (live.value = true))
followRoundIntro(conn)
conn.on('buzz-available', () => {
  canBuzz.value = true
  buzzNote.value = ''
})
conn.on('buzz-blocked', () => (canBuzz.value = false))
conn.on('buzz-accepted', (d) => {
  holder.value = d
  canBuzz.value = false
  sent.value = false
  result.value = null
  const draw = (d.draw ?? 0) * 1000
  holderSince = performance.now() + draw
  clearTimeout(drawTimer)
  drawing.value = draw > 0
  drawTimer = setTimeout(() => {
    drawing.value = false
    // The answer may be settled before the spin ends.
    if (holder.value === d && d.name === me.value) navigator.vibrate?.(300)
  }, draw)
})
conn.on('answer-result', (d) => {
  holder.value = null
  const simultaneous = track.value?.mode === 'simultaneous'
  const found: string[] = d.guesses?.length ? d.guesses : [d.guess]
  // A gamemaster may validate several guesses at once.
  if (d.correct || (simultaneous && d.final)) done.value = [...done.value, ...found]
  const myTeam = lobby.value.players.find((p: Data) => p.name === me.value)?.team
  if (!simultaneous && !d.correct && (d.name === me.value || (myTeam && d.team === myTeam)))
    buzzNote.value = track.value?.rebound === 'others' ? 'Mauvaise réponse de votre équipe : la main passe aux autres' : 'Votre équipe a déjà tenté sa chance'
  if (d.name !== me.value && simultaneous && myTeam && d.team === myTeam) {
    feedback.value = `${d.name} a répondu pour l'équipe : ${d.correct ? `bon ! +${d.points}` : 'raté'}`
    return
  }
  if (d.name !== me.value) return
  feedback.value = ''
  result.value = { ...d, found }
  gained.value = [...gained.value, d.points ?? 0]
})
conn.on('lockout', (d) => {
  if (unitName(d) !== myUnit()) return
  canBuzz.value = false
  lockedUntil.value = clockNow() + d.duration
})
conn.on('track-end', (d) => {
  ended.value = d
  holder.value = null
  canBuzz.value = false
  live.value = false
  doubled.value = false
})
conn.on('game-paused', () => {
  paused.value = true
  canBuzz.value = false
})
conn.on('game-resumed', () => {
  // The server gives the holder a full answer time again after a pause.
  holderSince = performance.now()
  paused.value = false
})
conn.on('configured', (d) => (auto.value = d.control === 'auto'))
conn.on('score-update', (d) => (scores.value = { ...scores.value, [scoreKey(d)]: d.score }))
conn.on('game-end', (d) => {
  results.value = d
  track.value = null
  state.value = 'lobby'
})
conn.on('kicked', (d) => {
  if (d.name !== me.value) return
  kicked.value = true
  store(TOKEN, null)
  conn.stop()
})

export default function Play() {
  if (kicked.value) {
    return (
      <main class="play">
        <h1 class="d">Exclu</h1>
        <p class="lead">Vous avez été exclu de la partie.</p>
      </main>
    )
  }
  return (
    <main class="play">
      {!conn.connected.value && <p class="banner">Reconnexion…</p>}
      {conn.error.value && (
        <p class="error" onClick={() => (conn.error.value = '')}>
          {conn.error.value}
        </p>
      )}
      {!me.value ? <Identify /> : state.value === 'lobby' || state.value === 'ready' ? <Lobby /> : <Game />}
    </main>
  )
}

// Header shows who this phone plays for, its points and rank, on every screen of a game.
function Header() {
  const mine = lobby.value.players.find((p: Data) => p.name === me.value)
  const unit = myUnit()
  const score = scores.value[unit] ?? 0
  const rank = Object.values(scores.value).filter((s) => s > score).length + 1
  return (
    <header class="phh">
      <span class="who">
        <Glyph team={mine?.team} />
        {mine?.team ? `${mine.team} · ${me.value}` : me.value}
      </span>
      <span class="pts">
        {score} pts{Object.values(scores.value).some((s) => s !== 0) && ` · ${rank}${rank === 1 ? 'er' : 'e'}`}
      </span>
    </header>
  )
}

function Identify() {
  const submit = (e: Event) => {
    e.preventDefault()
    const name = (new FormData(e.target as HTMLFormElement).get('name') as string).trim()
    pendingName.value = name
    conn.send('identify', { name })
  }
  return (
    <form onSubmit={submit}>
      <Banner />
      <h1 class="d">Bienvenue</h1>
      <label class="lead">
        Votre pseudo
        <input name="name" maxLength={32} required autoFocus />
      </label>
      <button class="big primary">Rejoindre</button>
    </form>
  )
}

function Lobby() {
  const mine = lobby.value.players.find((p: Data) => p.name === me.value)
  const mates: Data[] = lobby.value.players.filter((p: Data) => (mine?.team ? p.team === mine.team : p.name === me.value))
  const connected: Data[] = lobby.value.players.filter((p: Data) => p.connected)
  const joinTeam = (e: Event) => {
    e.preventDefault()
    conn.send('join-team', { team: new FormData(e.target as HTMLFormElement).get('team') })
  }
  return (
    <>
      <Header />
      {results.value && <Results data={results.value} />}
      <h1 class="d">{results.value ? 'Partie terminée' : 'Ça va commencer'}</h1>
      <p class="lead">
        {results.value ? 'Restez pour la suivante : dites quand vous êtes prêt.' : 'Regardez le grand écran. Le maître du jeu lance dès que tout le monde est prêt.'}
      </p>
      {lobby.value.teams.length > 0 && (
        <div class="team-choice">
          {lobby.value.teams.map((t: string) => (
            <button key={t} class={mine?.team === t ? 'selected' : ''} onClick={() => conn.send('join-team', { team: t })}>
              <Glyph team={t} />
              {t}
            </button>
          ))}
        </div>
      )}
      {!lobby.value.teamsFixed && (
        <form onSubmit={joinTeam} class="team">
          <input name="team" placeholder={lobby.value.teams.length ? 'Ou une nouvelle équipe' : 'Équipe (facultatif)'} maxLength={32} />
          <button>Valider l'équipe</button>
        </form>
      )}
      {mine?.team && (
        <>
          <ul class="mates">
            {mates.map((p) => (
              <li key={p.name}>
                {p.name === me.value ? <b>{p.name} (vous)</b> : <span>{p.name}</span>}
                {p.ready ? <span class="good">✓ prêt</span> : <span class="muted">… pas prêt</span>}
              </li>
            ))}
          </ul>
          <p class="lead">
            <small>
              {mine.captain
                ? 'Vous êtes capitaine : vous choisirez les thèmes pour votre équipe.'
                : `Capitaine : ${lobby.value.players.find((p: Data) => p.team === mine.team && p.captain)?.name ?? '—'}, qui choisit les thèmes.`}
            </small>
          </p>
        </>
      )}
      <p class="lead">
        {connected.filter((p) => p.ready).length} / {connected.length} joueurs prêts
      </p>
      <button class={mine?.ready ? 'big ok ready' : 'big primary'} aria-pressed={!!mine?.ready} onClick={() => conn.send('ready', { ready: !mine?.ready })}>
        {mine?.ready ? 'Prêt ✓' : 'Je suis prêt'}
      </button>
      {mine?.ready && <p class="lead">Touchez pour annuler.</p>}
    </>
  )
}

// The whole screen says whether to speak: green when your team has the hand, red when another one does.
effect(() => {
  const h = drawing.value ? null : holder.value
  const team = lobby.value.players.find((p: Data) => p.name === me.value)?.team
  document.body.dataset.turn = !h ? '' : h.name === me.value || (team && h.team === team) ? 'go' : 'wait'
})

function Game() {
  void tick.value // the countdown and the lockout redraw
  const t = track.value
  const mine = lobby.value.players.find((p: Data) => p.name === me.value)
  const mineHolds = !drawing.value && holder.value?.name === me.value
  const simultaneous = t?.mode === 'simultaneous'
  const unitLabel = myUnit()
  const isOut = eliminated.value.includes(unitLabel)
  const out = isOut || (tiebreak.value !== null && !tiebreak.value.includes(unitLabel))
  const canAnswer = !out && t && live.value && !paused.value && t.via === 'device' && (simultaneous || (mineHolds && !sent.value))
  const beforeTrack = !!pick.value || !!wagerRequest.value || (t && !live.value && !ended.value)
  const myLimit = wagerRequest.value?.limits.find((l: Data) => unitName(l) === unitLabel)
  // Guesses still open for this phone: not found yet (buzz), not answered yet (simultaneous).
  const toFind: string[] = ended.value ? [] : (t?.guesses ?? []).map((g: Data) => g.label).filter((l: string) => !done.value.includes(l))
  const played = clockNow()
  const locked = lockedUntil.value - played
  const intro = roundIntro.value
  // A round is announced: nothing of the previous track stays on screen.
  if (intro)
    return (
      <>
        <Header />
        {paused.value && <h1 class="d">Pause</h1>}
        <p class="lead">
          Manche {intro.index + 1} · {intro.tracks} piste{intro.tracks > 1 ? 's' : ''}
        </p>
        <h1 class="d">{intro.name}</h1>
        <p>
          <b>{howToAnswer(intro)}</b>
        </p>
        <MyTeam />
        <ul class="rules">
          {explain(intro).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <p class="lead">Le maître du jeu lance la manche.</p>
      </>
    )
  return (
    <>
      <Header />
      {paused.value && <h1 class="d">Pause</h1>}
      {notice.value && <p class="lead">{notice.value}</p>}
      {tiebreak.value && <p class="banner">Mort subite : {tiebreak.value.join(' contre ')}</p>}
      {out && (
        <>
          <p class="tag bad">✘ {isOut ? 'Éliminés' : 'Hors du départage'}</p>
          <h1 class="d">Vous êtes spectateurs</h1>
          <p class="lead">Restez, le meilleur reste à venir : suivez sur le grand écran.</p>
          <ul class="live-scores">
            {Object.entries(scores.value)
              .sort((a, b) => b[1] - a[1])
              .map(([u, s]) => (
                <li key={u}>
                  <span>
                    <Glyph team={lobby.value.teams.includes(u) ? u : null} />
                    {u}
                  </span>
                  <b>{s}</b>
                </li>
              ))}
          </ul>
        </>
      )}
      {pick.value &&
        (pick.value.chooser === me.value ? (
          <div class={pick.value.themes.length > 6 ? 'choices many' : 'choices'}>
            <h1 class="d">Choisissez le thème</h1>
            <ThemeLegend themes={pick.value.themes} />
            {byDifficulty(pick.value.themes).map((th: Data) => (
              <button key={th.id} class={themeLevel(th, pick.value.themes)} onClick={() => conn.send('pick-theme', { theme: th.id })}>
                {th.name}
              </button>
            ))}
          </div>
        ) : (
          <div>
            <h1 class="d">Choix du thème</h1>
            <p class="lead">
              {unitName(pick.value.picker) === unitLabel && pick.value.picker.team
                ? `${pick.value.chooser} choisit le thème pour votre équipe…`
                : `${chooserName(pick.value)} choisit le thème…`}
            </p>
            <p class="note">Thèmes : {pick.value.themes.map((th: Data) => th.name).join(' · ')}</p>
          </div>
        ))}
      {myLimit && !wagered.value && <Wager max={myLimit.max} />}
      {wagerRequest.value && wagered.value && (
        <>
          <h1 class="d">Mise enregistrée</h1>
          <p class="lead">En attente des autres {mine?.team ? 'équipes' : 'joueurs'}.</p>
        </>
      )}
      {!out && beforeTrack && jokers.value > 0 && !doubled.value && (
        <button class="big" onClick={() => conn.send('use-joker', { type: 'double' })}>
          ×2 Joker : points doublés ({jokers.value})
        </button>
      )}
      {doubled.value && <p class="tag">×2 Joker joué : points doublés sur cette piste</p>}
      {t && (
        <>
          <p class="trackline">
            <span>
              Piste {t.roundTrack} / {t.roundTracks}
            </span>
            {live.value && (
              <span>
                <b>{Math.max(0, Math.ceil(t.duration - played))}</b> s
              </span>
            )}
          </p>
          {live.value && <TimeBar left={t.duration - played} total={t.duration} />}
          {toFind.length > 0 && !canAnswer && <p class="to-find-line">À trouver : {toFind.join(' · ')}</p>}
        </>
      )}
      {t?.via !== 'device' &&
        t?.guesses
          .filter((g: Data) => g.choices)
          .map((g: Data) => (
            <p key={g.label} class="lead">
              {g.label} : {g.choices.join(' · ')}
            </p>
          ))}
      {holder.value && drawing.value && (
        <div class="turn">
          <h1 class="d">Égalité</h1>
          <p>Tirage au sort sur le grand écran…</p>
        </div>
      )}
      {holder.value && !drawing.value && (
        <div class="turn">
          {mineHolds ? (
            <>
              <h1 class="d">À vous !</h1>
              <p>{t?.via === 'device' ? 'Répondez ci-dessous.' : 'Répondez à voix haute.'}</p>
              {auto.value && <AnswerClock key={holderSince} total={holder.value.answerTime} since={holderSince} />}
            </>
          ) : mine?.team && holder.value.team === mine.team ? (
            <>
              <h1 class="d">Votre équipe</h1>
              <p>{holder.value.name} a la main.</p>
            </>
          ) : (
            <>
              <h1 class="d">Stop</h1>
              <p>
                {holder.value.name}
                {holder.value.team && ` (${holder.value.team})`} a la main.
              </p>
            </>
          )}
        </div>
      )}
      {result.value && <Result d={result.value} />}
      {feedback.value && <p class="feedback">{feedback.value}</p>}
      {canAnswer && toFind.length > 0 && <AnswerForm played={played} />}
      {simultaneous && live.value && toFind.length === 0 && !out && <p class="lead">Réponses envoyées, en attente de la fin de la piste.</p>}
      {t && !simultaneous && !out && !holder.value && (
        <button class="buzz d" disabled={!canBuzz.value} onPointerDown={() => conn.send('buzz')}>
          {canBuzz.value ? (
            <>
              Buzz
              <small>Touchez n'importe où</small>
            </>
          ) : locked > 0 && live.value ? (
            <>
              Bloqué
              <span class="count">{Math.ceil(locked)} s</span>
              <small>Mauvaise réponse de votre équipe. Le buzz revient tout seul.</small>
            </>
          ) : (
            <>
              Buzz
              <small>{paused.value ? 'Partie en pause' : live.value ? buzzNote.value || 'Buzz fermé' : ended.value ? 'Piste terminée' : 'Attendez l’extrait'}</small>
            </>
          )}
        </button>
      )}
      {ended.value && gained.value.length > 1 && <p class="lead">Total de la piste : {signed(gained.value.reduce((a, b) => a + b, 0))}</p>}
      {ended.value && <Answers guesses={ended.value.guesses} />}
    </>
  )
}

// Result shows this phone's answer, found or missed, with the points.
function Result({ d }: { d: Data }) {
  // An answer given aloud names no element.
  const what = d.found.filter(Boolean).join(' · ')
  return (
    <div class={d.correct ? 'result yes' : 'result no'}>
      <span class="d">{d.correct ? 'Trouvé' : 'Raté'}</span>
      {d.points !== 0 && <span class="d"> {d.points > 0 ? `+${d.points}` : d.points}</span>}
      <p>{d.correct ? what : d.remaining > 0 ? `Encore ${d.remaining} essai${d.remaining > 1 ? 's' : ''}` : what ? `Plus d’essai pour : ${what}` : 'Plus d’essai sur cette piste'}</p>
    </div>
  )
}

// Wager picks a stake with big buttons: −, +, nothing, half, all.
function Wager({ max }: { max: number }) {
  const [amount, setAmount] = useState(0)
  const set = (n: number) => setAmount(Math.max(0, Math.min(max, Math.round(n))))
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        conn.send('wager', { amount })
      }}
    >
      <h1 class="d">Votre mise</h1>
      <p class="lead">
        <span class="good">Juste : + la mise</span> · <span class="bad">Raté : − la mise</span>
      </p>
      <label class="lead" for="stake">
        Points misés, de 0 à {max}
      </label>
      <div class="stake">
        <button type="button" aria-label="Moins 1" onClick={() => set(amount - 1)}>
          −
        </button>
        <input id="stake" type="number" min={0} max={max} value={amount} inputMode="numeric" onInput={(e) => set(Number((e.target as HTMLInputElement).value))} />
        <button type="button" aria-label="Plus 1" onClick={() => set(amount + 1)}>
          +
        </button>
      </div>
      <div class="stake-quick">
        <button type="button" onClick={() => set(0)}>
          Rien · 0
        </button>
        <button type="button" onClick={() => set(max / 2)}>
          Moitié · {Math.round(max / 2)}
        </button>
        <button type="button" onClick={() => set(max)}>
          Tout · {max}
        </button>
      </div>
      <button class="big primary">Miser {amount}</button>
    </form>
  )
}

function AnswerForm({ played }: { played: number }) {
  const t = track.value
  const guesses = t.guesses.filter((g: Data) => !done.value.includes(g.label))
  const submit = (guess: string, value: string) => {
    conn.send('answer', { guess, value })
    if (t.mode !== 'simultaneous') sent.value = true
  }
  if (t.mode === 'simultaneous' && guesses.length === 0) return null
  return (
    <div class="answer-form">
      {guesses.map((g: Data) => (
        <form
          key={g.label}
          onSubmit={(e) => {
            e.preventDefault()
            const form = e.target as HTMLFormElement
            submit(g.label, new FormData(form).get('value') as string)
            // A wrong answer leaves the form up for another try: start it empty.
            form.reset()
          }}
        >
          <strong>{g.label}</strong>
          {g.type !== 'choice' ? (
            <>
              <input name="value" placeholder="Votre réponse" aria-label={g.label} inputMode={g.type === 'number' ? 'decimal' : 'text'} autoComplete="off" required />
              <button class="primary">Valider</button>
            </>
          ) : played >= (g.choicesAt ?? 0) ? (
            <div class="choices">
              {g.choices.map((c: string) => (
                <button type="button" key={c} onClick={() => submit(g.label, c)}>
                  {c}
                </button>
              ))}
            </div>
          ) : (
            <small>Choix dans {Math.ceil(g.choicesAt - played)} s</small>
          )}
        </form>
      ))}
    </div>
  )
}
