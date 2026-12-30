import { computed, effect, signal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { explain } from './rounds'
import { connect, hostRights, onHostMachine, store, type Data } from './ws'
import { AnswerClock, Glyph, Results, TimeBar, chooserName, scoreKey, scoreTable, followRoundIntro, howToAnswer, roundIntro, setTeams, signed, unitName, withZeros } from './ui'

const MASTER_TOKEN = 'linos-master'
const invite = new URLSearchParams(location.search).get('invite')
// /control?pack=<name>: the editor's "Jouer ce pack" loads that pack once, with its default control.
let packToPlay = new URLSearchParams(location.search).get('pack')

// With the host's rights the page is control by origin; a gamemaster phone or post joins with an
// invite, then its token. isLocalPage shows the host controls.
const isLocalPage = !invite && (await hostRights())
const conn =
  isLocalPage
    ? connect('control')
    : connect('player', () => {
        const token = store(MASTER_TOKEN)
        return token ? { token } : { invite }
      })

const state = signal('lobby')
const lobby = signal<Data>({ players: [], teams: [] })
const packs = signal<Data[]>([])
const packsDir = signal('')
const configured = signal<Data>(null)
const round = signal<Data>(null)
const track = signal<Data>(null)
const trackEnded = signal(false)
const found = signal<string[]>([])
// foundBy tells who found each guess of the track, for the answers list.
const foundBy = signal<Record<string, string>>({})
const holder = signal<Data>(null)
const paused = signal<Data>(null)
const scores = signal<Record<string, number>>({})
// before holds the scores when the track started: the side column shows what the track changed.
const before = signal<Record<string, number>>({})
const results = signal<Data>(null)
const joinUrls = signal<string[]>([])
const inviteQr = signal<{ url: string; title: string; caption: string; master: boolean } | null>(null)
const controlMode = signal('master')
// pauseOnLeave: a player away pauses the game; off, the game goes on and they rejoin when they can.
const pauseOnLeave = signal(false)
// holderSince starts the holder's answer countdown, shown here only: the gamemaster decides when to stop it.
let holderSince = performance.now()
// drawing holds the names tied on a buzz while the TV draws among them: no verdict before it lands.
const drawing = signal<string[] | null>(null)
let drawTimer: ReturnType<typeof setTimeout> | undefined
// adjusting is the team or player whose score the gamemaster is correcting.
const adjusting = signal('')
// Answers typed on phones: the holder's pending answer (buzz mode) and everything answered (simultaneous mode).
const holderAnswer = signal<Data>(null)
// checked holds the guesses the gamemaster ticks as found in the holder's answer.
const checked = signal<string[]>([])
const submissions = signal<Data[]>([])
const pick = signal<Data>(null)
const wagerRequest = signal<Data>(null)
const eliminated = signal<string[]>([])
const tiebreak = signal<string[] | null>(null)
type LogLine = { t: string; m: string; c: string }
const events = signal<LogLine[]>([])
const clockTime = () => new Date().toLocaleTimeString('fr-FR')
// logEvent adds a line to the journal; c is its meaning: good, bad, warn or mu (routine).
const logEvent = (m: string, c = '') => (events.value = [{ t: clockTime(), m, c }, ...events.value].slice(0, 40))
const who = (d: Data) => (d.team && d.name && d.team !== d.name ? `${d.name} (${d.team})` : unitName(d))

const network = signal<Data>(null)
const showHelp = signal(false)
const firewallResult = signal('')

// Track clock, as on the TV and the phones: it stops during pauses and while a player answers.
const live = signal(false)
const tick = signal(0)
setInterval(() => tick.value++, 250)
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

// The server gives the address players join: the one this page was reached at, or the local ones on localhost.
if (isLocalPage) {
  fetch('/api/join')
    .then((r) => r.json())
    .then((d) => (joinUrls.value = d.urls))
}
// The local network helpers only apply on the host machine.
if (isLocalPage && onHostMachine) {
  fetch('/api/network')
    .then((r) => r.json())
    .then((d) => (network.value = d))
  // Nobody joined after 30 s: the phones probably cannot reach the PC.
  setTimeout(() => {
    if (lobby.value.players.length === 0) showHelp.value = true
  }, 30_000)
}

async function allowFirewall() {
  firewallResult.value = 'Acceptez la demande de Windows sur ce PC…'
  const res = await fetch('/api/firewall', { method: 'POST' })
  firewallResult.value = res.ok ? 'Règle ajoutée : réessayez depuis un téléphone.' : `Échec : ${await res.text()}`
}

conn.on('welcome', (d) => {
  if (d.role !== 'control') {
    store(MASTER_TOKEN, null)
    conn.error.value = 'Invitation invalide ou expirée : scannez un nouveau QR code maître du jeu.'
    conn.stop()
    return
  }
  if (d.token) store(MASTER_TOKEN, d.token)
  if (invite || packToPlay) history.replaceState(null, '', '/control')
  conn.send('list-packs')
  if (packToPlay) conn.send('configure', { pack: packToPlay })
  packToPlay = null
})
// Sent after every join: a reloaded or reconnected page resumes the game as it is.
conn.on('state', (d) => {
  state.value = d.state
  lobby.value = d.lobby
  setTeams(d.lobby.teams)
  configured.value = d.configured ?? null
  controlMode.value = d.configured?.control ?? controlMode.value
  pauseOnLeave.value = !!d.configured?.pauseOnLeave
  holderSince = performance.now()
  round.value = d.round ?? null
  track.value = d.track ?? null
  trackEnded.value = d.trackState === 'ended'
  live.value = d.trackState === 'live'
  found.value = d.found ?? []
  holder.value = d.holder ?? null
  paused.value = d.paused ?? null
  scores.value = scoreTable(d.scores)
  before.value = scores.value
  pick.value = d.pick ?? null
  wagerRequest.value = d.wager ?? null
  eliminated.value = (d.eliminated ?? []).map(unitName)
  tiebreak.value = d.tiebreak?.map(unitName) ?? null
  // Set after the signals: the clock effect may already have run with the previous base.
  clockBase = d.elapsed ?? 0
  clockSince = clockRunning.value ? performance.now() : null
})
conn.on('theme-pick-request', (d) => (pick.value = d))
conn.on('theme-picked', (d) => {
  logEvent(`${unitName(d)} a choisi le thème ${pick.value?.themes.find((th: Data) => th.id === d.theme)?.name ?? d.theme}`)
  pick.value = null
})
conn.on('wager-request', (d) => (wagerRequest.value = d))
conn.on('wagered', (d) => {
  if (!wagerRequest.value) return
  wagerRequest.value = {
    limits: wagerRequest.value.limits.map((l: Data) => (unitName(l) === unitName(d) ? { ...l, placed: true } : l)),
  }
})
conn.on('joker-used', (d) => logEvent(`${unitName(d)} joue son joker double`, 'warn'))
conn.on('head-start-over', () => logEvent("Fin de l'avance du propriétaire du thème", 'mu'))
conn.on('lockout', (d) => logEvent(`${unitName(d)} bloqué ${d.duration} s`))
conn.on('round-end', (d) => logEvent(`Fin de la manche ${d.name}`, 'mu'))
conn.on('eliminated', (d) => {
  eliminated.value = [...eliminated.value, ...d.units.map(unitName)]
  if (d.units.length) logEvent(`Éliminé : ${d.units.map(unitName).join(', ')}`, 'bad')
})
conn.on('tiebreak', (d) => {
  const units: string[] = d.units.map(unitName)
  tiebreak.value = units
  logEvent(`Mort subite : ${units.join(' contre ')}`, 'warn')
})
conn.on('lobby-update', (d) => {
  // During a game, a player leaving or coming back is logged: no lobby list shows it.
  if (!inLobby())
    for (const p of d.players) {
      const was = lobby.value.players.find((q: Data) => q.name === p.name)
      if (was && was.connected !== p.connected) logEvent(p.connected ? `${p.name} est revenu` : `${p.name} est déconnecté`, p.connected ? 'mu' : 'warn')
    }
  lobby.value = d
  setTeams(d.teams)
  state.value = d.state
})
conn.on('packs', (d) => {
  packs.value = d.packs
  packsDir.value = d.dir
})
conn.on('configured', (d) => {
  configured.value = d
  controlMode.value = d.control
  pauseOnLeave.value = d.pauseOnLeave
})
conn.on('answer-submitted', (d) => (holderAnswer.value = d))
// The players' address with another path, keeping its join key (?k=) on a self-hosted server.
const joinUrl = (path: string, invite?: string) => {
  const u = new URL(joinUrls.value[0] ?? `${location.origin}/play`)
  u.pathname = path
  if (invite) u.searchParams.set('invite', invite)
  else u.search = ''
  return u.href
}
conn.on('master-invite', (d) => {
  inviteQr.value = {
    url: joinUrl('/control', d.code),
    title: 'Inviter un maître du jeu',
    caption: 'Scannez avec le téléphone du maître du jeu.',
    master: true,
  }
})
conn.on('reconnect-invite', (d) => {
  inviteQr.value = {
    url: joinUrl('/play', d.code),
    title: `Reconnecter ${d.name}`,
    caption: `Scannez avec le téléphone de ${d.name} : il reprend sa place et ses points.`,
    master: false,
  }
})
conn.on('game-start', () => {
  state.value = 'in-progress'
  scores.value = {}
  before.value = {}
  results.value = null
  round.value = null
  eliminated.value = []
  tiebreak.value = null
  events.value = []
  logEvent('Partie lancée', 'mu')
})
conn.on('team-draw', (d) => {
  scores.value = scoreTable(d.teams)
  before.value = { ...scores.value }
  eliminated.value = []
  logEvent(`Équipes tirées${d.fair ? ', équilibrées sur les scores' : ''} : ${d.teams.map((t: Data) => `${t.team} (${t.members.length + 1})`).join(', ')}`, 'mu')
})
conn.on('team-split', (d) => {
  scores.value = scoreTable(d.results)
  before.value = { ...scores.value }
  eliminated.value = d.units.map(unitName)
  logEvent('Équipes défaites : chacun retrouve ses points, plus les gains de son équipe', 'mu')
})
conn.on('round-start', (d) => (round.value = d))
followRoundIntro(conn)
conn.on('track-start', (d) => {
  track.value = d
  trackEnded.value = false
  live.value = false
  clockBase = 0
  clockSince = null
  found.value = []
  foundBy.value = {}
  holder.value = null
  holderAnswer.value = null
  submissions.value = []
  pick.value = null
  wagerRequest.value = null
  before.value = scores.value
  logEvent(`Piste ${d.index + 1} lancée`, 'mu')
})
conn.on('timer-start', () => (live.value = true))
conn.on('buzz-accepted', (d) => {
  holder.value = d
  holderSince = performance.now() + (d.draw ?? 0) * 1000
  clearTimeout(drawTimer)
  drawing.value = d.draw ? d.candidates : null
  drawTimer = setTimeout(() => (drawing.value = null), (d.draw ?? 0) * 1000)
  holderAnswer.value = null
  checked.value = []
  if ((d.candidates ?? []).length > 1) logEvent(`Égalité de buzz : ${d.candidates.join(', ')} — tirage`, 'warn')
  logEvent(`${who(d)} a la main`)
})
conn.on('answer-result', (d) => {
  holder.value = null
  holderAnswer.value = null
  const labels: string[] = d.guesses?.length ? d.guesses : d.guess ? [d.guess] : []
  if (d.correct) {
    found.value = [...found.value, ...labels]
    const by = { ...foundBy.value }
    labels.forEach((l) => (by[l] ??= `${who(d)}${labels.length === 1 && d.points ? ` ${signed(d.points)}` : ''}`))
    foundBy.value = by
  }
  if (d.value !== undefined) submissions.value = [...submissions.value, { ...d, at: clockTime() }]
  const what = d.value !== undefined ? `${d.guess || 'réponse'} « ${d.value} »` : labels.join(', ')
  logEvent(
    `${who(d)} : ${what ? `${what} — ` : ''}${d.correct ? 'trouvé' : 'raté'}${d.points ? `, ${signed(d.points)}` : ''}`,
    d.correct ? 'good' : 'bad',
  )
})
conn.on('track-end', (d) => {
  trackEnded.value = true
  live.value = false
  holder.value = null
  if (d.reason === 'missed') logEvent('Mauvaise réponse sans rebond : piste terminée', 'bad')
})
conn.on('score-update', (d) => (scores.value = { ...scores.value, [scoreKey(d)]: d.score }))
conn.on('game-paused', (d) => {
  paused.value = d
  state.value = d.reason === 'control' ? 'paused' : 'technical-pause'
  logEvent(d.reason === 'control' ? 'Partie en pause' : 'Pause technique', 'warn')
})
conn.on('game-resumed', () => {
  // The server gives the holder a full answer time again after a pause.
  holderSince = performance.now()
  paused.value = null
  state.value = 'in-progress'
  logEvent('Partie reprise', 'mu')
})
conn.on('game-end', (d) => {
  results.value = d
  track.value = null
  holder.value = null
  paused.value = null
})

const inLobby = () => state.value === 'lobby' || state.value === 'ready'
const master = () => configured.value?.control !== 'auto'
const remaining = (t: Data) => t.guesses.filter((g: Data) => !found.value.includes(g.label))
const validate = (labels: string[]) => conn.send('validate', labels.length > 0 ? { correct: true, guesses: labels } : { correct: false })
const toggle = (label: string) =>
  (checked.value = checked.value.includes(label) ? checked.value.filter((x) => x !== label) : [...checked.value, label])
const openHost = () => window.open('/host', 'linos-host')
const reconfigure = (pack: string) => conn.send('configure', { pack, control: controlMode.value, pauseOnLeave: pauseOnLeave.value })

// Keyboard: the gamemaster keeps the hands on the keys during a game; nothing fires while typing.
addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest?.('input, select, textarea')) return
  const k = e.key.toLowerCase()
  const t = track.value
  if (k === 'escape' && inviteQr.value) inviteQr.value = null
  else if (inLobby()) return
  else if (paused.value) {
    if (k !== 'enter') return
    conn.send('resume')
  } else if (holder.value && !drawing.value && master() && t && !trackEnded.value && /^([1-9]|enter|t|m)$/.test(k)) {
    const g = remaining(t)
    // Enter also moves on and resumes: with nothing ticked it must not fail the player.
    if (k === 'enter') checked.value.length && validate(checked.value)
    else if (k === 't') validate(g.map((x: Data) => x.label))
    else if (k === 'm') validate([])
    else if (g[+k - 1]) toggle(g[+k - 1].label)
  } else if (k === 'enter' && (roundIntro.value || (t && trackEnded.value && !pick.value && !wagerRequest.value))) conn.send('skip')
  // One key next to the validation keys: a track under way or a pending choice is not dropped on a slip.
  else if (k === 's') {
    const ask = pick.value ? 'Passer ce choix ?' : wagerRequest.value ? 'Passer les mises ?' : t && !trackEnded.value ? 'Passer la piste en cours ?' : ''
    if (!ask || confirm(ask)) conn.send('skip')
  }
  else if (k === 'p' && state.value === 'in-progress') conn.send('pause')
  else return
  e.preventDefault()
})

