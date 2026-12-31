import { signal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { IMAGE, Stage, droppedFiles, effectsAt, finalEffects, outroVolume, whenLoaded } from './ui'
import { Waveform } from './waveform'
import { merge } from './merge'
import { type RoundType, applyType, baseRules, describe, roundTypes, typeOf } from './rounds'
import type { Data } from './ws'

// Pack editor: folder packs of packs/, host rights only. The manifest is edited as loaded, so fields
// this page does not show yet are kept when saving. One screen: the questions on the left, the open
// question (or a round, the settings, the export) on the right; every change is saved shortly after.
const packs = signal<string[]>([])
const archives = signal<string[]>([])
const current = signal('')
const manifest = signal<Data>(null)
const media = signal<string[]>([])
const problems = signal<string[]>([])
const status = signal('')
const dirty = signal(false)
const preview = signal<Data>(null)
const newName = signal('')
const dragging = signal(false)
const exported = signal(false)
// playlist holds the tracks of a round being previewed, in play order.
const playlist = signal<string[]>([])
// step is what the right panel shows: "q:<track id>", "theme:<id>", "round:<index>", "new-round", "wizard",
// "settings" or "export".
const step = signal('settings')

const AUDIO = /\.(mp3|m4a|aac|ogg|opus|flac|wav)$/i
const MEDIA = /\.(mp3|m4a|aac|ogg|opus|flac|wav|mp4|m4v|webm|jpe?g|png|webp|gif)$/i
const DEFAULT_DURATION = 30

const packUrl = (suffix = '') => `/api/edit/${encodeURIComponent(current.value)}${suffix}`
const mediaUrl = (name: string) => packUrl(`/media/${name.split('/').map(encodeURIComponent).join('/')}`)
const value = (e: Event) => (e.target as HTMLInputElement).value
const optionalNumber = (v: string) => (v === '' ? undefined : Number(v))

addEventListener('beforeunload', (e) => {
  if (dirty.value) e.preventDefault()
})

// request is fetch, saying so when Linos cannot be reached (closed, or stopped) instead of failing silently.
async function request(url: string, init?: RequestInit) {
  try {
    return await fetch(url, init)
  } catch (err) {
    status.value = "Linos ne répond pas : vérifiez qu'il est toujours lancé, puis réessayez."
    throw err
  }
}

async function listPacks() {
  const d = await (await request('/api/edit')).json()
  packs.value = d.folders
  archives.value = d.archives
}

// unpack copies an exported archive into a new folder pack, then opens it.
async function unpack(name: string) {
  const res = await request('/api/edit/unpack', { method: 'POST', body: JSON.stringify({ name }) })
  if (!res.ok) {
    status.value = `Impossible d'ouvrir l'archive : ${await res.text()}`
    return
  }
  const d = await res.json()
  await listPacks()
  await open(d.name)
}
listPacks()

async function open(name: string) {
  await save()
  const res = await request(`/api/edit/${encodeURIComponent(name)}`)
  if (!res.ok) {
    status.value = await res.text()
    return
  }
  const d = await res.json()
  current.value = name
  base = structuredClone(d.manifest)
  version = res.headers.get('ETag') ?? ''
  manifest.value = d.manifest
  media.value = d.media
  problems.value = d.problems
  dirty.value = false
  preview.value = null
  status.value = ''
  exported.value = false
  playlist.value = []
  // A new pack opens on the guided setup.
  const first = d.manifest.tracks?.[0]
  if (first) select(first.id)
  else if (d.manifest.rounds?.length) step.value = 'round:0'
  else {
    wizardStep.value = 0
    step.value = 'wizard'
  }
}

const importStart = signal(30)
const importDuration = signal(DEFAULT_DURATION)

// dropFiles starts from what the user has: audio files become a new pack opened on its tracks,
// .linospack archives received from someone join the library once checked by the server.
async function dropFiles(files: File[]) {
  const audio = files.filter((f) => AUDIO.test(f.name))
  const packFiles = files.filter((f) => f.name.endsWith('.linospack'))
  if (audio.length === 0 && packFiles.length === 0) {
    status.value = 'Ni fichier audio (mp3, m4a, aac, ogg, opus, flac, wav) ni pack .linospack.'
    return
  }
  const messages: string[] = []
  if (packFiles.length > 0) {
    status.value = `Ajout de ${packFiles.length} pack(s)…`
    const form = new FormData()
    packFiles.forEach((f) => form.append('files', f, f.name))
    const res = await request('/api/edit/archives', { method: 'POST', body: form })
    if (!res.ok) messages.push(`Échec de l'ajout : ${await res.text()}`)
    else {
      const d = await res.json()
      for (const name of d.saved) if (!d.invalid[name]) messages.push(`Pack ajouté : ${name}.`)
      for (const [name, err] of Object.entries(d.invalid)) messages.push(`${name} refusé, ce n'est pas un pack valide : ${err}`)
    }
    await listPacks()
  }
  if (audio.length > 0) {
    status.value = `Import de ${audio.length} fichier(s)…`
    const form = new FormData()
    audio.forEach((f) => form.append('files', f, f.name))
    const res = await request(`/api/import?start=${importStart.value}&duration=${importDuration.value}`, { method: 'POST', body: form })
    if (!res.ok) messages.push(`Échec de l'import : ${await res.text()}`)
    else {
      const d = await res.json()
      await listPacks()
      await open(d.pack)
      messages.push(`${d.tracks} piste(s) importée(s) : vérifiez les réponses lues dans les tags.`)
    }
  }
  status.value = messages.join(' ')
}

async function create() {
  const name = newName.value.trim()
  const res = await request('/api/edit', { method: 'POST', body: JSON.stringify({ name }) })
  if (!res.ok) {
    status.value = `Création impossible : ${await res.text()}`
    return
  }
  newName.value = ''
  await listPacks()
  await open(name)
}

// Saves run one after the other, so an older manifest never lands after a newer one.
let saving = Promise.resolve()
let saveTimer: ReturnType<typeof setTimeout> | undefined
let edits = 0
// Another editor may work on the same pack: base is the last manifest known to be on disk and version
// its tag. A save from an older version is refused; the other editor's changes are then merged in.
let base: Data = null
let version = ''

// save writes the manifest if it changed; it resolves once every pending save is done.
function save() {
  clearTimeout(saveTimer)
  saving = saving.then(saveNow).catch(() => {}) // request already says when Linos is unreachable
  return saving
}

async function saveNow(): Promise<void> {
  if (!dirty.value || !current.value) return
  const sent = edits
  const body = JSON.stringify(prune(manifest.value))
  status.value = 'Enregistrement…'
  const res = await request(packUrl(), { method: 'PUT', headers: { 'If-Match': version }, body })
  if (res.status === 412) {
    await pull()
    return saveNow()
  }
  if (!res.ok) {
    status.value = `Échec de l'enregistrement : ${await res.text()}`
    return
  }
  const d = await res.json()
  base = JSON.parse(body)
  version = res.headers.get('ETag') ?? ''
  if (sent !== edits) return // changed meanwhile: the next save reports
  problems.value = d.problems
  dirty.value = false
  status.value = `Enregistré ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`
}

// pull brings in what another editor saved, merged with the changes not saved here yet.
async function pull() {
  const name = current.value
  const res = await request(packUrl(), { headers: { 'If-None-Match': version } })
  if (res.status !== 200 || name !== current.value) return
  const d = await res.json()
  const merged = merge(base, prune(manifest.value), d.manifest) as Data
  base = d.manifest
  version = res.headers.get('ETag') ?? ''
  media.value = d.media
  problems.value = d.problems
  manifest.value = merged
  if (preview.value) preview.value = trackById(preview.value.id) ?? null
  status.value = 'Modifié par un autre éditeur : changements repris.'
  if (JSON.stringify(merged) !== JSON.stringify(d.manifest)) {
    dirty.value = true
    edits++
  }
}

// Every two seconds, an open pack takes in the changes of other editors (unchanged: a 304, nothing to do).
let pulling = false
setInterval(() => {
  if (!current.value || pulling || document.hidden) return
  pulling = true
  saving = saving
    .then(pull)
    .catch(() => {})
    .finally(() => (pulling = false))
}, 2000)

// exportPack writes packs/<name>.linospack, media cut by ffmpeg when it is installed.
async function exportPack() {
  await save()
  status.value = 'Export en cours : le découpage des médias peut prendre quelques minutes…'
  const res = await request(packUrl('/export'), { method: 'POST' })
  if (!res.ok) {
    status.value = `Échec de l'export : ${await res.text()}`
    return
  }
  const d = await res.json()
  exported.value = true
  const size = (d.size / 1e6).toFixed(1)
  status.value = d.cut
    ? `Exporté : packs/${d.file} (${size} Mo), médias découpés aux extraits joués.`
    : `Exporté : packs/${d.file} (${size} Mo). ffmpeg introuvable : médias copiés entiers ; installez-le pour réduire la taille.`
}

// reveal opens the file manager on the pack folder, or on its exported archive.
async function reveal(archive = false) {
  const res = await request(packUrl('/reveal' + (archive ? '?archive=1' : '')), { method: 'POST' })
  if (!res.ok) status.value = `Impossible d'ouvrir le dossier : ${await res.text()}`
}

// update edits the manifest in place, then publishes a new reference so the page renders again.
// The change is saved automatically a moment later: no button, nothing to forget.
function update(fn: (m: Data) => void) {
  fn(manifest.value)
  manifest.value = { ...manifest.value }
  dirty.value = true
  edits++
  clearTimeout(saveTimer)
  saveTimer = setTimeout(save, 800)
}

const isObject = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)

// prune drops the empty objects left by cleared fields ("rules": {"answer": {}}).
function prune(v: Data): Data {
  if (Array.isArray(v)) return v.map(prune)
  if (!isObject(v)) return v
  const out: Data = {}
  for (const [k, x] of Object.entries(v)) {
    const p = prune(x)
    if (p !== undefined && !(isObject(p) && Object.keys(p).length === 0)) out[k] = p
  }
  return out
}

// put sets a nested field of o, creating the objects on the way; an empty value removes the field,
// so a round falls back on the pack rules and the pack on the game defaults.
function put(o: Data, path: string[], v: unknown) {
  update(() => {
    const parent = path.slice(0, -1).reduce((x, k) => (x[k] ??= {}), o)
    if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) delete parent[path[path.length - 1]]
    else parent[path[path.length - 1]] = v
  })
}
const get = (o: Data, path: string[]) => path.reduce((x, k) => x?.[k], o)

// renameRef follows a renamed (or deleted, when to is undefined) track or theme id in every list referencing it.
function renameRef(kind: 'tracks' | 'themes', from: string, to?: string) {
  const m = manifest.value
  const lists: (string[] | undefined)[] =
    kind === 'tracks'
      ? (m.rounds ?? []).map((r: Data) => r.tracks)
      : [...(m.tracks ?? []).map((t: Data) => t.themes), ...(m.rounds ?? []).map((r: Data) => r.themes), m.game?.tiebreak?.themes]
  for (const list of lists) {
    const i = list?.indexOf(from) ?? -1
    if (i < 0) continue
    if (to) list![i] = to
    else list!.splice(i, 1)
  }
}

type Field = { o: Data; path: string[]; label: string }

// A field left empty takes the value at the same path of base, shown greyed: the pack rules for a
// round, the game defaults for the pack. A value set over an inherited one is marked, with a way back.
function Fld({ o, path, label, base, children }: Field & { base?: Data; children: ComponentChildren }) {
  const set = base !== undefined && get(o, path) !== undefined && get(base, path) !== undefined
  return (
    <label class={set ? 'fld set' : 'fld'}>
      {label && <span class="lab">{label}</span>}
      {set ? (
        <span class="row" style={{ flexWrap: 'nowrap' }}>
          {children}
          <button class="sm ghost" type="button" title="Revenir à la valeur par défaut" aria-label="Revenir à la valeur par défaut" onClick={() => put(o, path, undefined)}>
            ↺
          </button>
        </span>
      ) : (
        children
      )}
      {set && <span class="set-note">modifié</span>}
    </label>
  )
}

function Num({ o, path, label, int, placeholder, base }: Field & { int?: boolean; placeholder?: string; base?: Data }) {
  const inherited = base && get(base, path)
  return (
    <Fld o={o} path={path} label={label} base={base}>
      <input
        type="number"
        step={int ? 1 : 'any'}
        value={get(o, path) ?? ''}
        aria-label={label || undefined}
        placeholder={placeholder ?? (inherited === undefined ? undefined : String(inherited))}
        onChange={(e) => {
          const n = optionalNumber(value(e))
          put(o, path, int && n !== undefined ? Math.round(n) : n)
        }}
      />
    </Fld>
  )
}

