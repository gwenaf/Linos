import { signal } from '@preact/signals'
import type { RefObject } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { Data } from './ws'

// Teams are told apart by a shape next to their name, never by colour alone.
const GLYPHS = ['', 'g-ci', 'g-tr', 'g-di', 'g-st', 'g-pl', 'g-hx', 'g-ri']
let teamOrder: string[] = []
/** setTeams records the lobby's team order, so every screen gives a team the same shape. With no team
 * left the last order stays: a ranking still shows the teams that have just split. */
export const setTeams = (teams: string[]) => {
  if (teams.length) teamOrder = teams
}

/** Glyph is a team's shape; nothing for a player without a team. */
export function Glyph({ team }: { team?: string | null }) {
  if (!team) return null
  let i = teamOrder.indexOf(team)
  // A team missing from the lobby (left since): a stable shape from its name.
  if (i < 0) i = [...team].reduce((h, c) => h + c.charCodeAt(0), 0)
  return <span class={`g ${GLYPHS[i % GLYPHS.length]}`} aria-hidden="true" />
}

export function Qr({ url, caption }: { url: string; caption: string }) {
  return (
    <figure class="qr">
      <img src={`/qr.png?data=${encodeURIComponent(url)}`} alt={caption} />
      <figcaption>
        {caption}
        <br />
        <code>{url}</code>
      </figcaption>
    </figure>
  )
}

/** Display label of a team or solo player payload ({team} or {name}). */
// themeLevel colours a theme by its difficulty, read from its points multiplier: easy, hard (above ×1)
// or harder (×2 and more). No class when no theme of the list is harder than another.
const themeFactor = (t: Data): number => t.multiplier ?? 1
export function themeLevel(th: Data, all: Data[]): string {
  if (!all.some((t) => themeFactor(t) > 1)) return ''
  return themeFactor(th) >= 2 ? 'level-harder' : themeFactor(th) > 1 ? 'level-hard' : 'level-easy'
}

// byDifficulty lists themes from the easiest to the hardest, in pack order within a difficulty.
export const byDifficulty = (themes: Data[]): Data[] => [...themes].sort((a, b) => themeFactor(a) - themeFactor(b))

// ThemeLegend says once what each colour pays, instead of on every theme.
export function ThemeLegend({ themes }: { themes: Data[] }) {
  const factors = [...new Set(themes.map(themeFactor))].sort((a, b) => a - b)
  if (factors.length < 2) return null
  return (
    <p class="theme-legend">
      {factors.map((k) => (
        <span key={k} class={themeLevel({ multiplier: k }, themes)}>
          ■ points ×{String(k).replace('.', ',')}
        </span>
      ))}
    </p>
  )
}

export function unitName(d: Data): string {
  return d.team ?? d.name
}

/** Who picks a theme: the player, or "Alice (Les Rouges)" for a team's captain. */
// signed writes points won or lost with their sign.
export const signed = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0')

export function chooserName(pick: Data): string {
  return pick.picker.team && pick.chooser ? `${pick.chooser} (${pick.picker.team})` : unitName(pick.picker)
}

/** Keeps the latest score of each team or player; key is the display label. */
export function scoreKey(d: Data): string {
  return d.team ?? d.name
}

/** Builds the score table from the results list of a state snapshot. */
export function scoreTable(results: Data[]): Record<string, number> {
  return Object.fromEntries(results.map((r) => [scoreKey(r), r.score]))
}

export function Scores({ scores }: { scores: Record<string, number> }) {
  const rows = Object.entries(scores).sort((a, b) => b[1] - a[1])
  if (rows.length === 0) return null
  return (
    <ol class={rows.length > 12 ? 'scores many' : 'scores'} style={{ '--n': rows.length }}>
      {rows.map(([name, score]) => (
        <li key={name}>
          <span>{name}</span>
          <strong>{score}</strong>
        </li>
      ))}
    </ol>
  )
}

export function Results({ data }: { data: Data }) {
  return (
    <section class="results">
      <h2>{data.name ? `Fin de la manche ${data.name}` : data.reason === 'aborted' ? 'Partie annulée' : 'Résultats'}</h2>
      <ol>
        {data.results.map((r: Data) => (
          <li key={r.team ?? r.name}>
            <span>{r.team ?? r.name}</span>
            <strong>{r.score}</strong>
          </li>
        ))}
      </ol>
    </section>
  )
}