export default function Control() {
  return (
    <main class="desk control">
      <Top />
      {conn.error.value && (
        <p class="warning ct-error" onClick={() => (conn.error.value = '')}>
          <span>{conn.error.value}</span>
        </p>
      )}
      {inviteQr.value && <Invite />}
      {inLobby() ? (
        <Lobby />
      ) : (
        <div class="ct-body">
          <section class="pane ct-main">
            <Game />
          </section>
          <Side />
        </div>
      )}
    </main>
  )
}

// Top is the page's bar: where we are, the connection, the screens to open, and the game's progress by round.
function Top() {
  const c = configured.value
  const game = !inLobby()
  const off: string[] = lobby.value.players.filter((p: Data) => !p.connected).map((p: Data) => p.name)
  const sub = c && [c.title || c.pack, lobby.value.teams.length ? 'en équipes' : 'chacun pour soi', master() ? 'maître du jeu' : 'automatique']
  return (
    <header class="ct-top">
      <div class="row">
        <span class="logo-s">Linos</span>
        <span class="mu">/</span>
        <b>Régie</b>
        {game && sub && <span class="mu ct-sub">· {sub.join(' · ')}</span>}
        <span class="spacer" />
        {game && off.length > 0 && (
          <span class="t warn">
            ⚠ {off.length} déconnecté{off.length > 1 ? 's' : ''} : {off.join(', ')}
          </span>
        )}
        {conn.connected.value ? <span class="t good">✓ Connecté</span> : <span class="t warn">↻ Reconnexion…</span>}
        {isLocalPage && (
          <button class="sm" onClick={openHost}>
            Ouvrir l'écran de jeu
          </button>
        )}
        {isLocalPage && (
          <button class="sm" onClick={() => conn.send('master-invite')}>
            Inviter un maître du jeu
          </button>
        )}
        {isLocalPage && !game && (
          <a class="btn sm ghost" href="/edit">
            Éditeur de packs
          </a>
        )}
      </div>
      {game && track.value && <RoundBar t={track.value} />}
    </header>
  )
}