function Text({ o, path, label, big }: Field & { big?: boolean }) {
  return (
    <label class="fld">
      <span class="lab">{label}</span>
      <input class={big ? 'big' : undefined} value={get(o, path) ?? ''} onChange={(e) => put(o, path, value(e).trim())} />
    </label>
  )
}

// Pick chooses among fixed values; the empty choice keeps the inherited or default value.
function Pick({ o, path, label, options, bool, base }: Field & { options: [string, string][]; bool?: boolean; base?: Data }) {
  const v = get(o, path)
  const inherited = base && get(base, path)
  const inheritedText = inherited === undefined ? '' : (options.find(([x]) => x === String(inherited))?.[1] ?? String(inherited))
  return (
    <Fld o={o} path={path} label={label} base={base}>
      <select
        value={v === undefined ? '' : String(v)}
        aria-label={label || undefined}
        onChange={(e) => {
          const s = value(e)
          put(o, path, bool && s !== '' ? s === 'true' : s)
        }}
      >
        <option value="">{inheritedText ? `${inheritedText} (par défaut)` : '—'}</option>
        {options.map(([val, text]) => (
          <option key={val} value={val}>
            {text}
          </option>
        ))}
      </select>
    </Fld>
  )
}

// Ids toggles values of a list; checked values are appended, so the click order is the list order.
function Ids({ o, path, label, options }: Field & { options: [string, string][] }) {
  const list: string[] = get(o, path) ?? []
  return (
    <fieldset class="col" style={{ gap: '8px' }}>
      <legend>{label}</legend>
      {options.length === 0 && <span class="note">aucun</span>}
      {options.map(([val, text]) => (
        <label key={val} class="dis">
          <input
            type="checkbox"
            checked={list.includes(val)}
            onChange={(e) => put(o, path, (e.target as HTMLInputElement).checked ? [...list, val] : list.filter((x) => x !== val))}
          />
          {text}
        </label>
      ))}
    </fieldset>
  )
}

const yesNo: [string, string][] = [
  ['true', 'oui'],
  ['false', 'non'],
]
const themeOptions = (): [string, string][] => (manifest.value.themes ?? []).map((t: Data) => [t.id, t.name || t.id])

// rulesBase is what a rules object inherits: the pack rules for a round, the game defaults for the pack.
const rulesBase = (o: Data) => ({ rules: baseRules(o === manifest.value ? undefined : manifest.value) })

// changedRules counts the rules o sets over what it inherits.
function changedRules(o: Data): number {
  const count = (v: unknown): number => (isObject(v) ? Object.values(v as Data).reduce((n: number, x) => n + count(x), 0) : v === undefined ? 0 : 1)
  return count(o.rules)
}

// Rules edits a rules object: the pack defaults, or a round's overrides (empty fields inherit).
function Rules({ o }: { o: Data }) {
  const r = (...path: string[]) => ['rules', ...path]
  const ranks: number[] | undefined = get(o, r('scoring', 'ranks'))
  const base = rulesBase(o)
  return (
    <>
      <fieldset>
        <legend>Réponses</legend>
        <div class="fields">
          <Num o={o} path={r('duration')} label="Durée d'une piste (s)" base={base} />
          <Pick o={o} path={r('answer', 'mode')} label="Mode" options={[['buzz', 'buzz'], ['simultaneous', 'simultanées']]} base={base} />
          <Pick o={o} path={r('answer', 'via')} label="Sur" options={[['oral', "l'oral"], ['device', 'le téléphone']]} base={base} />
          <Num o={o} path={r('answer', 'answerTime')} label="Temps de réponse (s)" base={base} />
          <Pick o={o} path={r('answer', 'pauseOnBuzz')} label="Pause au buzz" options={yesNo} bool base={base} />
          <Num o={o} path={r('answer', 'attempts')} label="Essais" int base={base} />
          <Num o={o} path={r('answer', 'wrongLockout')} label="Blocage après erreur (s)" base={base} />
          <Pick o={o} path={r('answer', 'rebound')} label="Rebond" options={[['none', 'aucun'], ['others', 'les autres'], ['all', 'tout le monde']]} base={base} />
          <Num o={o} path={r('answer', 'fuzziness')} label="Tolérance aux fautes (0 à 1)" base={base} />
          <Pick
            o={o}
            base={base}
            path={r('answer', 'partial')}
            label="Réponse incomplète"
            options={[
              ['each', 'chaque élément trouvé rapporte'],
              ['all', 'tout ou rien : comptée fausse'],
            ]}
          />
          <Num o={o} path={r('answer', 'incompletePenalty')} label="Pénalité si incomplète" int base={base} />
        </div>
      </fieldset>
      <fieldset>
        <legend>Points</legend>
        <div class="fields">
          <Pick
            o={o}
            base={base}
            path={r('scoring', 'type')}
            label="Barème"
            options={[['speed', 'rapidité'], ['fixed', 'fixe'], ['rank', 'classement'], ['wager', 'mise']]}
          />
          <Num o={o} path={r('scoring', 'max')} label="Max" int base={base} />
          <Num o={o} path={r('scoring', 'min')} label="Min" int base={base} />
          <label class="fld">
            <span class="lab">Classement</span>
            <input
              value={ranks?.join(', ') ?? ''}
              placeholder={get(base, r('scoring', 'ranks'))?.join(', ')}
              onChange={(e) => put(o, r('scoring', 'ranks'), value(e).split(',').map((x) => x.trim()).filter(Boolean).map(Number))}
            />
          </label>
          <Num o={o} path={r('scoring', 'wrongPenalty')} label="Pénalité d'erreur" int base={base} />
          <Num o={o} path={r('scoring', 'reboundBonus')} label="Bonus de rebond" int base={base} />
          <Num o={o} path={r('jokers', 'double')} label="Jokers double" int base={base} />
        </div>
      </fieldset>
      <fieldset>
        <legend>Thème choisi</legend>
        <div class="fields">
          <Num o={o} path={r('owner', 'headStart')} label="Avance du choisisseur (s)" base={base} />
          <Num o={o} path={r('owner', 'othersLast')} label="Seul jusqu'à son buzz, les autres aux dernières (s)" base={base} />
          <Pick o={o} path={r('owner', 'exclusive')} label="Exclusif" options={yesNo} bool base={base} />
          <Num o={o} path={r('owner', 'othersBonus')} label="Bonus des autres" int base={base} />
          <Num o={o} path={r('owner', 'othersMultiplier')} label="Points des autres multipliés par" int base={base} />
          <Num o={o} path={r('owner', 'stolenPenalty')} label="Le choisisseur perd (points fixes)" int base={base} />
          <Pick o={o} path={r('owner', 'stolenLosesPoints')} label="Le choisisseur perd les points volés" options={yesNo} bool base={base} />
        </div>
      </fieldset>
    </>
  )
}

// Advanced folds the rules of a round or of the pack away, telling how many are changed.
function Advanced({ o, note, children }: { o: Data; note: string; children?: ComponentChildren }) {
  const n = changedRules(o)
  return (
    <details class="sec">
      <summary>
        Réglages avancés <span class="note">· {note}</span>
        <span class="spacer" />
        {n > 0 && <span class="t warn">{n} modifié{n > 1 ? 's' : ''}</span>}
      </summary>
      <div class="secb">
        {children}
        <Rules o={o} />
      </div>
    </details>
  )
}

const splitList = (v: string) => v.split(';').map((a) => a.trim()).filter(Boolean)

// retype switches a guess between free text, multiple choice and number, keeping what still fits.
function retype(g: Data, type: string) {
  const known: string[] = g.type === 'choice' ? g.choices ?? [] : g.type === 'text' ? g.answers ?? [] : []
  for (const k of ['answers', 'answer', 'choices', 'choicesAt', 'tolerance']) delete g[k]
  g.type = type
  if (type === 'text') g.answers = known
  if (type === 'choice') {
    g.choices = known
    if (known.length > 0) g.answer = known[0]
  }
}

const guessTypes: [string, string][] = [
  ['text', 'Texte'],
  ['choice', 'Choix'],
  ['number', 'Nombre'],
]

// Guesses edits what players must find: free text, a multiple choice or a number.
function Guesses({ track }: { track: Data }) {
  return (
    <>
      {(track.guesses ?? []).map((g: Data, j: number) => (
        <div key={j} class="guess">
          <label class="fld">
            <span class="lab">Élément</span>
            <input value={g.label} placeholder="ex. Artiste" style={{ fontWeight: 800 }} onInput={(e) => update(() => (g.label = value(e)))} />
          </label>
          <div class="fld">
            <span class="lab">Type</span>
            <div class="seg" role="group" aria-label="Type">
              {guessTypes.map(([type, name]) => (
                <button key={type} type="button" aria-pressed={g.type === type} onClick={() => g.type !== type && update(() => retype(g, type))}>
                  {name}
                </button>
              ))}
            </div>
          </div>
          {g.type === 'text' && (
            <label class="fld grow">
              <span class="lab">Réponses acceptées, séparées par ;</span>
              <input value={(g.answers ?? []).join(' ; ')} onChange={(e) => update(() => (g.answers = splitList(value(e))))} />
              <span class="note">Les petites fautes sont tolérées.</span>
            </label>
          )}
          {g.type === 'choice' && (
            <div class="grow">
              <label class="fld">
                <span class="lab">Choix proposés, séparés par ;</span>
                <input
                  value={(g.choices ?? []).join(' ; ')}
                  onChange={(e) =>
                    update(() => {
                      g.choices = splitList(value(e))
                      if (!g.choices.includes(g.answer)) g.answer = g.choices[0]
                    })
                  }
                />
              </label>
              {(g.choices ?? []).length > 0 && (
                <div class="row" role="radiogroup" aria-label="Bonne réponse">
                  <span class="lab">Bonne réponse</span>
                  {(g.choices ?? []).map((c: string) => (
                    <button key={c} type="button" role="radio" aria-checked={g.answer === c} class={g.answer === c ? 'sm primary' : 'sm'} onClick={() => update(() => (g.answer = c))}>
                      {g.answer === c && '✓ '}
                      {c}
                    </button>
                  ))}
                </div>
              )}
              <div class="row">
                <span class="note">Choix affichés sur les téléphones à</span>
                <input
                  type="number"
                  style={{ width: '64px', height: '30px' }}
                  aria-label="Choix affichés à (s)"
                  value={g.choicesAt ?? ''}
                  onChange={(e) => put(g, ['choicesAt'], optionalNumber(value(e)))}
                />
                <span class="note">s (vide : dès le début)</span>
              </div>
            </div>
          )}
          {g.type === 'number' && (
            <>
              <div class="fld short">
                <Num o={g} path={['answer']} label="Réponse" />
              </div>
              <div class="fld short">
                <Num o={g} path={['tolerance']} label="Tolérance ±" placeholder="0" />
              </div>
              {typeof g.answer === 'number' && (
                <span class="note" style={{ marginTop: '30px' }}>
                  accepte de {g.answer - (g.tolerance ?? 0)} à {g.answer + (g.tolerance ?? 0)}
                </span>
              )}
            </>
          )}
          <button class="sm ghost danger x" aria-label={`Supprimer l'élément ${g.label}`} onClick={() => update(() => track.guesses.splice(j, 1))}>
            ✕
          </button>
        </div>
      ))}
      <button class="sm" style={{ alignSelf: 'flex-start' }} onClick={() => update(() => (track.guesses = [...(track.guesses ?? []), { label: '', type: 'text', answers: [] }]))}>
        + élément à trouver
      </button>
    </>
  )
}