export function Answers({ guesses }: { guesses: Data[] }) {
  return (
    <ul class="answers">
      {guesses.map((g) => (
        <li key={g.label}>
          <strong>{g.label}</strong> : {g.type === 'text' ? g.answers.join(' / ') : String(g.answer)}
        </li>
      ))}
    </ul>
  )
}

// Dropped folders arrive as entries: walk them to collect every file inside.
export async function droppedFiles(entries: FileSystemEntry[]): Promise<File[]> {
  const files: File[] = []
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      files.push(await new Promise<File>((ok, ko) => (entry as FileSystemFileEntry).file(ok, ko)))
      return
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader()
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((ok, ko) => reader.readEntries(ok, ko))
      if (batch.length === 0) return
      for (const child of batch) await walk(child)
    }
  }
  for (const entry of entries) await walk(entry)
  return files
}

export const IMAGE = /\.(jpe?g|png|webp|gif|avif)$/i
export const VIDEO = /\.(mp4|m4v|webm)$/i

export type Effects = { audio: boolean; video: boolean; blur: number; pixelate: number; grayscale: number; image: string }
const numeric = ['blur', 'pixelate', 'grayscale'] as const

// effectsAt applies the reveal steps at t seconds of play: switches take the last step reached,
// numeric effects move linearly from the last step setting them to the next one.
export function effectsAt(steps: Data[] | null | undefined, t: number): Effects {
  const at = (s: Data) => s.at ?? 0
  const sorted = [...(steps ?? [])].sort((a, b) => at(a) - at(b))
  const e: Effects = { audio: true, video: true, blur: 0, pixelate: 0, grayscale: 0, image: '' }
  for (const s of sorted.filter((s) => at(s) <= t)) {
    if (s.audio != null) e.audio = s.audio
    if (s.video != null) e.video = s.video
    if (s.image != null) e.image = s.image
  }
  for (const k of numeric) {
    const set = sorted.filter((s) => s[k] != null)
    const prev = set.filter((s) => at(s) <= t).at(-1)
    const next = set.find((s) => at(s) > t)
    if (prev) e[k] = next ? prev[k] + ((next[k] - prev[k]) * (t - at(prev))) / (at(next) - at(prev)) : prev[k]
  }
  return e
}

// finalEffects unveils the media once the track ends; an audio track keeps its picture.
export function finalEffects(steps: Data[] | null | undefined, media: string): Effects {
  const image = VIDEO.test(media) ? '' : effectsAt(steps, Infinity).image
  return { audio: true, video: true, blur: 0, pixelate: 0, grayscale: 0, image }
}

// Stage shows a track's media with its effects. Pixelation draws the picture shrunk on a canvas,
// scaled back up without smoothing.
export function Stage(props: {
  src: string
  effects: Effects
  imageUrl: (name: string) => string
  mediaRef?: RefObject<HTMLVideoElement>
  onStarted?: () => void
}) {
  const { src, effects: e, imageUrl, onStarted } = props
  const ownRef = useRef<HTMLVideoElement>(null)
  const video = props.mediaRef ?? ownRef
  const picture = useRef<HTMLImageElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const pixelate = useRef(e.pixelate)
  pixelate.current = e.pixelate
  const isImage = IMAGE.test(src)
  const showsPicture = isImage || !!e.image
  const pixelated = e.pixelate > 1

  useEffect(() => {
    if (!pixelated) return
    let frame = 0
    const draw = () => {
      const c = canvas.current
      const img = picture.current
      const v = video.current
      const [source, w, h] = showsPicture && img ? [img, img.naturalWidth, img.naturalHeight] : v ? [v, v.videoWidth, v.videoHeight] : [null, 0, 0]
      if (c && source && w > 0) {
        c.width = Math.max(1, Math.round(w / pixelate.current))
        c.height = Math.max(1, Math.round(h / pixelate.current))
        c.getContext('2d')!.drawImage(source, 0, 0, c.width, c.height)
      }
      frame = requestAnimationFrame(draw)
    }
    draw()
    return () => cancelAnimationFrame(frame)
  }, [pixelated, showsPicture, src])

  const style = { filter: `blur(${e.blur}px) grayscale(${e.grayscale})`, visibility: e.video ? 'visible' : 'hidden' }
  const hidden = { display: 'none' }
  return (
    <div class="stage">
      {showsPicture && <img ref={picture} src={e.image ? imageUrl(e.image) : src} style={pixelated ? hidden : style} onLoad={isImage ? onStarted : undefined} />}
      {!isImage && <video ref={video} src={src} muted={!e.audio} style={showsPicture || pixelated ? hidden : style} onPlaying={onStarted} />}
      {pixelated && <canvas ref={canvas} style={style} />}
    </div>
  )
}