// segments cuts the game into its rounds: where each starts, how many tracks it has, and the track playing in it.
function segments(t: Data) {
  const starts: Data[] = (t.rounds ?? []).length ? t.rounds : [{ round: -1, index: 0 }]
  const names: string[] = configured.value?.rounds ?? []
  return starts.map((r, i) => {
    const n = Math.max(1, (starts[i + 1]?.index ?? t.total) - r.index)
    const pos = t.index + 1 - r.index
    return { key: r.index, n, pos, current: pos >= 1 && pos <= n, name: r.round >= 0 ? `${r.round + 1} · ${names[r.round] ?? ''}` : 'Partie' }
  })
}

// where says the round and the track playing: ["Manche 2 · À la carte", "piste 7 / 12"]; no round name without rounds.
function where(t: Data): [string, string] {
  const s = segments(t).find((x) => x.current)
  if (!s) return ['', `piste ${t.index + 1} / ${t.total}`]
  return [s.name === 'Partie' ? '' : `Manche ${s.name}`, `piste ${s.pos} / ${s.n}`]
}

function RoundBar({ t }: { t: Data }) {
  return (
    <div class="roundbar" role="progressbar" aria-label="Avancement de la partie" aria-valuemin={0} aria-valuemax={t.total} aria-valuenow={t.index + 1}>
      {segments(t).map((s) => (
        <div key={s.key} class={s.current ? 'cur' : ''} style={{ flex: s.n }}>
          <span>
            <i style={{ width: `${Math.min(1, Math.max(0, s.pos / s.n)) * 100}%` }} />
          </span>
          <small>
            {s.name}
            {s.current && ` · piste ${s.pos}/${s.n}`}
          </small>
        </div>
      ))}
    </div>
  )
}