// Preview plays the extract as the game will: from start, for its duration, at its playback rate,
// with its effects; steps edited here apply live.
function Preview() {
  const t = preview.value
  const video = useRef<HTMLVideoElement>(null)
  const [now, setNow] = useState(0)
  const [run, setRun] = useState(0)
  // Playing only on demand: the preview must not cover the file being located above.
  const [playing, setPlaying] = useState(playlist.value.length > 0)
  const start = t.start ?? 0
  const rate = t.playbackRate ?? 1
  const duration = t.duration ?? manifest.value.rules?.duration ?? DEFAULT_DURATION
  const outro = t.outro ?? 0

  useEffect(() => {
    if (!playing) return
    const began = performance.now()
    let done = false
    const v = video.current
    if (v) {
      whenLoaded(v, () => {
        v.currentTime = start
        v.playbackRate = rate
        v.play().catch(() => {})
      })
    }
    // Pictures have no media clock: the preview counts wall time.
    const id = setInterval(() => {
      const elapsed = v ? (v.currentTime - start) / rate : (performance.now() - began) / 1000
      if (v) v.volume = elapsed < duration ? 1 : outroVolume(outro, elapsed - duration)
      if (elapsed >= duration + outro && !done) {
        done = true
        v?.pause()
        setPlaying(false)
        playNext(t)
      }
      setNow(Math.max(0, Math.min(elapsed, duration + outro)))
    }, 100)
    return () => {
      clearInterval(id)
      v?.pause()
    }
  }, [t.media, start, rate, duration, outro, run, playing])

  const steps: Data[] = t.reveal ?? []
  const hints: Data[] = t.hints ?? []
  const effects = now >= duration ? finalEffects(steps, t.media) : effectsAt(steps, now)
  const images = media.value.filter((x) => IMAGE.test(x))
  return (
    <div class="preview">
      <div class="row">
        {playing ? (
          <button onClick={() => setPlaying(false)}>■ Arrêter</button>
        ) : (
          <button
            class="primary"
            onClick={() => {
              setNow(0)
              setRun(run + 1)
              setPlaying(true)
            }}
          >
            ▶ Écouter comme les joueurs
          </button>
        )}
        <span class="note">
          {now.toFixed(1)} / {duration} s{now >= duration && ' · fin : réponse dévoilée'}
        </span>
      </div>
      <Stage key={`${t.media}-${start}-${run}`} src={mediaUrl(t.media)} effects={effects} imageUrl={mediaUrl} mediaRef={video} />
      {hints
        .filter((h) => (h.at ?? 0) <= now && h.text)
        .map((h, i) => (
          <p class="hint" key={i}>
            {h.text}
          </p>
        ))}
      <div class="row">
        <button class="sm" onClick={() => update(() => (t.reveal = [...steps, { at: Math.round(now * 10) / 10 }]))}>
          + étape à {now.toFixed(1)} s
        </button>
        <button class="sm" onClick={() => update(() => (t.hints = [...hints, { at: Math.round(now * 10) / 10, text: '' }]))}>
          + indice à {now.toFixed(1)} s
        </button>
        <span class="note">ajoute à la tête de lecture</span>
      </div>
      <h3>Étapes</h3>
      {steps.length === 0 ? (
        <p class="note">Aucune : l'image reste nette tout l'extrait.</p>
      ) : (
        <div class="table">
          <table class="effects">
            <thead>
              <tr>
                <th>À (s)</th>
                <th>Son</th>
                <th>Image</th>
                <th>Flou (px)</th>
                <th>Pixels (px)</th>
                <th>Gris (0 à 1)</th>
                <th>Photo fixe</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {steps.map((step, i) => (
                <tr key={i}>
                  <td>
                    <Num o={step} path={['at']} label="" placeholder="0" />
                  </td>
                  <td>
                    <Pick o={step} path={['audio']} label="" options={yesNo} bool />
                  </td>
                  <td>
                    <Pick o={step} path={['video']} label="" options={yesNo} bool />
                  </td>
                  <td>
                    <Num o={step} path={['blur']} label="" />
                  </td>
                  <td>
                    <Num o={step} path={['pixelate']} label="" />
                  </td>
                  <td>
                    <Num o={step} path={['grayscale']} label="" />
                  </td>
                  <td>
                    <select
                      value={step.image === undefined ? '-' : step.image}
                      onChange={(e) =>
                        update(() => {
                          if (value(e) === '-') delete step.image
                          else step.image = value(e)
                        })
                      }
                    >
                      <option value="-">—</option>
                      <option value="">aucune</option>
                      {images.map((x) => (
                        <option key={x} value={x}>
                          {x}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <button class="sm ghost danger" aria-label="Supprimer l'étape" onClick={() => update(() => steps.splice(i, 1))}>
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p class="note">
        Chaque étape s'applique à son instant ; flou, pixelisation et gris varient progressivement jusqu'à l'étape suivante. Vide : inchangé. À
        {' ' + duration} s, fin de l'extrait : image nette et réponse.
      </p>
      <h3>Indices</h3>
      {hints.length === 0 && <p class="note">Aucun.</p>}
      {hints.map((h, i) => (
        <div key={i} class="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-end' }}>
          <div style={{ width: '90px' }}>
            <Num o={h} path={['at']} label="À (s)" placeholder="0" />
          </div>
          <div style={{ flex: 1 }}>
            <Text o={h} path={['text']} label="Texte de l'indice" />
          </div>
          <button class="sm ghost danger" aria-label="Supprimer l'indice" onClick={() => update(() => hints.splice(i, 1))}>
            ✕
          </button>
        </div>
      ))}
    </div>
  )
}

// addRound adds an empty round of a type; the first one takes the questions already there, those of a
// theme excepted: they are drawn by theme rounds.
function addRound(type: RoundType, open = true) {
  update((m) => {
    m.rounds ??= []
    const loose = (m.tracks ?? []).filter((t: Data) => !t.themes?.length)
    if (m.rounds.length === 0 && loose.length > 0) {
      m.rounds.push({ name: 'Manche 1', selection: 'sequence', tracks: loose.map((t: Data) => t.id) })
    }
    const r: Data = { name: `Manche ${m.rounds.length + 1}` }
    applyType(r, type)
    m.rounds.push(r)
  })
  if (open) step.value = `round:${manifest.value.rounds.length - 1}`
}

// Card is one choice among a few, with what it does; tag replaces the "choisi" mark, for cards that add.
function Card({ on, title, text, pick, tag }: { on: boolean; title: string; text: string; pick: () => void; tag?: string }) {
  return (
    <button class={on ? 'card selected' : 'card'} aria-pressed={tag ? undefined : on} onClick={pick}>
      <span class="card-head">
        <strong>{title}</strong>
        {tag ? <span class="kbd">{tag}</span> : on && <span class="t fg">✓ choisi</span>}
      </span>
      <small>{text}</small>
    </button>
  )
}

// TypeCards offers the round types; the one a round still matches is selected.
function TypeCards({ current, onPick, tag }: { current?: RoundType; onPick: (t: RoundType) => void; tag?: string }) {
  return (
    <div class="cards">
      {roundTypes.map((t) => (
        <Card key={t.name} on={t === current} title={t.name} text={t.text} pick={() => onPick(t)} tag={tag} />
      ))}
    </div>
  )
}

// Summary tells in plain words how a round plays, or the pack rules without a round.
function Summary({ r, children }: { r?: Data; children?: ComponentChildren }) {
  return (
    <div class="summary" aria-live="polite">
      <h3>{r ? 'Ce qui se passera' : 'Règles par défaut · ce qui se passera dans chaque manche'}</h3>
      <ul>
        {describe(manifest.value, r).map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
      {children}
    </div>
  )
}

function NewRoundPanel() {
  return (
    <>
      <h1 class="d">Nouvelle manche</h1>
      <p class="mu">Choisissez un type de manche : tout reste modifiable ensuite.</p>
      <TypeCards onPick={(t) => addRound(t)} />
    </>
  )
}

const wizardStep = signal(0)

// finishWizard leaves the guided setup on what to fill first: the first round taking a list of
// questions, where files are dropped, else the first theme.
function finishWizard() {
  const m = manifest.value
  const i = (m.rounds ?? []).findIndex((r: Data) => r.selection === 'sequence')
  const theme = (m.rounds ?? []).find((r: Data) => r.themes?.length)?.themes[0]
  if (i >= 0) step.value = `round:${i}`
  else if (theme) step.value = `theme:${theme}`
  else addQuestion()
}

// Players chooses who plays (each for themselves or in teams) and who referees, as cards.
function Players({ big }: { big?: boolean }) {
  const m = manifest.value
  const teams = m.game?.players?.teams ?? 'none'
  const allowed: string[] = m.game?.control?.allowed ?? []
  const control = allowed.length === 1 ? allowed[0] : ''
  const setControl = (c: string) =>
    update((m) => {
      m.game ??= {}
      if (c) m.game.control = { allowed: [c], default: c }
      else delete m.game.control
      // Without a gamemaster nobody hears oral answers: they are typed on the phones.
      m.rules ??= {}
      m.rules.answer ??= {}
      if (c === 'auto') m.rules.answer.via = 'device'
      else delete m.rules.answer.via
    })
  const setTeams = (t: string) => put(m, ['game', 'players', 'teams'], t === 'none' ? undefined : t)
  const cards = big ? 'cards big' : 'cards'
  return (
    <>
      <fieldset class="col">
        <legend class={big ? 'd' : undefined}>Qui joue ?</legend>
        <div class={cards}>
          <Card on={teams === 'none'} title="Chacun pour soi" text="Chaque joueur marque ses points." pick={() => setTeams('none')} />
          <Card on={teams === 'required'} title="En équipes" text="Les joueurs rejoignent une équipe, qui marque les points." pick={() => setTeams('required')} />
          <Card on={teams === 'optional'} title="Au choix" text="Équipes ou non, décidé au lancement de la partie." pick={() => setTeams('optional')} />
        </div>
        {teams !== 'none' && (
          <div class="row note">
            Équipes : au moins
            <input
              type="number"
              style={{ width: '64px', height: '30px' }}
              aria-label="Nombre minimum d'équipes"
              value={m.game?.players?.minTeams ?? ''}
              onChange={(e) => put(m, ['game', 'players', 'minTeams'], optionalNumber(value(e)))}
            />
            au plus
            <input
              type="number"
              style={{ width: '64px', height: '30px' }}
              aria-label="Nombre maximum d'équipes"
              value={m.game?.players?.maxTeams ?? ''}
              onChange={(e) => put(m, ['game', 'players', 'maxTeams'], optionalNumber(value(e)))}
            />
          </div>
        )}
      </fieldset>
      <fieldset class="col">
        <legend class={big ? 'd' : undefined}>Qui arbitre ?</legend>
        <div class={cards}>
          <Card on={control === 'master'} title="Un maître du jeu" text="Il pilote la partie, écoute les réponses à l'oral et les valide." pick={() => setControl('master')} />
          <Card on={control === 'auto'} title="Personne" text="On tape la réponse sur son téléphone, Linos vérifie seul." pick={() => setControl('auto')} />
          <Card on={control === ''} title="Au choix" text="Décidé au lancement de la partie." pick={() => setControl('')} />
        </div>
      </fieldset>
    </>
  )
}

// WizardTop replaces the top bar during the guided setup: the pack, then where the setup is.
function WizardTop() {
  const at = wizardStep.value
  return (
    <header class="etop">
      <button class="link logo-s" onClick={close} title="Retour aux packs">
        Linos
      </button>
      <span class="mu">/</span>
      <strong>Nouveau pack « {manifest.value.title || current.value} »</strong>
      <span class="spacer" />
      <ol class="steps">
        {['Qui joue ?', 'Manches'].map((name, i) => (
          <li key={i} class={i === at ? 'on' : ''} aria-current={i === at ? 'step' : undefined}>
            <span class="num">{i < at ? '✓' : i + 1}</span>
            {name}
          </li>
        ))}
      </ol>
    </header>
  )
}

// Wizard sets a new pack up in two steps: who plays and who referees, then its rounds.
function Wizard() {
  const m = manifest.value
  const rounds: Data[] = m.rounds ?? []
  if (wizardStep.value === 0) {
    return (
      <div class="wizard narrow">
        <Players big />
        <div class="row foot">
          <button class="ghost" onClick={finishWizard}>
            Passer : tout régler soi-même
          </button>
          <span class="row">
            <span class="note">Modifiable plus tard dans Réglages</span>
            <button class="primary" onClick={() => (wizardStep.value = 1)}>
              Suivant : les manches →
            </button>
          </span>
        </div>
      </div>
    )
  }
  const control = m.game?.control?.allowed?.length === 1 ? m.game.control.allowed[0] : ''
  const teams = m.game?.players?.teams ?? 'none'
  return (
    <div class="wizard">
      <div class="wizard-cols">
        <section class="col" style={{ gap: '10px' }} aria-label="Types de manche">
          <h2 class="lab">Ajouter une manche</h2>
          <p class="note">Choisissez un type de manche : tout reste modifiable ensuite.</p>
          <div class="col" style={{ gap: '10px' }}>
            {roundTypes.map((t) => (
              <Card key={t.name} on={false} title={t.name} text={t.text} tag="+ ajouter" pick={() => addRound(t, false)} />
            ))}
          </div>
        </section>
        <section class="col" style={{ gap: '14px' }} aria-label="Manches du pack">
          <div class="row" style={{ justifyContent: 'space-between' }}>
            <h1 class="d">Vos manches</h1>
            <span class="note">
              {rounds.length} manche{rounds.length > 1 ? 's' : ''}
            </span>
          </div>
          {rounds.map((r, i) => (
            <div key={i} class="wizard-round">
              <span class="num">{i + 1}</span>
              <div class="col">
                <div class="row" style={{ alignItems: 'flex-end' }}>
                  <div style={{ flex: '1 1 220px' }}>
                    <Text o={r} path={['name']} label="Nom" />
                  </div>
                  <label class="fld" style={{ flex: '0 1 220px' }}>
                    <span class="lab">Type de manche</span>
                    <select
                      value={typeOf(r)?.name ?? ''}
                      onChange={(e) => {
                        const t = roundTypes.find((t) => t.name === value(e))
                        if (t) update(() => applyType(r, t))
                      }}
                    >
                      {!typeOf(r) && <option value="">personnalisée</option>}
                      {roundTypes.map((t) => (
                        <option key={t.name} value={t.name}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {r.selection !== 'sequence' ? (
                  <label class="fld">
                    <span class="lab">Thèmes, séparés par ;</span>
                    <input
                      value={(r.themes ?? []).map(themeName).join(' ; ')}
                      placeholder="ex. Rock ; Années 80"
                      onChange={(e) => update((m) => (r.themes = splitList(value(e)).map((name) => themeByName(m, name))))}
                    />
                  </label>
                ) : (
                  <p class="note">Les questions s'ajoutent ensuite, ou déposez des fichiers dans la manche.</p>
                )}
              </div>
              <button class="sm danger" aria-label={`Supprimer la manche ${r.name}`} onClick={() => update((m) => m.rounds.splice(i, 1))}>
                ✕
              </button>
            </div>
          ))}
          <div class="dropzone" style={{ cursor: 'default' }}>
            Cliquez un type à gauche pour ajouter {rounds.length ? `une ${rounds.length + 1}e manche` : 'la première manche'}
          </div>
        </section>
        <aside class="col" style={{ gap: '14px' }} aria-label="Ce qui se passera">
          <h2 class="lab">Ce qui se passera</h2>
          <div class="col timeline">
            {rounds.map((r, i) => (
              <div key={i} class="col" style={{ gap: '6px' }}>
                <strong>
                  {i + 1} · {r.name}
                </strong>
                {describe(m, r).map((x, j) => (
                  <p key={j}>{x}</p>
                ))}
              </div>
            ))}
            <p class="note">
              {teams === 'none' ? 'Chacun pour soi' : teams === 'required' ? 'En équipes' : 'Équipes au choix'} ·{' '}
              {control === 'master' ? 'un maître du jeu valide les réponses.' : control === 'auto' ? 'Linos vérifie les réponses seul.' : 'arbitrage décidé au lancement.'}
            </p>
          </div>
        </aside>
      </div>
      <div class="row foot">
        <button class="ghost" onClick={() => (wizardStep.value = 0)}>
          ← Précédent
        </button>
        <button class="primary" disabled={rounds.length === 0} onClick={finishWizard}>
          Créer le pack
        </button>
      </div>
    </div>
  )
}

// select opens a question; a round preview going on is stopped unless it is the one moving on.
function select(id: string, keepPlaylist = false) {
  if (!keepPlaylist) playlist.value = []
  step.value = `q:${id}`
  preview.value = trackById(id) ?? null
}

// go shows the place of a problem, or any step.
function go(to: string) {
  if (to.startsWith('q:')) select(to.slice(2))
  else step.value = to
}

const emptyGuesses = () => [
  { label: 'Artiste', type: 'text', answers: [] },
  { label: 'Titre', type: 'text', answers: [] },
]

// addQuestion adds an empty question and opens it: in a theme when given, else in a round when given
// (its list, or its first theme).
function addQuestion(round?: number, theme?: string) {
  let id = ''
  update((m) => {
    m.tracks ??= []
    id = newTrackId(m.tracks)
    const t: Data = { id, media: '', guesses: emptyGuesses() }
    const r = round === undefined ? undefined : m.rounds?.[round]
    if (theme) t.themes = [theme]
    else if (r?.selection === 'sequence') r.tracks = [...(r.tracks ?? []), id]
    else if (r?.themes?.length) t.themes = [r.themes[0]]
    m.tracks.push(t)
  })
  select(id)
}

function removeQuestion(id: string) {
  if (!confirm('Supprimer cette question ?')) return
  update((m) => {
    renameRef('tracks', id)
    m.tracks = m.tracks.filter((t: Data) => t.id !== id)
  })
  const first = manifest.value.tracks?.[0]
  if (first) select(first.id)
  else step.value = 'settings'
}

// questionList is the list a question is ordered in: its sequence round's, else the pack's.
function questionList(m: Data, id: string): { list: Data[]; at: number } {
  const r = (m.rounds ?? []).find((r: Data) => r.selection === 'sequence' && r.tracks?.includes(id))
  return r ? { list: r.tracks, at: r.tracks.indexOf(id) } : { list: m.tracks, at: m.tracks.findIndex((t: Data) => t.id === id) }
}

// moveQuestion moves a question to another position of its list.
function moveQuestion(id: string, to: number) {
  update((m) => {
    const { list, at } = questionList(m, id)
    if (at < 0 || to < 0 || to >= list.length || to === at) return
    const [x] = list.splice(at, 1)
    list.splice(to, 0, x)
  })
}

// questionName names a question by its answers, else its file.
function questionName(t: Data): string {
  const answers = (t.guesses ?? []).map((g: Data) => g.answers?.[0] ?? g.answer).filter((a: unknown) => a !== undefined && a !== '')
  return answers.join(' · ') || t.media?.split('/').pop() || 'nouvelle question'
}

// addTheme creates a theme, drawn by a round when given, and opens it.
function addTheme(name: string, round?: number) {
  if (!name.trim()) return
  let id = ''
  update((m) => {
    id = themeByName(m, name)
    const r = round === undefined ? undefined : m.rounds?.[round]
    if (r && !r.themes?.includes(id)) r.themes = [...(r.themes ?? []), id]
  })
  step.value = `theme:${id}`
}

// themeByName is the id of the theme of that name, created when missing.
function themeByName(m: Data, name: string): string {
  name = name.trim()
  m.themes ??= []
  const known = m.themes.find((t: Data) => t.name === name)
  if (known) return known.id
  const base = name.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'theme'
  let id = base
  for (let i = 2; m.themes.some((t: Data) => t.id === id); i++) id = `${base}-${i}`
  m.themes.push({ id, name })
  return id
}

const themeQuestions = (id: string): string[] => (manifest.value.tracks ?? []).filter((t: Data) => t.themes?.includes(id)).map((t: Data) => t.id)
const themeName = (id: string): string => (manifest.value.themes ?? []).find((t: Data) => t.id === id)?.name || id

const VIDEO = /\.(mp4|m4v|webm)$/i

// mediaKind says what a question plays and for how long.
function mediaKind(t: Data): string {
  if (!t.media) return '—'
  if (IMAGE.test(t.media)) return 'image'
  return `${VIDEO.test(t.media) ? 'vidéo' : 'audio'} · ${t.duration ?? manifest.value.rules?.duration ?? DEFAULT_DURATION} s`
}

// revealKind sums up what a question reveals along its extract.
function revealKind(t: Data): string {
  const steps = (t.reveal ?? []).length
  const hints = (t.hints ?? []).length
  const parts = [steps && `${steps} étape${steps > 1 ? 's' : ''}`, hints && `${hints} indice${hints > 1 ? 's' : ''}`].filter(Boolean)
  return parts.join(' · ') || '—'
}

// QuestionTable lists questions with what each plays, what is to find and whether it is ready.
function QuestionTable({ ids }: { ids: string[] }) {
  if (ids.length === 0) return null
  return (
    <div class="table" role="region" aria-label="Questions">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Question</th>
            <th>Média</th>
            <th>À trouver</th>
            <th>Révélation</th>
            <th>État</th>
          </tr>
        </thead>
        <tbody>
          {ids.map((id, i) => {
            const t = trackById(id)
            if (!t) return null
            const issue = problems.value.map(problemPlace).find((p) => p.step === `q:${id}`)
            return (
              <tr key={id} class="pick" onClick={() => select(id)}>
                <td class="mu">{i + 1}</td>
                <td>
                  <button class="link" style={{ fontWeight: 700 }} onClick={() => select(id)}>
                    {questionName(t)}
                  </button>
                </td>
                <td>{mediaKind(t)}</td>
                <td>{(t.guesses ?? []).map((g: Data) => g.label).filter(Boolean).join(', ') || '—'}</td>
                <td>{revealKind(t)}</td>
                <td>{issue ? <span class="warn">▲ {issue.text}</span> : <span class="good">✓ prête</span>}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ThemePanel names a theme, lists and takes its questions, and tells which rounds draw from it.
function ThemePanel({ id }: { id: string }) {
  const m = manifest.value
  const i = (m.themes ?? []).findIndex((t: Data) => t.id === id)
  const th: Data = m.themes[i]
  const ids = themeQuestions(id)
  const rounds: [Data, number][] = (m.rounds ?? [])
    .map((r: Data, j: number): [Data, number] => [r, j])
    .filter(([r]: [Data, number]) => r.selection !== 'sequence' && r.themes?.includes(id))
  return (
    <>
      <div class="row pane-head">
        <span class="lab">
          Thème « {th.name || id} » · {ids.length} question{ids.length > 1 ? 's' : ''}
        </span>
        <button
          class="sm danger"
          onClick={() => {
            if (!confirm(`Supprimer le thème « ${th.name || id} » ? Ses questions restent dans le pack.`)) return
            update((m) => {
              m.themes.splice(i, 1)
              renameRef('themes', id)
            })
            step.value = 'settings'
          }}
        >
          🗑 Supprimer
        </button>
      </div>
      <Problems only={`theme:${id}`} />
      <div class="row" style={{ alignItems: 'flex-end', gap: '20px' }}>
        <div style={{ flex: '1 1 360px' }}>
          <Text o={th} path={['name']} label="Nom du thème" big />
        </div>
        {rounds.length > 0 && (
          <div class="col" style={{ gap: '6px' }}>
            <span class="lab">Joué dans</span>
            <div class="row">
              {rounds.map(([r, j]) => (
                <button key={j} class="sm" onClick={() => (step.value = `round:${j}`)}>
                  Manche {j + 1} · {r.name || `Manche ${j + 1}`} →
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {rounds.length === 0 && (
        <p class="warning">
          <span>
            Aucune manche ne tire ce thème : cochez-le dans une manche « Au hasard » ou « Thème au choix », sinon ses questions ne sont jouées que dans
            un pack sans manche.
          </span>
        </p>
      )}
      <QuestionTable ids={ids} />
      <div class="row">
        <button onClick={() => addQuestion(undefined, id)}>+ question</button>
        <div style={{ flex: 1 }}>
          <Dropzone
            label="Déposer plusieurs fichiers dans ce thème : une question par fichier"
            onFiles={(f) => upload(f, (m, ids) => ids.forEach((q) => (trackById(q).themes = [id])))}
          />
        </div>
      </div>
    </>
  )
}

// NewTheme adds a theme by its name, to a round when given.
function NewTheme({ round }: { round?: number }) {
  return (
    <form
      class="new-theme"
      onSubmit={(e) => {
        e.preventDefault()
        const input = (e.target as HTMLFormElement).elements.namedItem('name') as HTMLInputElement
        addTheme(input.value, round)
        input.value = ''
      }}
    >
      <input name="name" placeholder="Nouveau thème" aria-label="Nom du nouveau thème" /> <button class="sm">+ thème</button>
    </form>
  )
}

// playNext moves a round preview to the next track, or ends it after the last one.
function playNext(t: Data) {
  const i = playlist.value.indexOf(t.id)
  if (i < 0) return
  const next = playlist.value[i + 1]
  if (next) select(next, true)
  else playlist.value = []
}

// previewRound plays a round as the game would: its list in order, or a random draw from its themes.
function previewRound(r: Data, pool: string[]) {
  const ids = r.selection === 'sequence' ? [...(r.tracks ?? [])] : [...pool].sort(() => Math.random() - 0.5).slice(0, r.count || pool.length)
  if (ids.length === 0) return
  select(ids[0])
  playlist.value = ids
}

function RoundPreview({ r, pool }: { r: Data; pool: string[] }) {
  if (playlist.value.length === 0) {
    return (
      <button class="primary" style={{ alignSelf: 'flex-start' }} onClick={() => previewRound(r, pool)}>
        ▶ Aperçu de la manche
      </button>
    )
  }
  const i = playlist.value.indexOf(preview.value?.id) + 1
  return (
    <button style={{ alignSelf: 'flex-start' }} onClick={() => (playlist.value = [])}>
      ■ Arrêter l'aperçu ({i} / {playlist.value.length})
    </button>
  )
}

// newTrackId is random, so two editors adding a question at once never pick the same id.
function newTrackId(tracks: Data[]) {
  const ids = new Set(tracks.map((t) => t.id))
  let id = ''
  while (!id || ids.has(id)) id = `t${Math.random().toString(36).slice(2, 8)}`
  return id
}

// sendMedia uploads files to the pack and returns, for each, its name and the guesses its tags suggest.
async function sendMedia(files: File[]): Promise<Data[] | null> {
  files = files.filter((f) => MEDIA.test(f.name))
  if (files.length === 0) {
    status.value = 'Aucun média (audio, vidéo ou image).'
    return null
  }
  status.value = `Envoi de ${files.length} fichier(s)…`
  const form = new FormData()
  files.forEach((f) => form.append('files', f, f.name))
  const res = await request(packUrl('/media'), { method: 'POST', body: form })
  if (!res.ok) {
    status.value = `Échec de l'envoi : ${await res.text()}`
    return null
  }
  const uploads: Data[] = (await res.json()).uploads
  media.value = [...new Set([...media.value, ...uploads.map((u) => u.media)])]
  status.value = `${uploads.length} fichier(s) ajouté(s).`
  return uploads
}

// usedBy finds the question, other than except, already playing a file: the server reports an
// identical file under its existing name, so a song dropped twice is caught.
const usedBy = (name: string, except?: Data): Data | undefined => (manifest.value.tracks ?? []).find((t: Data) => t !== except && t.media === name)

// mayReuse asks before a question takes a song another question already plays (two extracts of
// one song are allowed, a slip is not).
function mayReuse(t: Data, name: string): boolean {
  const other = usedBy(name, t)
  return !other || confirm(`Ce morceau est déjà la question « ${questionName(other)} ». L'utiliser aussi ici ?`)
}

// upload adds one question per audio or video file; place puts the new ids where they belong.
async function upload(files: File[], place: (m: Data, ids: string[]) => void) {
  const uploads = await sendMedia(files)
  if (!uploads) return
  // A song some question already plays is not added again.
  const known = uploads.filter((u) => usedBy(u.media))
  let first = ''
  update((m) => {
    m.tracks ??= []
    const ids: string[] = []
    for (const u of uploads) {
      if (IMAGE.test(u.media) || known.includes(u)) continue
      const id = newTrackId(m.tracks)
      m.tracks.push({ id, media: u.media, guesses: u.guesses })
      ids.push(id)
    }
    place(m, ids)
    first = ids[0] ?? ''
  })
  if (first) select(first)
  if (known.length > 0) {
    status.value = `Déjà dans le pack, non ajouté(s) : ${known.map((u) => `« ${questionName(usedBy(u.media))} »`).join(', ')}.`
  }
}

// uploadInto puts a dropped file in a question, as its media or its outro file. A question without
// answers yet takes the ones the tags suggest.
async function uploadInto(t: Data, field: 'media' | 'outroMedia', files: File[]) {
  const uploads = await sendMedia(files.slice(0, 1))
  const u = uploads?.[0]
  if (!u || (field === 'media' && !mayReuse(t, u.media))) return
  update(() => {
    t[field] = u.media
    const blank = (t.guesses ?? []).every((g: Data) => !(g.answers ?? []).length)
    if (field === 'media' && blank && u.guesses.length > 0) t.guesses = u.guesses
  })
}

// dropHandlers make an element take files dropped from the computer.
function dropHandlers(onFiles: (files: File[]) => void) {
  return {
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      dragging.value = true
    },
    onDragLeave: () => (dragging.value = false),
    onDrop: (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      dragging.value = false
      // Entries must be read during the drop event; the item list is emptied once it returns.
      const entries = [...(e.dataTransfer?.items ?? [])].map((i) => i.webkitGetAsEntry()).filter((x): x is FileSystemEntry => !!x)
      droppedFiles(entries).then(onFiles)
    },
  }
}

// FilePick is a button opening the file chooser.
function FilePick({ onFiles, label }: { onFiles: (files: File[]) => void; label: string }) {
  return (
    <label class="btn">
      {label}
      <input type="file" multiple hidden onChange={(e) => onFiles([...((e.target as HTMLInputElement).files ?? [])])} />
    </label>
  )
}

function Dropzone({ onFiles, label }: { onFiles: (files: File[]) => void; label: string }) {
  return (
    <label class={dragging.value ? 'dropzone over' : 'dropzone'} {...dropHandlers(onFiles)}>
      ⇪ {label}
      <input type="file" multiple hidden onChange={(e) => onFiles([...((e.target as HTMLInputElement).files ?? [])])} />
    </label>
  )
}

// BigDrop is a whole area taking dropped files, its button opening the file chooser.
function BigDrop({ onFiles, children, label }: { onFiles: (files: File[]) => void; children: ComponentChildren; label: string }) {
  return (
    <section class={dragging.value ? 'drop-hero over' : 'drop-hero'} aria-label={label} {...dropHandlers(onFiles)}>
      <span class="arrow" aria-hidden="true">
        ⇪
      </span>
      {children}
    </section>
  )
}

const trackById = (id: string): Data => (manifest.value.tracks ?? []).find((t: Data) => t.id === id)

// EmptyRound is a round without questions yet: drop the files in, one question each.
function EmptyRound({ i }: { i: number }) {
  const r: Data = manifest.value.rounds[i]
  const into = (f: File[]) => upload(f, (m, ids) => (m.rounds[i].tracks = [...(m.rounds[i].tracks ?? []), ...ids]))
  return (
    <>
      <BigDrop onFiles={into} label="Ajouter des questions depuis des fichiers">
        <h1 class="d">Déposez vos fichiers ici</h1>
        <p>
          Audio, vidéo ou images : <strong>une question par fichier</strong> dans « {r.name || `Manche ${i + 1}`} », titre et artiste lus dans les tags.
        </p>
        <div class="row">
          <FilePick onFiles={into} label="Choisir des fichiers…" />
          <button class="ghost" onClick={() => addQuestion(i)}>
            + question vide
          </button>
        </div>
      </BigDrop>
      <section class="col">
        <h2 class="lab">Un premier pack en 5 minutes</h2>
        <ol class="cards">
          <li class="sec secb">
            <span class="num">1</span>
            <strong>Déposez 10 chansons</strong>
            <span class="note">Un extrait est pris dans chacune, à ajuster ensuite.</span>
          </li>
          <li class="sec secb">
            <span class="num">2</span>
            <strong>Vérifiez les réponses</strong>
            <span class="note">
              Les marques <span class="warn">▲</span> à gauche indiquent ce qui manque.
            </span>
          </li>
          <li class="sec secb">
            <span class="num">3</span>
            <strong>▶ Tester</strong>
            <span class="note">Une vraie partie se lance : jouez avec votre téléphone.</span>
          </li>
        </ol>
      </section>
    </>
  )
}

// RoundThemes checks the themes a round draws from; a theme no round draws is marked.
function RoundThemes({ i }: { i: number }) {
  const m = manifest.value
  const r: Data = m.rounds[i]
  const drawn = new Set((m.rounds ?? []).flatMap((x: Data) => (x.selection !== 'sequence' && x.themes) || []))
  return (
    <fieldset class="col" style={{ gap: '8px' }}>
      <legend>Thèmes de la manche</legend>
      {(m.themes ?? []).map((th: Data) => {
        const on = r.themes?.includes(th.id)
        const n = themeQuestions(th.id).length
        return (
          <label key={th.id} class={on ? 'dis' : 'dis off'}>
            <input
              type="checkbox"
              checked={on}
              onChange={(e) => put(r, ['themes'], (e.target as HTMLInputElement).checked ? [...(r.themes ?? []), th.id] : r.themes.filter((x: string) => x !== th.id))}
            />
            <strong style={{ flex: 1 }}>{th.name || th.id}</strong>
            <span class="mu">
              {n} question{n > 1 ? 's' : ''}
              {!drawn.has(th.id) && ' · hors manche'}
            </span>
            <button class="link note" onClick={() => (step.value = `theme:${th.id}`)}>
              ouvrir
            </button>
          </label>
        )
      })}
      <NewTheme round={i} />
    </fieldset>
  )
}

// RoundPanel sets a round up; its questions are listed and added on the left.
function RoundPanel({ i }: { i: number }) {
  const m = manifest.value
  const r: Data = m.rounds[i]
  const moveRound = (d: number) => {
    update((m) => {
      m.rounds.splice(i, 1)
      m.rounds.splice(i + d, 0, r)
    })
    step.value = `round:${i + d}`
  }
  const others = (m.tracks ?? []).filter((t: Data) => !r.tracks?.includes(t.id))
  const pool = roundPool(r)
  const sequence = r.selection === 'sequence'
  const n = sequence ? (r.tracks ?? []).length : pool.length
  return (
    <>
      <div class="row pane-head">
        <span class="lab">
          Manche {i + 1} / {m.rounds.length} · {n} question{n > 1 ? 's' : ''}
        </span>
        <div class="row">
          <button class="sm" disabled={i === 0} onClick={() => moveRound(-1)}>
            ↑ Monter
          </button>
          <button class="sm" disabled={i === m.rounds.length - 1} onClick={() => moveRound(1)}>
            ↓ Descendre
          </button>
          <button
            class="sm danger"
            onClick={() => {
              if (!confirm(`Supprimer la manche ${i + 1} ? Ses questions restent dans le pack.`)) return
              update((m) => m.rounds.splice(i, 1))
              step.value = 'settings'
            }}
          >
            🗑 Supprimer
          </button>
        </div>
      </div>
      <Problems only={`round:${i}`} />
      <div class="split">
        <div class="col">
          <Text o={r} path={['name']} label="Nom de la manche" big />
          {sequence && n === 0 && <EmptyRound i={i} />}
          <fieldset class="col" style={{ gap: '10px' }}>
            <legend>Type de manche</legend>
            <TypeCards
              current={typeOf(r)}
              onPick={(t) => (typeOf(r) || !r.rules || confirm('Remplacer les réglages avancés de cette manche ?')) && update(() => applyType(r, t))}
            />
            {!typeOf(r) && <p class="note">Manche personnalisée : ses réglages avancés diffèrent de tous les types.</p>}
          </fieldset>
          {sequence ? (
            others.length > 0 && (
              <label class="fld">
                <span class="lab">Reprendre une question du pack</span>
                <select value="" onChange={(e) => update(() => (r.tracks = [...(r.tracks ?? []), value(e)]))}>
                  <option value="">—</option>
                  {others.map((t: Data) => (
                    <option key={t.id} value={t.id}>
                      {questionName(t)}
                    </option>
                  ))}
                </select>
              </label>
            )
          ) : (
            <>
              <div class="fields">
                <Num o={r} path={['count']} label={r.selection === 'theme-pick' ? 'Nombre de choix de thème' : 'Nombre de questions tirées'} int />
                {r.selection === 'theme-pick' && <Pick o={r} path={['picker']} label="Ordre des choix" options={pickerOptions} base={{ picker: 'rotation' }} />}
              </div>
              <RoundThemes i={i} />
            </>
          )}
          <div class="fields">
            <Num o={r} path={['eliminate']} label="Éliminés en fin de manche" int />
            <label class="fld">
              <span class="lab">Tirer des équipes avant la manche</span>
              <select
                value={r.draw?.teams ?? ''}
                onChange={(e) =>
                  update(() => {
                    if (value(e)) r.draw = { ...r.draw, teams: Number(value(e)) }
                    else delete r.draw
                  })
                }
              >
                <option value="">non</option>
                {[2, 3, 4, 5, 6, 7, 8].map((n) => (
                  <option key={n} value={n}>
                    {n} équipes
                  </option>
                ))}
              </select>
            </label>
          </div>
          {r.draw && (
            <label class="dis">
              <input
                type="checkbox"
                checked={!!r.draw.fair}
                onChange={(e) =>
                  update(() => {
                    if ((e.target as HTMLInputElement).checked) r.draw.fair = true
                    else delete r.draw.fair
                  })
                }
              />
              Équilibrer les équipes sur les scores : les meilleurs sont capitaines, les autres sont répartis pour égaliser
            </label>
          )}
          <Advanced o={r} note="vide : règles par défaut du pack, en gris">
            <div class="fields">
              <label class="fld">
                <span class="lab">Questions</span>
                <select value={r.selection} onChange={(e) => update(() => (r.selection = value(e)))}>
                  <option value="sequence">liste fixe, dans l'ordre</option>
                  <option value="random">tirées au hasard dans des thèmes</option>
                  <option value="theme-pick">thème choisi par les joueurs</option>
                </select>
              </label>
              {r.selection === 'theme-pick' && (
                <Pick
                  o={r}
                  path={['pickScope']}
                  label="Chaque choix joue"
                  options={[
                    ['track', 'une question du thème'],
                    ['theme', "tout le thème, dans l'ordre"],
                  ]}
                />
              )}
            </div>
          </Advanced>
        </div>
        <aside>
          <Summary r={r}>
            <RoundPreview r={r} pool={pool} />
            <p class="note">Joue la manche sur cet écran, sans lancer de partie.</p>
          </Summary>
        </aside>
      </div>
    </>
  )
}

const pickerOptions: [string, string][] = [
  ['rotation', 'chacun son tour, par ordre alphabétique'],
  ['last', "le dernier au score d'abord"],
  ['first', "le premier au score d'abord"],
  ['random', 'au hasard'],
]

// roundPool lists the questions a random or theme-pick round draws from: those of its themes.
function roundPool(r: Data): string[] {
  return (manifest.value.tracks ?? []).filter((t: Data) => t.themes?.some((th: string) => r.themes?.includes(th))).map((t: Data) => t.id)
}

// Action is one thing to do with the pack, and what it does.
function Action({ children, text }: { children: ComponentChildren; text: string }) {
  return (
    <div class="sec secb" style={{ gap: '6px' }}>
      {children}
      <span class="note">{text}</span>
    </div>
  )
}

function ExportPanel() {
  const m = manifest.value
  const rounds: Data[] = m.rounds ?? []
  const used = new Set(rounds.flatMap((r) => (r.selection === 'sequence' ? (r.tracks ?? []) : [])))
  const unused = rounds.some((r) => r.selection !== 'sequence') ? [] : (m.tracks ?? []).filter((t: Data) => !used.has(t.id))
  const n = problems.value.length
  const blocked = n > 0 ? `Bloqué : ${n} problème${n > 1 ? 's' : ''}. ` : ''
  return (
    <div class="split">
      <section class="col" style={{ gap: '16px' }}>
        <h1 class="d">Exporter et tester</h1>
        <p class="mu">
          {rounds.length || 'Aucune'} manche{rounds.length > 1 ? 's' : ''} · {(m.tracks ?? []).length} question(s) · {media.value.length} fichier(s)
        </p>
        {rounds.length > 0 && unused.length > 0 && (
          <p class="warning">
            <span>Questions dans aucune manche, donc jamais jouées : {unused.map(questionName).join(', ')}.</span>
          </p>
        )}
        {n > 0 ? (
          <Problems />
        ) : (
          <p class="good" style={{ fontWeight: 800 }}>
            ✓ Le pack est jouable.
          </p>
        )}
        {n > 0 && (
          <p class="note">
            Cette liste se met à jour à chaque modification. Les marques <span class="warn">▲</span> de l'arbre montrent les mêmes problèmes.
          </p>
        )}
      </section>
      <aside class="col" style={{ gap: '12px' }}>
        <h2 class="lab">Actions</h2>
        <Action text={`${blocked}Crée une archive à envoyer ou à ouvrir sur un autre ordinateur. ffmpeg, s'il est installé, découpe chaque média aux extraits joués.`}>
          <button class={n ? '' : 'primary'} disabled={n > 0} onClick={exportPack}>
            ⇩ Exporter le .linospack
          </button>
        </Action>
        <Action text={`${blocked}Ouvre le pilotage avec ce pack : il faut au moins un joueur connecté pour lancer la partie.`}>
          <button disabled={n > 0} onClick={play}>
            ▶ Tester
          </button>
        </Action>
        {exported.value && (
          <Action text="L'archive exportée, dans le dossier packs/.">
            <div class="row">
              <button onClick={() => reveal(true)}>Afficher le .linospack</button>
              <a href={`/api/edit/archives/${encodeURIComponent(current.value)}.linospack`} download>
                Télécharger
              </a>
            </div>
          </Action>
        )}
        <Action text={`packs/${current.value}/ · ${media.value.length} fichier(s)`}>
          <button onClick={() => reveal()}>Ouvrir le dossier du pack</button>
        </Action>
      </aside>
    </div>
  )
}

// play saves, then opens the control page with this pack loaded.
async function play() {
  await save()
  window.open(`/control?pack=${encodeURIComponent(current.value)}`, 'linos-control')
}

// SettingsPanel sets the pack and the game up: title, who plays, how it ends, the default rules.
function SettingsPanel() {
  const m = manifest.value
  const images = media.value.filter((x) => IMAGE.test(x))
  const end = m.game?.end?.type ?? 'rounds'
  const setEnd = (type: string) => put(m, ['game', 'end'], type === 'rounds' ? undefined : { ...m.game?.end, type })
  const tiebreak = !!m.game?.tiebreak?.type
  return (
    <>
      <div class="row pane-head">
        <h1 class="d">Partie</h1>
      </div>
      <Problems only="settings" />
      <div class="fields">
        <Text o={m} path={['title']} label="Titre du pack" />
        <Text o={m} path={['author']} label="Auteur" />
        <Text o={m} path={['language']} label="Langue" />
        {images.length > 0 && <Pick o={m} path={['cover']} label="Couverture" options={images.map((x) => [x, x])} />}
      </div>
      <Players />
      <fieldset class="col" style={{ gap: '10px' }}>
        <legend>Fin de partie</legend>
        <label class="dis">
          <input type="radio" name="end" checked={end === 'rounds'} onChange={() => setEnd('rounds')} />
          <span style={{ flex: 1 }}>Après la dernière manche</span>
        </label>
        <label class="dis">
          <input type="radio" name="end" checked={end === 'score'} onChange={() => setEnd('score')} />
          <span style={{ flex: 1 }}>Dès qu'un score cible est atteint</span>
          {end === 'score' && (
            <>
              <input
                type="number"
                style={{ width: '90px', height: '30px' }}
                aria-label="Score cible"
                value={m.game?.end?.target ?? ''}
                onChange={(e) => put(m, ['game', 'end', 'target'], optionalNumber(value(e)))}
              />
              <span class="mu">pts</span>
            </>
          )}
        </label>
        <label class="dis">
          <input type="radio" name="end" checked={end === 'elimination'} onChange={() => setEnd('elimination')} />
          <span style={{ flex: 1 }}>Quand il ne reste qu'un joueur</span>
        </label>
        <label class="dis">
          <input
            type="checkbox"
            checked={tiebreak}
            onChange={(e) =>
              update((m) => {
                m.game ??= {}
                if ((e.target as HTMLInputElement).checked) m.game.tiebreak = { type: 'sudden-death' }
                else delete m.game.tiebreak
              })
            }
          />
          <span style={{ flex: 1 }}>Mort subite en cas d'égalité à la fin</span>
        </label>
        {tiebreak && <Ids o={m} path={['game', 'tiebreak', 'themes']} label="Thèmes de la mort subite" options={themeOptions()} />}
      </fieldset>
      <Summary>
        <p class="note">Chaque manche peut remplacer ces règles dans ses réglages avancés.</p>
      </Summary>
      <Advanced o={m} note="chaque manche peut les remplacer" />
    </>
  )
}

// Validator messages (see internal/pack/validate.go), in the page's language.
const messages: [RegExp, string][] = [
  [/title is required/, 'titre manquant'],
  [/at least one track is required/, 'aucune question'],
  [/media "" is not a valid relative path/, 'aucun fichier choisi'],
  [/is not a supported media file/, 'fichier non pris en charge'],
  [/an outroMedia needs an outro duration/, 'révélation : durée manquante'],
  [/\.id is required/, 'identifiant manquant'],
  [/\.id "(.*)" is duplicated/, 'identifiant « $1 » en double'],
  [/image "(.*)" not found/, 'photo « $1 » introuvable'],
  [/cover "(.*)" not found/, 'couverture « $1 » introuvable'],
  [/"(.*)" not found/, 'média « $1 » introuvable'],
  [/at least one guess is required/, 'rien à deviner'],
  [/label is required/, 'élément à deviner sans nom'],
  [/label "(.*)" is duplicated/, 'élément « $1 » en double'],
  [/a text guess needs answers/, 'aucune réponse acceptée'],
  [/answer must be one of choices/, 'bonne réponse du QCM absente des choix'],
  [/answer must be a number/, 'réponse numérique manquante'],
  [/a sequence round needs tracks/, 'aucune question dans la manche'],
  [/round needs themes/, 'aucun thème choisi'],
  [/count must be positive/, 'nombre de questions tirées ou de choix de thème manquant'],
  [/unknown id "(.*)"/, 'référence inconnue « $1 »'],
  [/cannot be negative/, 'valeur négative'],
  [/grayscale must be between 0 and 1/, 'gris hors de 0 à 1'],
  [/fuzziness must be between 0 and 1/, 'tolérance aux fautes hors de 0 à 1'],
  [/attempts must be at least 1/, 'essais : au moins 1'],
  [/control\.default/, 'contrôle par défaut absent des contrôles possibles'],
  [/minTeams exceeds maxTeams/, 'équipes : min supérieur à max'],
  [/end\.target must be positive/, 'score cible manquant'],
  [/min exceeds max/, 'points : min supérieur à max'],
  [/othersMultiplier must be at least 1/, 'multiplicateur : au moins 1'],
  [/partial|pickScope/, 'valeur inconnue'],
]

// problemPlace finds where a validator problem is fixed ("q:<id>", "round:<i>" or "settings") and what it concerns.
function problemPlace(p: string): { step: string; where: string; text: string } {
  const m = manifest.value
  const found = messages.find(([re]) => re.test(p))
  const text = found ? found[1].replace('$1', p.match(found[0])?.[1] ?? '') : p
  const round = /^rounds\[(\d+)\]/.exec(p)
  if (round) return { step: `round:${round[1]}`, where: m.rounds?.[Number(round[1])]?.name || `Manche ${Number(round[1]) + 1}`, text }
  const track = /^tracks\[(\d+)\]/.exec(p)
  if (track) {
    const t = m.tracks?.[Number(track[1])]
    return { step: t ? `q:${t.id}` : 'settings', where: t ? questionName(t) : `Question ${Number(track[1]) + 1}`, text }
  }
  const theme = /^themes\[(\d+)\]/.exec(p)
  const th = theme && m.themes?.[Number(theme[1])]
  if (th) return { step: `theme:${th.id}`, where: th.name || th.id, text }
  return { step: 'settings', where: /^(game|rules)/.test(p) ? 'Partie' : 'Pack', text }
}

// fixHints tell how to fix the most common problems.
const fixHints: [RegExp, string][] = [
  [/introuvable/, 'Le fichier a été déplacé ou supprimé du dossier du pack.'],
  [/rien à deviner/, 'Ajoutez au moins un élément (Titre, Artiste…) avec une réponse.'],
  [/aucun thème choisi/, 'Cette manche tire ses questions dans les thèmes cochés.'],
  [/aucune question dans la manche/, 'Déposez des fichiers dans la manche, ou ajoutez une question.'],
  [/aucun fichier choisi/, 'Déposez le fichier que les joueurs entendent.'],
]

// Problems lists what keeps the pack from being played; only those of one place when given.
function Problems({ only }: { only?: string }) {
  const list = problems.value.map(problemPlace).filter((x) => !only || x.step === only)
  if (list.length === 0) return null
  if (only) {
    return (
      <div class="warning">
        <span>
          <strong>À corriger :</strong> {list.map((x) => x.text).join(' · ')}
        </span>
      </div>
    )
  }
  return (
    <>
      <div class="warning">
        <span>
          <strong>
            {list.length} problème{list.length > 1 ? 's' : ''} à corriger
          </strong>{' '}
          avant d'exporter ou de tester.
        </span>
      </div>
      <ol class="rows">
        {list.map((x, i) => (
          <li key={i} style={{ alignItems: 'flex-start' }}>
            <span class="num warn">{i + 1}</span>
            <span class="grow">
              <span class="note">{x.where}</span>
              <strong>{x.text}</strong>
              {fixHints.find(([re]) => re.test(x.text)) && <span class="note">{fixHints.find(([re]) => re.test(x.text))![1]}</span>}
            </span>
            <button class="sm" onClick={() => go(x.step)}>
              Aller à →
            </button>
          </li>
        ))}
      </ol>
    </>
  )
}

// moveTo moves a dragged question between the places listing questions: "round:<i>" (a sequence round),
// "theme:<id>" or "loose" (in no round or theme). It lands before a question of the place, else at its end;
// themes and loose questions follow the pack order.
function moveTo(id: string, from: string, to: string, before?: string) {
  update((m) => {
    const t = trackById(id)
    if (!t) return
    if (from !== to) {
      if (from.startsWith('round:')) {
        const r = m.rounds[Number(from.slice(6))]
        r.tracks = (r.tracks ?? []).filter((x: string) => x !== id)
      }
      if (from.startsWith('theme:')) t.themes = (t.themes ?? []).filter((x: string) => x !== from.slice(6))
      if (to.startsWith('theme:')) t.themes = [...(t.themes ?? []), to.slice(6)]
      if (to === 'loose') t.themes = []
    }
    if (to.startsWith('round:')) {
      const r = m.rounds[Number(to.slice(6))]
      const list: string[] = (r.tracks ?? []).filter((x: string) => x !== id)
      const at = before ? list.indexOf(before) : -1
      list.splice(at < 0 ? list.length : at, 0, id)
      r.tracks = list
    } else if (before) {
      m.tracks.splice(m.tracks.indexOf(t), 1)
      m.tracks.splice(m.tracks.findIndex((x: Data) => x.id === before), 0, t)
    }
  })
}

const DRAG = 'text/x-linos-question'

// dropOn makes an element take dragged questions into a place, before a question when given.
const dropOn = (place: string, before?: string) => ({
  onDragOver: (e: DragEvent) => e.dataTransfer?.types.includes(DRAG) && e.preventDefault(),
  onDrop: (e: DragEvent) => {
    const [from, id] = (e.dataTransfer?.getData(DRAG) ?? '').split('\n')
    if (!id) return
    e.preventDefault()
    e.stopPropagation()
    if (id !== before) moveTo(id, from, place, before)
  },
})

// filter narrows the tree to the questions whose name contains it; closed lists the folded branches.
const filter = signal('')
const closed = signal<string[]>([])
const fold = (k: string) => (closed.value = closed.value.includes(k) ? closed.value.filter((x) => x !== k) : [...closed.value, k])
const isOpen = (k: string) => !!filter.value || !closed.value.includes(k)
const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')

// problemCount counts the problems to fix in some places of the pack.
const problemCount = (places: string[]) => problems.value.map(problemPlace).filter((p) => places.includes(p.step)).length

function Warn({ n }: { n: number }) {
  return n > 0 ? (
    <span class="wm" title={`${n} à corriger`}>
      ▲{n}
    </span>
  ) : null
}

// Branch is a round or theme line of the tree: a caret folds it, a click opens it on the right.
function Branch({ k, cls, label, n, warn }: { k: string; cls: string; label: string; n: string | number; warn: number }) {
  const open = isOpen(k)
  const on = step.value === k
  return (
    <div class="tree-row">
      <button class="caret" aria-label={open ? 'Replier' : 'Déplier'} aria-expanded={open} onClick={() => fold(k)}>
        {open ? '▾' : '▸'}
      </button>
      <button class={`ti ${cls}${on ? ' sel' : ''}`} aria-current={on ? 'page' : undefined} onClick={() => (step.value = k)}>
        <span class="label">{label}</span>
        <Warn n={warn} />
        <span class="n">{n}</span>
      </button>
    </div>
  )
}

// QuestionList lists the questions of a place in play order; a question is dragged to reorder it, or
// to another round or theme.
function QuestionList({ ids, place }: { ids: string[]; place: string }) {
  const f = plain(filter.value)
  return (
    <ol class="questions">
      {ids.map((id) => {
        const t = trackById(id)
        if (!t) return null
        const name = questionName(t)
        if (f && !plain(name).includes(f)) return null
        const on = step.value === `q:${id}`
        return (
          <li key={id} draggable onDragStart={(e) => e.dataTransfer?.setData(DRAG, `${place}\n${id}`)} {...dropOn(place, id)}>
            <button class={on ? 'ti sel' : 'ti'} aria-current={on ? 'page' : undefined} onClick={() => select(id)}>
              <span class="grip" aria-hidden="true" />
              <span class="label">{name}</span>
              <Warn n={problemCount([`q:${id}`])} />
            </button>
          </li>
        )
      })}
    </ol>
  )
}

// placeDropped puts the questions dropped in bulk where the user is: the open theme, the theme or round
// of the open question, the open round, else the last round.
function placeDropped(m: Data, ids: string[]) {
  const rounds: Data[] = m.rounds ?? []
  const s = step.value
  const q = s.startsWith('q:') ? trackById(s.slice(2)) : null
  const theme = s.startsWith('theme:') ? s.slice(6) : q?.themes?.[0]
  if (theme) {
    ids.forEach((id) => (trackById(id).themes = [theme]))
    return
  }
  let i = s.startsWith('round:') ? Number(s.slice(6)) : rounds.findIndex((r) => r.tracks?.includes(q?.id))
  if (i < 0) i = rounds.length - 1
  const r = rounds[i]
  if (r?.selection === 'sequence') r.tracks = [...(r.tracks ?? []), ...ids]
  else if (r?.themes?.length) ids.forEach((id) => (trackById(id).themes = [r.themes[0]]))
}

// themePlaces are the places of a theme and its questions, to count their problems.
const themePlaces = (id: string) => [`theme:${id}`, ...themeQuestions(id).map((q) => `q:${q}`)]

// ThemeBlock lists a theme and its questions in the tree.
function ThemeBlock({ id }: { id: string }) {
  const k = `theme:${id}`
  const ids = themeQuestions(id)
  return (
    <div class="theme" {...dropOn(k)}>
      <Branch k={k} cls="theme" label={themeName(id)} n={ids.length} warn={problemCount(themePlaces(id))} />
      {isOpen(k) && (
        <>
          <QuestionList ids={ids} place={k} />
          <button class="ti add" onClick={() => addQuestion(undefined, id)}>
            + question
          </button>
        </>
      )}
    </div>
  )
}

// Outline is the left column: the rounds in play order, each theme round with its themes, then the
// themes no round draws and the questions no round plays.
function Outline() {
  const m = manifest.value
  const rounds: Data[] = m.rounds ?? []
  const tracks: Data[] = m.tracks ?? []
  const themes: Data[] = m.themes ?? []
  const placed = new Set<string>()
  tracks.forEach((t) => t.themes?.length && placed.add(t.id))
  rounds.forEach((r) => r.selection === 'sequence' && (r.tracks ?? []).forEach((id: string) => placed.add(id)))
  const themeRound = rounds.some((r) => r.selection !== 'sequence')
  const drawn = new Set(rounds.flatMap((r) => (r.selection !== 'sequence' && r.themes) || []))
  const unused = themes.filter((th) => !drawn.has(th.id))
  const loose = tracks.filter((t) => !placed.has(t.id))
  return (
    <nav class="outline" aria-label="Contenu du pack">
      <input
        type="search"
        placeholder={`Filtrer ${tracks.length} question${tracks.length > 1 ? 's' : ''}…`}
        aria-label="Filtrer les questions"
        value={filter.value}
        onInput={(e) => (filter.value = value(e))}
      />
      {rounds.length === 0 && (
        <section class="round" {...dropOn('loose')}>
          <div class="row head">
            <span class="lab">Questions</span>
          </div>
          <QuestionList ids={tracks.filter((t) => !t.themes?.length).map((t) => t.id)} place="loose" />
          <button class="ti add" onClick={() => addQuestion()}>
            + question
          </button>
        </section>
      )}
      {rounds.length > 0 && (
        <div class="row head">
          <span class="lab">Manches</span>
          <span class="note">glissez les questions</span>
        </div>
      )}
      {rounds.map((r, i) => {
        const k = `round:${i}`
        const sequence = r.selection === 'sequence'
        const pool = sequence ? [] : roundPool(r)
        const n = sequence ? (r.tracks ?? []).length : r.selection === 'random' && r.count ? `${r.count} tirées` : pool.length
        const places = sequence ? (r.tracks ?? []).map((id: string) => `q:${id}`) : (r.themes ?? []).flatMap(themePlaces)
        return (
          <section key={i} class="round" {...(sequence ? dropOn(k) : {})}>
            <Branch k={k} cls="round" label={`${i + 1} · ${r.name || `Manche ${i + 1}`}`} n={n} warn={problemCount([k, ...places])} />
            {isOpen(k) &&
              (sequence ? (
                <>
                  <QuestionList ids={r.tracks ?? []} place={k} />
                  <button class="ti add" onClick={() => addQuestion(i)}>
                    + question
                  </button>
                </>
              ) : (
                <>
                  {(r.themes ?? []).map((id: string) => (
                    <ThemeBlock key={id} id={id} />
                  ))}
                  <NewTheme round={i} />
                </>
              ))}
          </section>
        )
      })}
      <button class={step.value === 'new-round' ? 'sm selected' : 'sm'} style={{ alignSelf: 'flex-start', margin: '4px' }} onClick={() => (step.value = 'new-round')}>
        + manche
      </button>
      {(!themeRound || unused.length > 0) && (
        <section class="themes">
          <hr class="hr" />
          <div class="row head">
            <span class="lab">{themeRound ? 'Thèmes hors manche' : 'Thèmes'}</span>
          </div>
          {themeRound && <p class="note">Aucune manche ne les tire : cochez-les dans une manche à thèmes.</p>}
          {unused.map((th) => (
            <ThemeBlock key={th.id} id={th.id} />
          ))}
          {!themeRound && <NewTheme />}
        </section>
      )}
      {rounds.length > 0 && loose.length > 0 && (
        <section class="loose" {...dropOn('loose')}>
          <hr class="hr" />
          <div class="ti round">
            <span class="label">Hors manche</span>
            <span class="n">{loose.length}</span>
          </div>
          <p class="note" style={{ padding: '0 10px' }}>
            Questions qu'aucune manche ne joue. Glissez-les dans une manche, ou supprimez-les.
          </p>
          <QuestionList ids={loose.map((t) => t.id)} place="loose" />
        </section>
      )}
      <Dropzone label="Déposer plusieurs fichiers : une question par fichier" onFiles={(f) => upload(f, placeDropped)} />
    </nav>
  )
}

// MediaChoice picks the file of a question, or of its reveal: from the pack's, or dropped.
function MediaChoice({ file, onPick, onFiles }: { file?: string; onPick: (name: string) => void; onFiles: (files: File[]) => void }) {
  const files = media.value.filter((x) => x !== file)
  return (
    <div class="media-choice">
      {file && (
        <span class="row" style={{ flex: 1, flexWrap: 'nowrap', minWidth: 0 }}>
          <span aria-hidden="true">{IMAGE.test(file) ? '▣' : VIDEO.test(file) ? '▶' : '♪'}</span>
          <span class="col" style={{ gap: 0 }}>
            <strong>{file}</strong>
            <span class="note">{IMAGE.test(file) ? 'Image' : VIDEO.test(file) ? 'Vidéo' : 'Audio'} · déposez un autre fichier ci-dessous pour remplacer</span>
          </span>
        </span>
      )}
      {files.length > 0 && (
        <select value="" aria-label="Fichier du pack" onChange={(e) => value(e) && onPick(value(e))}>
          <option value="">{file ? 'changer pour un fichier du pack…' : 'choisir un fichier du pack…'}</option>
          {files.map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </select>
      )}
      <Dropzone label={file ? 'ou déposer un autre fichier' : 'Déposer le fichier ici, ou cliquer pour le choisir'} onFiles={onFiles} />
    </div>
  )
}

// Crumbs say where a question is played: its round, or its theme and the round drawing it.
function Crumbs({ t, at, total }: { t: Data; at: number; total: number }) {
  const rounds: Data[] = manifest.value.rounds ?? []
  const links: [string, string][] = []
  const r = rounds.findIndex((r) => r.selection === 'sequence' && r.tracks?.includes(t.id))
  const th = t.themes?.[0]
  const tr = th ? rounds.findIndex((r) => r.selection !== 'sequence' && r.themes?.includes(th)) : -1
  const round = r >= 0 ? r : tr
  if (round >= 0) links.push([`round:${round}`, `${round + 1} · ${rounds[round].name || `Manche ${round + 1}`}`])
  if (th) links.push([`theme:${th}`, themeName(th)])
  return (
    <nav class="row crumbs" aria-label="Emplacement">
      {links.flatMap(([k, name]) => [
        <button key={k} class="link" onClick={() => (step.value = k)}>
          {name}
        </button>,
        <span key={`${k}>`}>›</span>,
      ])}
      <span>
        Question {at + 1} / {total}
      </span>
    </nav>
  )
}

// Sec is a numbered part of the question panel.
function Sec({ n, title, note, children }: { n: number; title: string; note?: string; children: ComponentChildren }) {
  return (
    <section class="sec">
      <div class="sech">
        <span class="num">{n}</span>
        <h2>{title}</h2>
        {note && <span class="note">{note}</span>}
      </div>
      <div class="secb">{children}</div>
    </section>
  )
}

// QuestionPanel edits one question in the order it is thought: what is heard, what is revealed,
// what must be found; the rest is folded away.
function QuestionPanel({ t }: { t: Data }) {
  const m = manifest.value
  const defaultDuration = m.rules?.duration ?? DEFAULT_DURATION
  const start = t.start ?? 0
  const rate = t.playbackRate ?? 1
  const duration = t.duration ?? defaultDuration
  const playable = t.media && !IMAGE.test(t.media)
  // End of the extract: another file once one is chosen or being chosen, else the rest of the media, else nothing.
  const reveal = t.outroMedia !== undefined ? 'file' : (t.outro ?? 0) > 0 ? 'rest' : 'none'
  const { list, at } = questionList(m, t.id)
  const guesses = (t.guesses ?? []).length
  return (
    <div class="question col" style={{ gap: '20px' }}>
      <div class="row pane-head">
        <Crumbs t={t} at={at} total={list.length} />
        <div class="row">
          <button class="sm" disabled={at <= 0} onClick={() => moveQuestion(t.id, at - 1)}>
            ↑ Monter
          </button>
          <button class="sm" disabled={at >= list.length - 1} onClick={() => moveQuestion(t.id, at + 1)}>
            ↓ Descendre
          </button>
          <button class="sm danger" onClick={() => removeQuestion(t.id)}>
            🗑 Supprimer
          </button>
        </div>
      </div>
      <h1 class="d">{questionName(t)}</h1>
      <Problems only={`q:${t.id}`} />

      <Sec n={1} title="Ce que les joueurs entendent" note={t.media ? `extrait de ${duration} s` : undefined}>
        <MediaChoice file={t.media || undefined} onPick={(name) => mayReuse(t, name) && put(t, ['media'], name)} onFiles={(f) => uploadInto(t, 'media', f)} />
        {playable && (
          <Waveform
            src={mediaUrl(t.media)}
            start={start}
            end={start + duration * rate}
            onChange={(s, e) =>
              update(() => {
                t.start = s
                t.duration = Math.round(((e - s) / rate) * 10) / 10
              })
            }
          />
        )}
        {t.media && IMAGE.test(t.media) && (
          <div class="fields">
            <Num o={t} path={['duration']} label="Durée (s)" placeholder={String(defaultDuration)} />
          </div>
        )}
      </Sec>

      <Sec n={2} title="La révélation" note={revealKind(t)}>
        {t.media && preview.value?.id === t.id ? <Preview /> : <p class="note">Choisissez d'abord le fichier : effets et indices se règlent en l'écoutant.</p>}
        <fieldset class="col" style={{ gap: '8px' }}>
          <legend>Une fois la réponse dévoilée, en fondu de sortie</legend>
          <label class="dis">
            <input
              type="radio"
              checked={reveal === 'rest'}
              onChange={() =>
                update(() => {
                  delete t.outroMedia
                  delete t.outroStart
                  t.outro ||= 10
                })
              }
            />
            la suite du morceau
          </label>
          <label class="dis">
            <input
              type="radio"
              checked={reveal === 'file'}
              onChange={() =>
                update(() => {
                  t.outroMedia = ''
                  t.outro ||= 15
                })
              }
            />
            un autre fichier (le morceau entier après sa basse seule…)
          </label>
          <label class="dis">
            <input
              type="radio"
              checked={reveal === 'none'}
              onChange={() =>
                update(() => {
                  delete t.outroMedia
                  delete t.outroStart
                  delete t.outro
                })
              }
            />
            rien, la musique s'arrête
          </label>
        </fieldset>
        {reveal === 'rest' && (
          <div class="fields">
            <Num o={t} path={['outro']} label="Durée de la suite (s)" />
          </div>
        )}
        {reveal === 'file' && (
          <>
            <MediaChoice file={t.outroMedia || undefined} onPick={(name) => put(t, ['outroMedia'], name)} onFiles={(f) => uploadInto(t, 'outroMedia', f)} />
            {t.outroMedia && !IMAGE.test(t.outroMedia) ? (
              <Waveform
                src={mediaUrl(t.outroMedia)}
                start={t.outroStart ?? 0}
                end={(t.outroStart ?? 0) + (t.outro ?? 15)}
                onChange={(s, e) =>
                  update(() => {
                    t.outroStart = s
                    t.outro = Math.round((e - s) * 10) / 10
                  })
                }
              />
            ) : (
              <p class="note">Choisissez le fichier joué à la révélation.</p>
            )}
          </>
        )}
      </Sec>

      <Sec n={3} title="Ce qu'il faut trouver" note={`${guesses} élément${guesses > 1 ? 's' : ''}`}>
        <div class="col" style={{ gap: 0 }}>
          <Guesses track={t} />
        </div>
        {themeOptions().length > 0 && <Ids o={t} path={['themes']} label="Thèmes de la question" options={themeOptions()} />}
      </Sec>

      <details class="sec">
        <summary>
          Plus : vitesse, identifiant{' '}
          <span class="note">
            · vitesse {rate}×, identifiant {t.id}
          </span>
        </summary>
        <div class="secb">
          <div class="fields">
            <Num o={t} path={['playbackRate']} label="Vitesse" placeholder="1" />
            <label class="fld">
              <span class="lab">Identifiant</span>
              <input
                value={t.id}
                onChange={(e) =>
                  update(() => {
                    renameRef('tracks', t.id, value(e))
                    t.id = value(e)
                  })
                }
              />
            </label>
          </div>
        </div>
      </details>
    </div>
  )
}

function Landing() {
  return (
    <>
      <header class="etop">
        <span class="logo-s">Linos</span>
        <span class="mu">/</span>
        <strong>Éditeur de packs</strong>
        <span class="spacer" />
        {status.value && (
          <span class="state" role="status">
            {status.value}
          </span>
        )}
      </header>
      <div class="home">
        <div class="col">
          <section class="col">
            <h2 class="lab">Nouveau pack</h2>
            <form
              class="row"
              style={{ alignItems: 'flex-end', flexWrap: 'nowrap' }}
              onSubmit={(e) => {
                e.preventDefault()
                create()
              }}
            >
              <label class="fld" style={{ flex: 1 }}>
                <span class="lab">Nom du pack</span>
                <input class="big" name="pack" value={newName.value} placeholder="ex. Soirée Années 80" onInput={(e) => (newName.value = value(e))} />
              </label>
              <button class="primary" style={{ minHeight: '48px' }} disabled={!newName.value.trim()}>
                Créer
              </button>
            </form>
            <p class="note">Un assistant vous pose 2 questions, puis vous ajoutez les manches.</p>
          </section>
          <section class="col">
            <div class="row" style={{ justifyContent: 'space-between' }}>
              <h2 class="lab">Ouvrir un pack</h2>
              <span class="note">
                {packs.value.length} pack{packs.value.length > 1 ? 's' : ''} dans packs/
              </span>
            </div>
            {packs.value.length === 0 ? (
              <p class="note">Aucun pack dossier dans packs/.</p>
            ) : (
              <ul class="rows">
                {packs.value.map((p) => (
                  <li key={p}>
                    <button class="link grow" onClick={() => open(p)}>
                      {p}
                    </button>
                    <span class="mu">›</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {archives.value.length > 0 && (
            <section class="col">
              <h2 class="lab">Modifier une archive reçue (.linospack)</h2>
              <p class="note">Une archive se modifie par une copie en dossier, à réexporter ensuite.</p>
              <ul class="rows">
                {archives.value.map((a) => (
                  <li key={a}>
                    <button class="link grow" onClick={() => unpack(a)}>
                      {a}
                    </button>
                    <a href={`/api/edit/archives/${encodeURIComponent(a)}`} download>
                      télécharger
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        <BigDrop onFiles={dropFiles} label="Créer un pack depuis des fichiers">
          <h1 class="d">
            Déposez un dossier
            <br />
            ou des chansons
          </h1>
          <p>
            Un pack est créé à partir des tags (artiste, titre, sinon le nom « Artiste - Titre ») : <strong>une question par fichier</strong>, « Titre » et
            « Artiste » déjà remplis. Un .linospack reçu s'ajoute aux packs.
          </p>
          <div class="row" style={{ gap: '16px', justifyContent: 'center' }}>
            <label class="fld">
              <span class="lab">Début de l'extrait (s)</span>
              <input type="number" min={0} value={importStart.value} onInput={(e) => (importStart.value = Number(value(e)))} />
            </label>
            <label class="fld">
              <span class="lab">Durée (s)</span>
              <input type="number" min={1} value={importDuration.value} onInput={(e) => (importDuration.value = Number(value(e)))} />
            </label>
          </div>
          <FilePick onFiles={dropFiles} label="ou choisir des fichiers…" />
          <p class="note">MP3 · M4A · AAC · FLAC · OGG · OPUS · WAV · .linospack — rien ne quitte cet ordinateur</p>
        </BigDrop>
      </div>
    </>
  )
}

async function close() {
  await save()
  manifest.value = null
  current.value = ''
  status.value = ''
  listPacks()
}

export default function Edit() {
  const m = manifest.value
  if (!m) {
    return (
      <main class="desk">
        <Landing />
      </main>
    )
  }
  const s = step.value
  if (s === 'wizard') {
    return (
      <main class="desk">
        <WizardTop />
        <Wizard />
      </main>
    )
  }
  const q = s.startsWith('q:') ? trackById(s.slice(2)) : null
  const round = s.startsWith('round:') ? Number(s.slice(6)) : -1
  const theme = s.startsWith('theme:') && (m.themes ?? []).some((t: Data) => t.id === s.slice(6)) ? s.slice(6) : ''
  const n = problems.value.length
  const rounds = (m.rounds ?? []).length
  const saved = status.value.startsWith('Enregistré')
  return (
    <main class="desk">
      <header class="etop">
        <button class="link logo-s" onClick={close} title="Retour aux packs">
          Linos
        </button>
        <span class="mu">/</span>
        <input class="title" aria-label="Nom du pack" value={m.title ?? ''} onChange={(e) => put(m, ['title'], value(e).trim())} />
        <span class="stats">
          {rounds} manche{rounds > 1 ? 's' : ''} · {(m.tracks ?? []).length} q.
        </span>
        <span class="spacer" />
        {status.value && (
          <span class="state" role="status">
            {saved && <span class="good">✓ </span>}
            {status.value}
          </span>
        )}
        {n > 0 ? (
          <button class="sm warn" onClick={() => (step.value = 'export')}>
            ▲ {n} à corriger
          </button>
        ) : (
          <span class="t good">✓ Jouable</span>
        )}
        <button class={s === 'settings' ? 'sm selected' : 'sm'} onClick={() => (step.value = 'settings')}>
          ⚙ Réglages
        </button>
        <button class="sm" disabled={n > 0} title={n > 0 ? "Corrigez d'abord les problèmes" : undefined} onClick={play}>
          ▶ Tester
        </button>
        <button class={s === 'export' ? 'sm primary selected' : 'sm primary'} onClick={() => (step.value = 'export')}>
          Exporter
        </button>
      </header>
      <div class="workspace">
        <Outline />
        <section class="pane">
          {q && <QuestionPanel key={q.id} t={q} />}
          {round >= 0 && m.rounds?.[round] && <RoundPanel key={s} i={round} />}
          {theme && <ThemePanel key={s} id={theme} />}
          {s === 'settings' && <SettingsPanel />}
          {s === 'export' && <ExportPanel />}
          {s === 'new-round' && <NewRoundPanel />}
          {!q && round < 0 && !theme && !['settings', 'export', 'new-round'].includes(s) && <p class="mu">Choisissez une question à gauche, ou ajoutez-en une.</p>}
        </section>
      </div>
    </main>
  )
}