// whenLoaded runs fn once the media knows its duration; a cached media may know it before the page asks.
export function whenLoaded(v: HTMLMediaElement, fn: () => void) {
  if (v.readyState >= HTMLMediaElement.HAVE_METADATA) fn()
  else v.onloadedmetadata = fn
}

// outroVolume is the media volume `after` seconds past the track end: full, then fading out
// over the last 10 seconds of the outro; 0 means the media stops.
export function outroVolume(outro: number, after: number): number {
  const left = outro - after
  return left <= 0 ? 0 : Math.min(1, left / Math.min(10, outro))
}

const BANNER = String.raw` _     ___ _   _  ___  ____
| |   |_ _| \ | |/ _ \/ ___|
| |    | ||  \| | | | \___ \
| |___ | || |\  | |_| |___) |
|_____|___|_| \_|\___/|____/`

// Banner is the Linos title, drawn in ASCII: the app's only decoration.
export function Banner() {
  return (
    <pre class="ascii" aria-label="Linos">
      {BANNER}
    </pre>
  )
}

// TimeBar shrinks as time runs out, and turns to a warning for the last 5 seconds.
export function TimeBar({ left, total }: { left: number; total: number }) {
  const share = total > 0 ? Math.min(1, Math.max(0, left / total)) : 0
  return (
    <div class={left <= 5 ? 'timebar last' : 'timebar'}>
      <span style={{ width: `${share * 100}%` }} />
    </div>
  )
}

// AnswerClock counts down the holder's answer time from since (performance.now() when the hand was taken).
export function AnswerClock({ total, since }: { total: number; since: number }) {
  const [, redraw] = useState(0)
  useEffect(() => {
    const id = setInterval(() => redraw((x) => x + 1), 250)
    return () => clearInterval(id)
  }, [])
  // since is in the future during a tie draw: the clock stays full until then.
  const left = Math.min(total, total - (performance.now() - since) / 1000)
  return (
    <>
      <strong class="countdown">{Math.max(0, Math.ceil(left))}</strong>
      <TimeBar left={left} total={total} />
    </>
  )
}

// withZeros lists every team and solo player of the lobby in the scores, also those without a point yet.
export function withZeros(scores: Record<string, number>, lobby: Data): Record<string, number> {
  const units: string[] = [...lobby.teams, ...lobby.players.filter((p: Data) => !p.team).map((p: Data) => p.name)]
  return { ...Object.fromEntries(units.map((u) => [u, 0])), ...scores }
}

/** roundIntro is the round being announced, until the gamemaster starts it (first track, theme pick or wagers). */
export const roundIntro = signal<Data | null>(null)

/** followRoundIntro keeps roundIntro in step with the server, on every screen. */
export function followRoundIntro(conn: { on: (type: string, handler: (d: Data) => void) => void }) {
  conn.on('state', (d) => (roundIntro.value = d.trackState === 'round' ? d.round : null))
  conn.on('round-start', (d) => (roundIntro.value = d))
  for (const over of ['track-start', 'theme-pick-request', 'wager-request', 'game-end']) conn.on(over, () => (roundIntro.value = null))
}

/** howToAnswer tells the players, in a line, how the answers of a round are given. */
export const howToAnswer = (d: Data) =>
  d.mode === 'simultaneous' ? 'Tout le monde répond sur son téléphone' : d.via === 'device' ? 'Buzzez, puis répondez sur votre téléphone' : 'Buzzez, puis répondez à voix haute'