// Invite shows a QR code that gives a phone a place: the gamemaster's, or a disconnected player's.
function Invite() {
  const q = inviteQr.value!
  const close = () => (inviteQr.value = null)
  return (
    <div class="ct-overlay" onClick={close}>
      <section role="dialog" aria-modal="true" aria-labelledby="inv-t" class="ct-dialog col" onClick={(e) => e.stopPropagation()}>
        <div class="row ct-between">
          <h1 id="inv-t" class="d">
            {q.title}
          </h1>
          <button class="sm ghost" onClick={close}>
            Fermer <span class="kbd">Échap</span>
          </button>
        </div>
        <div class="row ct-top-align">
          <img class="ct-qr" src={`/qr.png?data=${encodeURIComponent(q.url)}`} alt={`QR code : ${q.caption}`} />
          <div class="col ct-grow">
            <p class="ct-lead">
              <b>{q.caption}</b>
              {q.master && ' Il valide les réponses et pilote la partie depuis la salle ; cet écran reste utilisable.'}
            </p>
            <ul class="col ct-tight">
              {q.master && <li class="good">✓ Voit les réponses avant tout le monde</li>}
              <li class="good">✓ Même Wi-Fi que les joueurs · valable 2 minutes, une seule fois</li>
              {q.master && <li class="warn">▲ Ne le montrez pas sur le grand écran : ce code donne la main sur la partie</li>}
            </ul>
            <div class="row ct-link">
              <code>{q.url}</code>
              {navigator.clipboard && (
                <button class="sm" onClick={() => navigator.clipboard.writeText(q.url).then(() => logEvent('Lien d’invitation copié', 'mu'))}>
                  Copier le lien
                </button>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}

function Lobby() {
  let n = 0
  const section = (title: string) => `${++n} · ${title}`
  return (
    <>
      <div class="ct-lobby">
        {results.value && (
          <div class="ct-full">
            {results.value.reason !== 'aborted' && <p class="lab">Partie terminée</p>}
            <Results data={results.value} />
          </div>
        )}
        {isLocalPage && <Join title={section('Rejoindre')} />}
        <PackPick title={section('Pack et arbitrage')} />
        <Teams title={section(`Équipes · ${lobby.value.teams.length}`)} />
        <Players title={section(`Joueurs · ${lobby.value.players.length}`)} />
      </div>
      <LobbyFoot />
    </>
  )
}

function Join({ title }: { title: string }) {
  const [url, ...others] = joinUrls.value
  return (
    <section class="col ct-join" aria-label="Rejoindre">
      <h2 class="lab">{title}</h2>
      <div class="col ct-box">
        {url ? (
          <>
            <img class="ct-qr" src={`/qr.png?data=${encodeURIComponent(url)}`} alt="QR code pour rejoindre la partie" />
            <span>Les joueurs scannent ce code, sur le même Wi-Fi.</span>
            <code class="ct-url">{url}</code>
            {others.map((u) => (
              <span key={u} class="note">
                aussi : {u}
                {network.value && u.includes(`//${network.value.hotspot}`) && ' · point d’accès Windows : 8 appareils maximum par défaut'}
              </span>
            ))}
          </>
        ) : (
          <span>Aucune adresse réseau locale trouvée : vérifiez la connexion Wi-Fi.</span>
        )}
      </div>
      {network.value?.categories?.includes('Public') && (
        <div class="col ct-box ct-warnbox">
          <b class="warn">▲ Réseau classé « Public »</b>
          <span>Windows peut bloquer les téléphones.</span>
          <button class="sm warn" style={{ alignSelf: 'flex-start' }} onClick={allowFirewall}>
            Autoriser Linos dans le pare-feu
          </button>
        </div>
      )}
      {firewallResult.value && <p class="note">{firewallResult.value}</p>}
      <button class="link" onClick={() => (showHelp.value = !showHelp.value)}>
        Les téléphones n'arrivent pas à se connecter ?
      </button>
      {showHelp.value && <NetworkHelp />}
    </section>
  )
}

function PackPick({ title }: { title: string }) {
  const c = configured.value
  const setMode = (mode: string) => {
    controlMode.value = mode
    if (c) reconfigure(c.pack)
  }
  return (
    <section class="col ct-pack" aria-label="Pack et arbitrage">
      <div class="row ct-between">
        <h2 class="lab">{title}</h2>
        <button class="sm ghost" onClick={() => conn.send('list-packs')}>
          ↻ Actualiser
        </button>
      </div>
      {packs.value.length === 0 && (
        <p class="warning">
          <span>
            Aucun pack trouvé dans <code>{packsDir.value}</code> : placez-y un dossier de pack ou un fichier .linospack, puis actualisez.
          </span>
        </p>
      )}
      <div class="col ct-tight" role="radiogroup" aria-label="Pack">
        {packs.value.map((p) => {
          const on = c?.pack === p.name
          return p.error ? (
            <div key={p.name} class="card ct-off">
              <b>{p.title || p.name}</b>
              <small class="warn">▲ Injouable : {p.error}</small>
            </div>
          ) : (
            <button key={p.name} class={on ? 'card selected' : 'card'} role="radio" aria-checked={on} onClick={() => reconfigure(p.name)}>
              <span class="card-head">
                <b>{p.title || p.name}</b>
                {on && <span class="t fg">choisi</span>}
              </span>
              {on && (
                <small>
                  {c.rounds?.length ? `${c.rounds.length} manche${c.rounds.length > 1 ? 's' : ''} · ` : ''}
                  {c.tracks} piste{c.tracks > 1 ? 's' : ''}
                  {c.author ? ` · ${c.author}` : ''}
                </small>
              )}
            </button>
          )
        })}
      </div>
      {isLocalPage && <a href="/edit">Créer un pack depuis vos musiques, ou ajouter un .linospack reçu</a>}
      <fieldset class="col ct-tight">
        <legend>Qui valide les réponses ?</legend>
        <label class={controlMode.value === 'master' ? 'dis on' : 'dis'}>
          <input type="radio" name="control" checked={controlMode.value === 'master'} onChange={() => setMode('master')} />
          <span>
            <b>Maître du jeu</b>
            <br />
            <span class="note">je valide les réponses à l'oral</span>
          </span>
        </label>
        <label class={controlMode.value === 'auto' ? 'dis on' : 'dis'}>
          <input type="radio" name="control" checked={controlMode.value === 'auto'} onChange={() => setMode('auto')} />
          <span>
            <b>Automatique</b>
            <br />
            <span class="note">réponses sur les téléphones, validées par Linos</span>
          </span>
        </label>
      </fieldset>
      <label class="row ct-top-align ct-check-line">
        <input
          type="checkbox"
          checked={pauseOnLeave.value}
          onChange={(e) => {
            pauseOnLeave.value = e.currentTarget.checked
            if (c) reconfigure(c.pack)
          }}
        />
        <span>
          Mettre en pause quand un joueur se déconnecte plus de 15 s
          <br />
          <span class="note">sinon la partie continue et il revient quand il peut</span>
        </span>
      </label>
    </section>
  )
}

// Teams lets the gamemaster set the teams up before players join: once one is created, players pick
// among them instead of typing their own.
function Teams({ title }: { title: string }) {
  const create = (e: Event) => {
    e.preventDefault()
    const input = (e.target as HTMLFormElement).elements.namedItem('team') as HTMLInputElement
    if (input.value.trim()) conn.send('create-team', { team: input.value.trim() })
    input.value = ''
  }
  return (
    <section class="col ct-teams" aria-label="Équipes">
      <h2 class="lab">{title}</h2>
      {lobby.value.teams.length > 0 && (
        <ul class="row">
          {lobby.value.teams.map((t: string) => (
            <li key={t} class="t ct-chip">
              <Glyph team={t} />
              {t} <span class="mu">{lobby.value.players.filter((p: Data) => p.team === t).length}</span>
              <button
                class="sm ghost"
                aria-label={`Supprimer l'équipe ${t}`}
                title="Supprimer l'équipe : ses joueurs restent, sans équipe"
                onClick={() => confirm(`Supprimer l'équipe « ${t} » ?`) && conn.send('delete-team', { team: t })}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <form class="row" onSubmit={create}>
        <input name="team" placeholder="Nom de l'équipe" maxLength={32} aria-label="Nom de l'équipe" />
        <button>Créer l'équipe</button>
      </form>
      <p class="note">
        {lobby.value.teamsFixed
          ? 'Les joueurs choisissent parmi ces équipes. Le capitaine choisit les thèmes pour son équipe.'
          : 'Sans équipe créée ici, chaque joueur tape le nom de la sienne. En créer une impose la liste.'}
      </p>
    </section>
  )
}

function Players({ title }: { title: string }) {
  const teams: string[] = lobby.value.teams
  return (
    <section class="col ct-full" aria-label="Joueurs">
      <h2 class="lab">{title}</h2>
      {lobby.value.players.length === 0 ? (
        <p class="note">Personne pour l'instant : les joueurs apparaissent ici dès qu'ils ont scanné le code.</p>
      ) : (
        <div class="table ct-players">
          <table>
            <thead>
              <tr>
                <th>Joueur</th>
                <th>Équipe</th>
                <th>État</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {lobby.value.players.map((p: Data) => (
                <tr key={p.name}>
                  <td>
                    <b>{p.name}</b>{' '}
                    {p.captain && (
                      <span class="t ct-tiny" title="Choisit les thèmes pour l'équipe">
                        capitaine
                      </span>
                    )}
                  </td>
                  <td>
                    {teams.length > 0 ? (
                      <select
                        aria-label={`Équipe de ${p.name}`}
                        value={p.team ?? ''}
                        onChange={(e) => conn.send('move-player', { name: p.name, team: (e.target as HTMLSelectElement).value })}
                      >
                        <option value="">sans équipe</option>
                        {teams.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    ) : p.team ? (
                      <>
                        <Glyph team={p.team} />
                        {p.team}
                      </>
                    ) : (
                      <span class="mu">sans équipe</span>
                    )}
                  </td>
                  <td class={p.connected ? (p.ready ? 'good' : 'mu') : 'warn'} style={{ fontWeight: 700 }}>
                    {p.connected ? (p.ready ? '✓ prêt' : '… pas prêt') : '⚠ déconnecté'}
                  </td>
                  <td>
                    <div class="row ct-end">
                      {!p.connected && (
                        <button class="sm" onClick={() => conn.send('reconnect-invite', { name: p.name })}>
                          Reconnecter
                        </button>
                      )}
                      {p.team && !p.captain && (
                        <button class="sm ghost" onClick={() => conn.send('set-captain', { name: p.name })}>
                          nommer capitaine
                        </button>
                      )}
                      <button class="sm ghost mu" onClick={() => conn.send('kick', { name: p.name })}>
                        Exclure
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

// LobbyFoot says who is ready and starts the game.
function LobbyFoot() {
  const ps: Data[] = lobby.value.players
  const ready = ps.filter((p) => p.connected && p.ready).length
  const waiting = ps.filter((p) => p.connected && !p.ready).length
  const off = ps.filter((p) => !p.connected).map((p) => p.name)
  return (
    <footer class="ct-footbar">
      <div class="col ct-grow ct-tight">
        <span>
          <b class="ct-big">
            {ready} / {ps.length}
          </b>{' '}
          prêt{ready > 1 ? 's' : ''}
          {waiting > 0 && (
            <>
              {' · '}
              <span class="warn">
                {waiting} pas prêt{waiting > 1 ? 's' : ''}
              </span>
            </>
          )}
          {off.length > 0 && (
            <>
              {' · '}
              <span class="warn">
                {off.length} déconnecté{off.length > 1 ? 's' : ''} ({off.join(', ')})
              </span>
            </>
          )}
        </span>
        <div class="ct-bar">
          <i style={{ width: `${ps.length ? (ready / ps.length) * 100 : 0}%` }} />
        </div>
      </div>
      <span class="note ct-hint">
        {!configured.value ? 'Choisissez un pack.' : state.value !== 'ready' ? 'Tout le monde n’est pas prêt : vous pouvez lancer quand même.' : 'Tout le monde est prêt.'}
      </span>
      {state.value === 'ready' || !configured.value ? (
        <button class="primary ct-go" disabled={!configured.value} onClick={() => conn.send('start-game')}>
          Lancer la partie
        </button>
      ) : (
        <button class="ct-go" onClick={() => confirm('Tout le monde n’est pas prêt. Lancer la partie quand même ?') && conn.send('start-game', { force: true })}>
          Lancer quand même…
        </button>
      )}
    </footer>
  )
}

function NetworkHelp() {
  const health = joinUrl('/health')
  return (
    <div class="help">
      <h3>Aucun téléphone ne se connecte ?</h3>
      <ol>
        <li>
          Sur un téléphone, ouvrez <code>{health}</code> dans le navigateur. Rien ne s'affiche : le téléphone n'atteint pas ce PC, continuez.
        </li>
        <li>Vérifiez que le téléphone est sur le même Wi-Fi que ce PC, pas en 4G ni sur un réseau invité, sans VPN.</li>
        <li>
          Sur iPhone, un navigateur autre que Safari doit avoir l'autorisation « Réseau local » (Réglages › Confidentialité et sécurité › Réseau local).
        </li>
        {network.value?.firewall ? (
          <li>
            Autorisez Linos dans le pare-feu : <button onClick={allowFirewall}>Autoriser</button>
          </li>
        ) : (
          <li>
            Linos tourne dans un conteneur (Docker) ou hors de Windows : il ne peut pas ouvrir le pare-feu lui-même. Sur la machine qui l'héberge,
            autorisez en entrée le port <code>{location.port || '80'}</code> (TCP). Si le code QR montre une adresse en <code>172.</code>, lancez le
            conteneur avec <code>LINOS_PUBLIC_URL</code> : l'adresse que les téléphones doivent ouvrir.
          </li>
        )}
        <li>
          Beaucoup de box et de Wi-Fi publics isolent les appareils entre eux. Solutions :
          <ul>
            <li>
              Activez le point d'accès mobile de Windows (Paramètres › Réseau et Internet), connectez les téléphones dessus et relancez Linos. Limité à 8
              appareils ; au-delà, valeur <code>WifiMaxPeers</code> (jusqu'à 128) dans le registre <code>HKLM\SYSTEM\CurrentControlSet\Services\icssvc\Settings</code>, puis redémarrage.
            </li>
            <li>Désactivez l'isolation des clients ou le mode invité dans les réglages Wi-Fi de la box.</li>
            <li>Pour jouer partout à 30 ou plus : un mini-routeur de voyage, sans isolation, auquel le PC et les téléphones se connectent.</li>
          </ul>
        </li>
      </ol>
    </div>
  )
}

// Side is the column beside the game: scores with what the last track changed, the journal, and the game actions.
function Side() {
  const rows = Object.entries(withZeros(scores.value, lobby.value)).sort((a, b) => b[1] - a[1])
  const teams: string[] = lobby.value.teams
  return (
    <aside class="ct-side">
      <section class="col ct-tight" aria-label="Scores">
        <div class="row ct-between">
          <h2 class="lab">Scores</h2>
          <span class="note">dernière piste</span>
        </div>

        <ol class="ct-scores">
          {rows.map(([name, score]) => {
            // Equal scores share a rank; nobody leads while every score is 0.
            const rank = rows.filter((r) => r[1] > score).length + 1
            const d = score - (before.value[name] ?? 0)
            const out = eliminated.value.includes(name)
            return (
              <li key={name} class={[rank === 1 && score !== 0 && 'first', out && 'out'].filter(Boolean).join(' ')}>
                <span class="mu">{rank}</span>
                <span class="ct-grow">
                  <Glyph team={teams.includes(name) ? name : null} />
                  {name}
                </span>
                <span class={d > 0 ? 'good' : d < 0 ? 'bad' : 'mu'}>{d ? signed(d) : '·'}</span>
                <b>{score}</b>
                <button class="sm ghost" aria-label={`Corriger le score de ${name}`} title="Corriger le score" onClick={() => (adjusting.value = adjusting.value === name ? '' : name)}>
                  ±
                </button>
                {adjusting.value === name && (
                  <form
                    class="row ct-adjust"
                    onSubmit={(e) => {
                      e.preventDefault()
                      const delta = Math.round(+(new FormData(e.target as HTMLFormElement).get('delta') as string))
                      if (delta) {
                        conn.send('score-adjust', teams.includes(name) ? { team: name, delta } : { name, delta })
                        logEvent(`Score corrigé : ${name} ${signed(delta)}`, 'warn')
                      }
                      adjusting.value = ''
                    }}
                  >
                    <input name="delta" type="number" step="1" required autoFocus placeholder="+10 ou -10" aria-label={`Points à ajouter ou retirer à ${name}`} />
                    <button class="sm">Corriger</button>
                  </form>
                )}
              </li>
            )
          })}
        </ol>
      </section>
      <section class="col ct-tight ct-grow" aria-label="Journal">
        <h2 class="lab">Journal</h2>
        <ol class="ct-log" aria-live="polite">
          {events.value.map((e, i) => (
            <li key={events.value.length - i} class={e.c}>
              <span class="mu">{e.t}</span>
              <span>{e.m}</span>
            </li>
          ))}
        </ol>
      </section>
      <section class="col ct-tight ct-actions" aria-label="Partie">
        {state.value === 'in-progress' ? (
          <button onClick={() => conn.send('pause')}>
            ‖ Pause <span class="kbd">P</span>
          </button>
        ) : (
          <button disabled>En pause</button>
        )}
        <button onClick={() => confirm('Terminer la partie maintenant ? Les résultats s’affichent et tout le monde revient au salon.') && conn.send('end-game')}>Terminer la partie…</button>
        <button class="danger ct-dashed" onClick={() => confirm('Annuler la partie ? Les scores ne seront pas conservés.') && conn.send('abort')}>
          ✕ Annuler la partie…
        </button>
        <span class="note">Annuler efface les scores : une confirmation est demandée.</span>
      </section>
    </aside>
  )
}

function Game() {
  const t = track.value
  const p = paused.value
  const notes = (
    <>
      {tiebreak.value && <p class="warning">Mort subite : {tiebreak.value.join(' contre ')}</p>}
      {eliminated.value.length > 0 && <p class="note">Éliminés : {eliminated.value.join(', ')}</p>}
    </>
  )
  if (p) return <Paused p={p} />
  if (roundIntro.value) return <RoundIntro d={roundIntro.value}>{notes}</RoundIntro>
  if (pick.value) return <Pick>{notes}</Pick>
  if (wagerRequest.value) return <Wager>{notes}</Wager>
  if (!t) return <p class="note">La partie commence…</p>
  if (trackEnded.value) return <Interlude t={t} />
  return (
    <>
      {notes}
      <Playing t={t} />
    </>
  )
}

// RoundIntro is a round announced on the TV and the phones: the gamemaster starts it when the room is ready.
function RoundIntro({ d, children }: { d: Data; children: ComponentChildren }) {
  return (
    <>
      <span class="lab">
        Manche {d.index + 1} · {d.tracks} piste{d.tracks > 1 ? 's' : ''}
      </span>
      {children}
      <h1 class="d ct-title">{d.name}</h1>
      <p>{howToAnswer(d)}. La manche est annoncée sur l'écran de jeu et les téléphones.</p>
      <ul class="rules">
        {explain(d).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {d.round.draw && d.teams && <p class="note">Le tirage des équipes s'affiche sur l'écran de jeu : lancer la manche l'interrompt.</p>}
      <Foot note="lance la première piste de la manche">
        <button class="primary" onClick={() => conn.send('skip')}>
          Lancer la manche → <span class="kbd">Entrée</span>
        </button>
      </Foot>
    </>
  )
}

// roundLine names the round under way, before its track is known (theme choice, wagers).
const roundLine = () => (round.value ? `Manche ${round.value.index + 1} · ${round.value.name}` : 'Partie')

// Foot holds the action that moves the game on, with a word on what it does.
function Foot({ children, note }: { children: ComponentChildren; note?: string }) {
  return (
    <div class="row ct-foot">
      {children}
      {note && <span class="note">{note}</span>}
    </div>
  )
}

// answerText is the expected answer of a guess; acceptedText the other spellings taken.
const answerText = (g: Data) => (g.type === 'text' ? (g.answers ?? [])[0] : String(g.answer ?? ''))
const acceptedText = (g: Data) => (g.type === 'text' && g.answers?.length > 1 ? ` · réponses acceptées : ${g.answers.slice(1).join(', ')}` : '')

// Playing is a track under way: the time left, what is to find, then the buzz or the typed answers.
function Playing({ t }: { t: Data }) {
  const h = holder.value
  const status = !live.value ? ['mu', '… Chargement'] : clockRunning.value ? ['good', '▶ Musique en cours'] : ['warn', '‖ Musique en pause']
  return (
    <>
      <div class="row">
        <span class="lab">{where(t).filter(Boolean).join(' · ')}</span>
        {t.owner && (
          <span class="t">
            <Glyph team={t.owner.team} />
            Thème de {unitName(t.owner)}
          </span>
        )}
        {!master() && <span class="t mu">Automatique : Linos valide</span>}
        <span class="spacer" />
        <span class={`t ${status[0]}`}>{status[1]}</span>
      </div>
      <h1 class="d ct-title">{t.guesses.map(answerText).filter(Boolean).join(' — ')}</h1>
      {h ? <Hand t={t} h={h} /> : <Clock t={t} />}
      {!h && <AnswerList t={t} />}
      {!h && t.mode !== 'simultaneous' && (
        <div class="col ct-wait">
          <span class="lab">En attente d'un buzz</span>
          <span>Dès qu'un joueur buzze, son nom{master() ? ' et les boutons de validation apparaissent' : ' apparaît'} ici.</span>
        </div>
      )}
      {t.mode === 'simultaneous' && <Submissions />}
      <Foot note="termine la piste sans attendre et lance la suivante">
        <button class={h ? 'ghost' : ''} onClick={() => conn.send('skip')}>
          Passer la piste <span class="kbd">S</span>
        </button>
      </Foot>
    </>
  )
}

// Clock is the time left of the extract, and whether players can buzz.
function Clock({ t }: { t: Data }) {
  void tick.value // the countdown redraws
  const left = Math.max(0, t.duration - clockNow())
  return (
    <section class="row ct-clock" aria-label="Extrait">
      <div class="col ct-tight">
        <span class="lab">Reste</span>
        <span>
          <b class="d ct-huge">{Math.ceil(left)}</b> <span class="mu">s</span>
        </span>
      </div>
      <div class="col ct-grow">
        <TimeBar left={left} total={t.duration} />
        <div class="row">
          {clockRunning.value && t.mode !== 'simultaneous' && <span class="t fg">✓ Buzz ouverts</span>}
          {t.mode === 'simultaneous' && (
            <span>
              <b>{submissions.value.length}</b> réponse{submissions.value.length > 1 ? 's' : ''} reçue{submissions.value.length > 1 ? 's' : ''} · tout le
              monde répond en même temps, sur son téléphone
            </span>
          )}
        </div>
      </div>
    </section>
  )
}

// AnswerList shows what is to find, here only, and who found what.
function AnswerList({ t, ended }: { t: Data; ended?: boolean }) {
  const n = t.guesses.filter((g: Data) => found.value.includes(g.label)).length
  return (
    <section class="col ct-tight" aria-label="Réponses">
      {!ended && (
        <div class="row ct-between">
          <h2 class="ct-h2">
            Réponses <span class="note">· visibles ici seulement</span>
          </h2>
          <span class="note">
            {n} / {t.guesses.length} trouvée{n > 1 ? 's' : ''}
          </span>
        </div>
      )}
      <ul class="ct-answers">
        {t.guesses.map((g: Data) => {
          const f = found.value.includes(g.label)
          const by = foundBy.value[g.label]
          return (
            <li key={g.label}>
              <span class={f ? 'good' : 'mu'}>{f ? '✓' : ended ? '–' : '?'}</span>
              <span class="lab">{g.label}</span>
              <b class="ct-grow">{answerText(g)}</b>
              {f ? (
                <span class="good">{ended ? (by ?? 'trouvé') : `trouvé${by ? ` · ${by}` : ''}`}</span>
              ) : (
                <span class="note">{ended ? "personne n'a trouvé" : `à trouver${acceptedText(g)}`}</span>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// Hand is a player answering: who, for how long, and, with a gamemaster, the verdict.
function Hand({ t, h }: { t: Data; h: Data }) {
  const a = holderAnswer.value
  return (
    <>
      <section class="row ct-hand" aria-label="A la main">
        <div class="col ct-grow ct-tight">
          <span class="lab ct-hi">
            {drawing.value
              ? `Égalité de buzz (${drawing.value.join(', ')}) · tirage en cours sur l'écran de jeu, gagné par`
              : `A la main · ${t.via === 'device' ? 'répond sur son téléphone' : 'répond à voix haute'}`}
          </span>
          <h2 class="d ct-name">{h.name}</h2>
          {h.team && (
            <b class="ct-team">
              <Glyph team={h.team} />
              {h.team}
            </b>
          )}
        </div>
        <div class="col ct-tight ct-answer-time">
          <span class="lab">Temps de réponse</span>
          <AnswerClock key={holderSince} total={h.answerTime} since={holderSince} />
        </div>
      </section>
      {a && (
        <p class="ct-typed">
          Réponse tapée : <b>« {a.value} »</b> <span class="note">({a.guess}, jugée {a.correct ? 'correcte' : 'incorrecte'} par Linos)</span>
        </p>
      )}
      {master() && !drawing.value && <Validation t={t} name={h.name} />}
    </>
  )
}

// Validation lets the gamemaster tick what the holder found, then validate it all at once; nothing
// ticked is a wrong answer. The pack rules decide how an incomplete answer counts.
function Validation({ t, name }: { t: Data; name: string }) {
  const guesses = remaining(t)
  const done = t.guesses.filter((g: Data) => found.value.includes(g.label))
  const n = checked.value.length
  return (
    <section class="col validation" aria-label="Validation">
      <div class="row ct-between">
        <h2 class="ct-h2">Qu'a trouvé {name} ?</h2>
        <span class="note">touchez ce qui est juste, puis validez</span>
      </div>
      <div class="ct-checks">
        {guesses.map((g: Data, i: number) => {
          const on = checked.value.includes(g.label)
          return (
            <button key={g.label} class={on ? 'card ct-check on' : 'card ct-check'} aria-pressed={on} onClick={() => toggle(g.label)}>
              <span class="ct-box-mark">{on ? '✓' : ''}</span>
              <span class="col ct-grow ct-tight">
                <span class="lab">{g.label}</span>
                <b>{answerText(g)}</b>
              </span>
              {i < 9 && <span class="kbd">{i + 1}</span>}
            </button>
          )
        })}
        {done.map((g: Data) => (
          <div key={g.label} class="card ct-check ct-off">
            <span class="good">✓</span>
            <span class="col ct-grow ct-tight">
              <span class="lab">{g.label} · déjà trouvé</span>
              <span>
                {answerText(g)}
                {foundBy.value[g.label] && ` · par ${foundBy.value[g.label]}`}
              </span>
            </span>
          </div>
        ))}
      </div>
      <div class="row ct-verdict">
        <button class="primary" disabled={n === 0} onClick={() => validate(checked.value)}>
          {n > 0 ? `Valider · ${n} trouvé${n > 1 ? 's' : ''}` : 'Cochez ce qui est juste'} <span class="kbd">Entrée</span>
        </button>
        <button class="ct-yes" onClick={() => validate(guesses.map((g: Data) => g.label))}>
          ✓ Tout bon <span class="kbd">T</span>
        </button>
        <button class="ct-no" onClick={() => validate([])}>
          ✕ Mauvaise réponse <span class="kbd">M</span>
        </button>
      </div>
      <p class="note">Rien de juste : Mauvaise réponse (M). Une réponse incomplète compte élément par élément (règle du pack).</p>
    </section>
  )
}

// Submissions lists the answers typed on the phones in simultaneous mode.
function Submissions() {
  if (submissions.value.length === 0) return null
  return (
    <section class="col ct-tight" aria-label="Réponses reçues">
      <div class="row ct-between">
        <h2 class="ct-h2">Réponses reçues</h2>
        <span class="note">les points s'affichent sur la TV à la fin de l'extrait</span>
      </div>
      <div class="table">
        <table>
          <thead>
            <tr>
              <th>Heure</th>
              <th>Joueur</th>
              <th>Élément</th>
              <th>Réponse tapée</th>
              <th>Linos</th>
              <th style={{ textAlign: 'right' }}>Points</th>
            </tr>
          </thead>
          <tbody>
            {submissions.value.map((s, i) => (
              <tr key={i}>
                <td class="mu">{s.at}</td>
                <td>
                  <b>{who(s)}</b>
                </td>
                <td>{s.guess}</td>
                <td>« {s.value} »</td>
                <td class={s.correct ? 'good' : 'bad'} style={{ fontWeight: 700 }}>
                  {s.correct ? '✓ Correct' : '✕ Faux'}
                </td>
                <td class={s.correct ? 'good' : 'bad'} style={{ textAlign: 'right', fontWeight: 700 }}>
                  {signed(s.points ?? 0)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

// Interlude is the pause between two tracks: the answers, who found them, what comes next, and the gamemaster moves on.
function Interlude({ t }: { t: Data }) {
  const next = (t.rounds ?? []).find((r: Data) => r.index === t.index + 1)
  const last = t.index + 1 >= t.total
  const seg = segments(t).find((x) => x.current)
  const gains = Object.entries(scores.value)
    .map(([k, v]) => [k, v - (before.value[k] ?? 0)] as const)
    .filter(([, d]) => d !== 0)
    .sort((a, b) => b[1] - a[1])
  return (
    <section class="col interlude">
      {where(t)[0] && <span class="lab">{where(t)[0]}</span>}
      <h1 class="d ct-title-l">Fin de la {where(t)[1]}</h1>
      <AnswerList t={t} ended />
      {gains.length > 0 && (
        <div class="row">
          <span class="lab">Points de la piste</span>
          {gains.map(([k, d]) => (
            <span key={k} class={`t ${d > 0 ? 'good' : 'bad'}`}>
              {k} {signed(d)}
            </span>
          ))}
        </div>
      )}
      <Submissions />
      <div class="col ct-box ct-tight">
        <span class="lab">Ensuite</span>
        <span>
          {last
            ? 'Les résultats de la partie'
            : next
              ? `Manche ${next.round + 1} · ${configured.value?.rounds?.[next.round] ?? ''}`
              : `Piste ${(seg?.pos ?? t.index + 1) + 1} / ${seg?.n ?? t.total}${t.next ? ` · ${t.next.map(answerText).filter(Boolean).join(' — ')}` : ''}`}
        </span>
      </div>
      <Foot note="La TV montre les réponses et les points jusqu'à ce que vous passiez à la suite.">
        <button class="primary ct-go" onClick={() => conn.send('skip')}>
          {last ? 'Voir les résultats' : 'Piste suivante'} → <span class="kbd">Entrée</span>
        </button>
      </Foot>
    </section>
  )
}

// Pick is a team choosing the next theme on its phones; the gamemaster can pass the choice.
function Pick({ children }: { children: ComponentChildren }) {
  const pk = pick.value
  const team = pk.picker.team
  return (
    <>
      <span class="lab">{roundLine()}</span>
      {children}
      <section class="col ct-alert">
        <b class="warn">◷ EN ATTENTE DU CHOIX</b>
        <h1 class="d ct-title-l">
          <Glyph team={team} />
          {unitName(pk.picker)}
        </h1>
        <p>
          {team && pk.chooser ? (
            <>
              choisit un thème : c'est <b>{pk.chooser}</b>, capitaine, qui choisit sur son téléphone.
            </>
          ) : (
            `${chooserName(pk)} choisit un thème sur son téléphone.`
          )}
        </p>
      </section>
      <section class="col ct-tight">
        <h2 class="lab">Thèmes proposés · {pk.themes.length}</h2>
        <div class="cards">
          {pk.themes.map((th: Data) => (
            <div key={th.id ?? th.name} class="card ct-static">
              <b>{th.name}</b>
            </div>
          ))}
        </div>
      </section>
      <Foot note="si le capitaine ne répond pas ou a quitté la salle">
        <button onClick={() => conn.send('skip')}>
          Passer ce choix <span class="kbd">S</span>
        </button>
      </Foot>
    </>
  )
}

// Wager is each team betting part of its score, in secret, before the track.
function Wager({ children }: { children: ComponentChildren }) {
  const ls: Data[] = wagerRequest.value.limits
  const placed = ls.filter((l) => l.placed).length
  return (
    <>
      <span class="lab">{roundLine()}</span>
      {children}
      <div class="row ct-between">
        <h1 class="d ct-title-l">Mises</h1>
        <span>
          <b class="ct-big">{placed}</b> / {ls.length} ont misé
        </span>
      </div>
      <p class="note">{ls.some((l) => l.team) ? 'Chaque équipe' : 'Chacun'} mise en secret sur son téléphone, jusqu'à son score. La piste démarre quand tout le monde a misé.</p>
      <ul class="col ct-tight">
        {ls.map((l) => (
          <li key={unitName(l)} class={l.placed ? 'row ct-line' : 'row ct-line ct-waiting'}>
            <Glyph team={l.team} />
            <b class="ct-grow">{unitName(l)}</b>
            <span class="note">jusqu'à {l.max}</span>
            {l.placed ? <span class="t fg">✓ a misé</span> : <span class="t warn">◷ en attente</span>}
          </li>
        ))}
      </ul>
      <p class="note">Les montants restent secrets jusqu'à la réponse, ici comme sur la TV.</p>
      <Foot note="si une équipe tarde trop">
        <button onClick={() => conn.send('skip')}>
          Passer cette piste <span class="kbd">S</span>
        </button>
      </Foot>
    </>
  )
}

// Paused is the gamemaster's pause, or a technical one: what is missing, and how to go on.
function Paused({ p }: { p: Data }) {
  const tech = p.reason !== 'control'
  const teamOf = (name: string) => lobby.value.players.find((x: Data) => x.name === name)?.team
  return (
    <>
      <section class={tech ? 'col ct-alert ct-dashed' : 'col ct-alert'} role="alert">
        <span class="t warn" style={{ alignSelf: 'flex-start' }}>
          {tech ? '▲ Pause technique' : '‖ Pause'}
        </span>
        <h1 class="d ct-title-l">{tech ? 'La partie attend' : 'Partie en pause'}</h1>
        <p>Scores et piste en cours sont gardés.{tech && ' Réglez ce qui manque, ou reprenez sans.'}</p>
      </section>
      {tech && (
        <section class="col ct-tight">
          <h2 class="lab">Ce qui manque</h2>
          {p.hostMissing && (
            <div class="row ct-issue">
              <span class="warn">▲</span>
              <span class="col ct-grow ct-tight">
                <b>L'écran de jeu est déconnecté</b>
                <span class="note">{isLocalPage ? 'rouvrez-le sur la TV' : 'Rouvrez-le sur le PC hôte : il ne peut pas être rouvert depuis ce téléphone.'}</span>
              </span>
              {isLocalPage && <button onClick={openHost}>Ouvrir l'écran de jeu</button>}
            </div>
          )}
          {p.missingPlayers.map((name: string) => (
            <div key={name} class="row ct-issue">
              <span class="warn">▲</span>
              <span class="col ct-grow ct-tight">
                <b>{name} est déconnecté</b>
                {teamOf(name) && <span class="note">{teamOf(name)}</span>}
              </span>
              <button onClick={() => conn.send('reconnect-invite', { name })}>Reconnecter</button>
              <button class="ghost mu" onClick={() => conn.send('kick', { name })}>
                Exclure
              </button>
            </div>
          ))}
          {p.missingPlayers.length > 0 && (
            <p class="note">« Reconnecter » affiche un QR code personnel : le joueur le scanne et retrouve sa place et ses points.</p>
          )}
        </section>
      )}
      <Foot note={tech && p.hostMissing ? 'Sans écran de jeu, la musique ne joue pas.' : undefined}>
        <button class="primary ct-go" onClick={() => conn.send('resume')}>
          {tech ? 'Reprendre sans les absents' : 'Reprendre'} <span class="kbd">Entrée</span>
        </button>
      </Foot>
    </>
  )
}
