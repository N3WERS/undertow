/**
 * Выбор и ротация исходных записей «Течения 3.0».
 *
 * Ни сети, ни состояния модуля: на входе снимок библиотеки и реакции сессии,
 * на выходе до 12 уникальных якорей пяти смысловых ролей (core/recent/forgotten/
 * session/adjacent) плюс ручные контексты. Старые роли (like/top/middle/
 * history/unexpected/manual) остаются валидными при загрузке прежних сессий.
 *
 * Направление держится на основной группе доверенных треков (жанр, артист,
 * дополнительные связи). Артисты ранжируются по числу уникальных лайков и
 * явных выборов в группе, в ядре сначала идут разные исполнители. Смежные
 * группы подключаются только через общие признаки; без жанровых метаданных
 * работает общий резерв без тегов. История допускается только через явный
 * `trustedHistory`, слоты session растут из явных положительных реакций
 * (до них — совместимый резерв), удалённое не возвращается, а пустой пул не
 * подменяет рабочий якорь.
 */
import type { FlowAnchor, FlowAnchorRole, FlowMode, Track } from '../../shared/types'

export const MAX_ANCHORS = 12
export const ANCHOR_QUOTA = { core: 4, recent: 3, forgotten: 2, session: 2, adjacent: 1 } as const
const DAY = 86_400_000
const RECENT_LIKE_MS = 30 * DAY
const RECENT_PLAY_MS = 14 * DAY

export type NewAnchorRole = keyof typeof ANCHOR_QUOTA
export type ScoreLookup =
  | Map<string, number>
  | Record<string, number>
  | ((id: string) => number | undefined)

export interface AnchorSource {
  budget?: {
    recent: boolean
    fresh(t:Track): boolean
    fit(t:Track): number
  }
  likes: Track[]
  /** История уже может быть отфильтрована; дополнительно режется trustedHistory. */
  history: Track[]
  likedAt?: Record<string, number>
  imported?: ReadonlySet<string>
  playedAt?: Record<string, number>
  /** Жанровые/иные теги трека (локальный кэш, без сети). */
  tagsOf?: (track: Track) => string[]
  /** Дополнительные доступные связи: альбом, серия, лейбл и т.п. */
  linksOf?: (track: Track) => string[]
  /** Разрешён ли трек (блокировки, вкусы, исключения). */
  allowed?: (track: Track) => boolean
  /** Доверенная история: не пассивный autoplay и не случайное автопрослушивание. */
  trustedHistory?: (track: Track) => boolean
  /** Явный контекст запуска (трек/альбом/плейлист/артист). */
  manual?: Track[]
  /** Явные положительные реакции текущей сессии (лайк, повтор, «больше такого»). */
  reactions?: Track[]
  /** Удалённые пользователем якоря: никогда не возвращаются. */
  removed?: Iterable<string>
  preferredArtists?: string[]
  preferredGenres?: string[]
  /** Ключ основной группы, зафиксированный на сессию. */
  preferredGroup?: string
  /** Evidence is optional for old sessions and callers without listening history. */
  interest?: (track: Track) => number
  variety?: number
  mode?: FlowMode
  now?: number
}

export interface AnchorSelection {
  anchors: FlowAnchor[]
  /** Ключ основной группы — сохраняется в сессии для стабильного направления. */
  group: string
}

export interface RotationInput extends AnchorSource {
  current: FlowAnchor[]
  review?: (anchor:FlowAnchor)=>boolean
  pinned?: Iterable<string>
  anchorScore?: ScoreLookup
  anchorYield?: ScoreLookup
  limit?: number
  /** Есть ли у трека непустой пул для замены (проверка «не менять на пустой»). */
  hasPool?: (track: Track) => boolean
  /** Принудительная ротация (больше замен за раз). */
  force?: boolean
}

export interface RotationPlan {
  keep: FlowAnchor[]
  remove: FlowAnchor[]
  add: Track[]
  replacements: { old: FlowAnchor; next: Track; role: FlowAnchorRole }[]
}

interface RoleSplit {
  favorite: number
  recent: number
  concentration: number
}

interface World {
  likes: Track[]
  history: Track[]
  manual: Track[]
  reactions: Track[]
  removed: Set<string>
  likedIds: Set<string>
  likedKeys: Set<string>
  historyIds: Set<string>
  historyKeys: Set<string>
  reactionIds: Set<string>
  reactionKeys: Set<string>
  tags: Map<string, string[]>
  links: Map<string, string[]>
  artists: Map<string, string[]>
  likedAt: Record<string, number>
  playedAt: Record<string, number>
  now: number
  mainGroup: string
  adjacentGroups: Set<string>
  mainFeatures: Set<string>
  mainArtists: Set<string>
  hasFeatures: boolean
  artistRank: Map<string, number>
  ratings: Map<string, number>
}

function norm(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function token(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .trim()
}

export function anchorKey(track: Track): string {
  const title = norm(track.title)
  const artist = norm(track.artists?.[0]?.name ?? track.artist)
  if (title) return `${title}|${artist}`
  return `id:${track.id}`
}

function isPlayable(track: Track): boolean {
  return Boolean(track?.id) && track.playable !== false
}

function lookupScore(source: ScoreLookup | undefined, id: string): number {
  if (!source) return 0
  if (typeof source === 'function') {
    const value = source(id)
    return Number.isFinite(value) ? Number(value) : 0
  }
  if (source instanceof Map) {
    const value = source.get(id)
    return Number.isFinite(value) ? Number(value) : 0
  }
  const value = (source as Record<string, number>)[id]
  return Number.isFinite(value) ? Number(value) : 0
}

function modeWeights(mode: FlowMode | undefined): RoleSplit {
  switch (mode) {
    case 'familiar':
      return { favorite: 1.35, recent: 1, concentration: 1.2 }
    case 'calm':
      return { favorite: 1.2, recent: 1.05, concentration: 1.1 }
    case 'energetic':
      return { favorite: 1.1, recent: 1.25, concentration: 1 }
    case 'moment':
      return { favorite: 1.05, recent: 1.3, concentration: 1 }
    case 'discovery':
      return { favorite: 0.9, recent: 1.1, concentration: 0.85 }
    default:
      return { favorite: 1, recent: 1, concentration: 1 }
  }
}

export function extraArtists(track: Track): string[] {
  const names = new Set<string>()
  for (const a of track.artists ?? []) {
    const key = token(typeof a === 'string' ? a : a?.name)
    if (key) names.add(key)
  }
  for (const part of String(track.artist ?? '').split(/\s*(?:,|&|\bfeat\b\.?|\bft\b\.?|\/| x )\s*/i)) {
    const key = token(part)
    if (key) names.add(key)
  }
  return [...names]
}

function allowed(input: AnchorSource, track: Track): boolean {
  if (!isPlayable(track)) return false
  try {
    return input.allowed ? Boolean(input.allowed(track)) : true
  } catch {
    return false
  }
}

function historyTrusted(input: AnchorSource, track: Track): boolean {
  try {
    return input.trustedHistory ? Boolean(input.trustedHistory(track)) : true
  } catch {
    return false
  }
}

function tagsOf(input: AnchorSource, track: Track): string[] {
  let raw: string[] = []
  try {
    raw = input.tagsOf?.(track) ?? []
  } catch {
    raw = []
  }
  return [...new Set(raw.map(token).filter(Boolean))]
}

function linksOf(input: AnchorSource, track: Track): string[] {
  let raw: string[] = []
  try {
    raw = input.linksOf?.(track) ?? []
  } catch {
    raw = []
  }
  return [...new Set(raw.map(token).filter(Boolean))]
}

function primaryGroup(world: World, track: Track): string {
  const genres = world.tags.get(track.id) ?? []
  if (genres.length) return genres[0]
  return 'untagged'
}

function trackFeatures(world: World, track: Track): string[] {
  const out: string[] = []
  for (const g of world.tags.get(track.id) ?? []) out.push(`g:${g}`)
  for (const l of world.links.get(track.id) ?? []) out.push(`l:${l}`)
  return out
}

function buildWorld(input: AnchorSource): World {
  const removed = new Set<string>()
  for (const value of input.removed ?? []) {
    if (value) removed.add(String(value))
  }
  for (const t of [...(input.likes ?? []), ...(input.history ?? [])]) {
    if (t?.id && removed.has(t.id)) removed.add(anchorKey(t))
  }

  const seen = new Set<string>()
  const pushUnique = (out: Track[], track: Track): void => {
    if (!track?.id || !allowed(input, track)) return
    const key = anchorKey(track)
    if (seen.has(key) || removed.has(track.id) || removed.has(key)) return
    seen.add(key)
    out.push(track)
  }

  const likes: Track[] = []
  for (const t of input.likes ?? []) pushUnique(likes, t)
  const history: Track[] = []
  for (const t of input.history ?? []) {
    if (!historyTrusted(input, t)) continue
    pushUnique(history, t)
  }
  const manual: Track[] = []
  for (const t of input.manual ?? []) {
    if (!t?.id || !isPlayable(t)) continue
    const key = anchorKey(t)
    if (removed.has(t.id) || removed.has(key)) continue
    if (input.allowed && !allowed(input, t)) continue
    manual.push(t)
  }
  const reactions: Track[] = []
  const reactionSeen = new Set<string>()
  for (const t of input.reactions ?? []) {
    if (!t?.id || !isPlayable(t)) continue
    if (input.allowed && !allowed(input, t)) continue
    const key = anchorKey(t)
    if (removed.has(t.id) || removed.has(key) || reactionSeen.has(key)) continue
    reactionSeen.add(key)
    reactions.push(t)
  }

  const tags = new Map<string, string[]>()
  const links = new Map<string, string[]>()
  const artists = new Map<string, string[]>()
  const all = new Map<string, Track>()
  for (const t of [...manual, ...likes, ...history, ...reactions]) {
    if (!all.has(t.id)) all.set(t.id, t)
    if (!tags.has(t.id)) tags.set(t.id, tagsOf(input, t))
    if (!links.has(t.id)) links.set(t.id, linksOf(input, t))
    if (!artists.has(t.id)) artists.set(t.id, extraArtists(t))
  }

  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now()
  const likedIds = new Set(likes.map((t) => t.id))
  const likedKeys = new Set(likes.map(anchorKey))
  const historyIds = new Set(history.map((t) => t.id))
  const historyKeys = new Set(history.map(anchorKey))
  const reactionIds = new Set(reactions.map((t) => t.id))
  const reactionKeys = new Set(reactions.map(anchorKey))
  // Bulk imports have a synthetic timestamp shared by an entire batch.
  const likedAt = input.budget?.recent===false ? {} : { ...input.likedAt }
  const batches = new Map<number, number>()
  for (const t of likes) {
    const minute = Math.floor(likedAt[t.id] / 60000)
    if (minute) batches.set(minute, (batches.get(minute) ?? 0) + 1)
  }
  for (const id of Object.keys(likedAt))
    if (input.imported?.has(id) || (batches.get(Math.floor(likedAt[id] / 60000)) ?? 0) >= 20) delete likedAt[id]
  const playedAt = input.budget?.recent===false ? {} : input.playedAt ?? {}

  let hasFeatures = false
  for (const t of all.values()) {
    if ((tags.get(t.id)?.length ?? 0) + (links.get(t.id)?.length ?? 0) > 0) {
      hasFeatures = true
      break
    }
  }

  const groups = new Map<string, Track[]>()
  const grouped = new Map<string, Track>()
  for (const t of [...likes, ...history, ...reactions]) {
    if (grouped.has(t.id)) continue
    grouped.set(t.id, t)
    const genres = tags.get(t.id) ?? []
    const key = genres[0] ?? 'untagged'
    const list = groups.get(key) ?? []
    list.push(t)
    groups.set(key, list)
  }

  const weights = modeWeights(input.mode)
  const interest = new Map<string, number>()
  for (const t of grouped.values()) interest.set(t.id, input.interest?.(t) ?? 0)
  const preferredArtists = new Set((input.preferredArtists ?? []).map(token).filter(Boolean))
  const preferredGenres = new Set((input.preferredGenres ?? []).map(token).filter(Boolean))

  // Keep the entire imported catalogue available, but bound its aggregate
  // support in each direction. Independent plays and reactions retain full weight.
  const likeWeight = new Map<string, number>()
  if (input.imported?.size) for (const list of groups.values()) {
    const rows = list.filter(t=>input.imported!.has(t.id))
    for (const t of rows) likeWeight.set(t.id, Math.min(1,3/rows.length))
  }
  // Сила артиста: уникальные лайки + явные выборы/реакции в текущей группе.
  const artistRaw = new Map<string, number>()
  for (const t of grouped.values()) {
    const liked = likedIds.has(t.id) || likedKeys.has(anchorKey(t))
    const names = artists.get(t.id) ?? []
    if (!names.length) continue
    let weight = 0
    if (liked) weight += likeWeight.get(t.id) ?? 1
    if (historyIds.has(t.id)) weight += 0.35
    weight += (interest.get(t.id) ?? 0) * 0.6
    if (reactionIds.has(t.id) || reactionKeys.has(anchorKey(t))) weight += 2
    if (names.some((n) => preferredArtists.has(n))) weight += 8
    if (weight <= 0) continue
    for (const n of names) artistRaw.set(n, (artistRaw.get(n) ?? 0) + weight)
  }
  // Уникальные лайки считаем один раз на трек (дубли уже отсечены выше).
  const artistRank = new Map(artistRaw)

  const groupScore = new Map<string, number>()
  for (const [key, list] of groups) {
    let score = 0
    const listeners = new Map<string, number>()
    for (const t of list) {
      const liked = likedIds.has(t.id)
      const lt = likedAt[t.id] ?? 0
      const isRecent = liked && lt > 0 && now - lt <= RECENT_LIKE_MS
      let w = liked ? 4 * weights.favorite * (likeWeight.get(t.id) ?? 1) : historyIds.has(t.id) ? 1.4 : 1
      const support = interest.get(t.id) ?? 0
      const artist = artists.get(t.id)?.[0]
      if (artist && support > 0) listeners.set(artist, Math.max(support, listeners.get(artist) ?? 0))
      if (isRecent) w += 1.5 * weights.recent
      if (reactionIds.has(t.id)) w += 1.5
      const tTags = tags.get(t.id) ?? []
      if (tTags.some((g) => preferredGenres.has(g))) w += 5
      const names = artists.get(t.id) ?? []
      if (names.some((n) => preferredArtists.has(n))) w += 6
      score += w
    }
    score *= Math.pow(Math.max(1, list.length), (weights.concentration - 1) * 0.5)
    if (input.interest) {
      // Imported likes provide a base, not an insurmountable vote total.
      // Several artists with repeat listens can outweigh a much bigger archive.
      const support = [...listeners.values()].reduce((sum, n) => sum + n, 0)
      score = Math.sqrt(score) + Math.sqrt(support) * 1.65
    }
    groupScore.set(key, score)
  }

  const context = [...preferredGenres, ...manual.flatMap(t => tags.get(t.id) ?? [])]
  let mainGroup = input.preferredGroup || context[0] || ''
  if (!mainGroup) {
    let best = -Infinity
    for (const [key, score] of groupScore) {
      if (score > best || (score === best && key < mainGroup)) {
        best = score
        mainGroup = key
      }
    }
  }
  const featureTokens = (t: Track): string[] => {
    const out: string[] = []
    for (const g of tags.get(t.id) ?? []) out.push(`g:${g}`)
    for (const l of links.get(t.id) ?? []) out.push(`l:${l}`)
    return out
  }
  const mainFeatures = new Set<string>()
  if (mainGroup && mainGroup !== 'untagged') mainFeatures.add('g:' + mainGroup)
  const mainArtists = new Set<string>()
  for (const t of groups.get(mainGroup) ?? []) {
    for (const f of featureTokens(t)) mainFeatures.add(f)
    for (const a of artists.get(t.id) ?? []) mainArtists.add(a)
  }

  const world: World = {
    likes,
    history,
    manual,
    reactions,
    removed,
    likedIds,
    likedKeys,
    historyIds,
    historyKeys,
    reactionIds,
    reactionKeys,
    tags,
    links,
    artists,
    likedAt,
    playedAt,
    now,
    mainGroup,
    adjacentGroups: new Set(),
    mainFeatures,
    mainArtists,
    hasFeatures,
    artistRank,
    ratings: new Map(),
  }

  for (const t of all.values()) {
    world.ratings.set(t.id, computeRating(world, t) + (interest.get(t.id) ?? 0))
  }

  for (const [key, list] of groups) {
    if (key === mainGroup || key === 'untagged') continue
    if (list.some(t => inMainOrAdjacent(world, t))) world.adjacentGroups.add(key)
  }
  return world
}

function isLiked(world: World, track: Track): boolean {
  return world.likedIds.has(track.id) || world.likedKeys.has(anchorKey(track))
}
function isHistory(world: World, track: Track): boolean {
  return world.historyIds.has(track.id) || world.historyKeys.has(anchorKey(track))
}
function isReaction(world: World, track: Track): boolean {
  return world.reactionIds.has(track.id) || world.reactionKeys.has(anchorKey(track))
}

function ratingOf(world: World, track: Track): number {
  const cached = world.ratings.get(track.id)
  if (cached !== undefined) return cached
  const value = computeRating(world, track)
  world.ratings.set(track.id, value)
  return value
}

function computeRating(world: World, track: Track): number {
  let score = 0
  if (isLiked(world, track)) score += 5
  if (isHistory(world, track)) score += 2
  if (isReaction(world, track)) score += 3
  const liked = world.likedAt[track.id] ?? 0
  if (liked > 0) {
    const age = Math.max(0, world.now - liked)
    if (age <= RECENT_LIKE_MS) score += 2 + 1.5 * (1 - age / RECENT_LIKE_MS)
  }
  const played = isHistory(world, track) ? world.playedAt[track.id] ?? 0 : 0
  if (played > 0 && world.now - played <= RECENT_PLAY_MS) score += 1.5
  if (world.mainFeatures.size && trackFeatures(world, track).some((f) => world.mainFeatures.has(f))) score += 0.6
  if (track.official || track.catalog) score += 0.4
  if (track.album) score += 0.15
  if (track.year) score += 0.1
  if (track.kind === 'song') score += 0.1
  return score
}

function tieKey(track: Track): number {
  let h = 2166136261
  const s = `${anchorKey(track)}|${track.id}`
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) / 0xffffffff
}

function isRecentTrack(world: World, track: Track): boolean {
  const liked = world.likedAt[track.id] ?? 0
  if (liked > 0 && world.now - liked <= RECENT_LIKE_MS) return true
  const played = isHistory(world, track) ? world.playedAt[track.id] ?? 0 : 0
  return played > 0 && world.now - played <= RECENT_PLAY_MS
}

function isFavorite(world: World, track: Track): boolean {
  return isLiked(world, track) || (isHistory(world, track) && world.historyIds.has(track.id))
}

function inMainOrAdjacent(world: World, track: Track): boolean {
  if (!world.hasFeatures) return true
  if (!world.tags.has(track.id)) return false
  const primary = primaryGroup(world, track)
  if (primary === 'untagged' || primary === world.mainGroup) return true
  if (world.adjacentGroups.has(primary)) return true
  if (trackFeatures(world, track).some((f) => world.mainFeatures.has(f))) return true
  if ((world.artists.get(track.id) ?? []).some((a) => world.mainArtists.has(a))) return true
  return false
}

function sortByRating(world: World, list: Track[]): Track[] {
  return [...list].sort((a, b) => {
    const diff = ratingOf(world, b) - ratingOf(world, a)
    if (Math.abs(diff) > 1e-9) return diff
    return tieKey(a) - tieKey(b)
  })
}

function sortByArtistThenRating(world: World, list: Track[]): Track[] {
  return [...list].sort((a, b) => {
    const aa = Math.max(0, ...(world.artists.get(a.id) ?? []).map((n) => world.artistRank.get(n) ?? 0))
    const bb = Math.max(0, ...(world.artists.get(b.id) ?? []).map((n) => world.artistRank.get(n) ?? 0))
    if (Math.abs(bb - aa) > 1e-9) return bb - aa
    const diff = ratingOf(world, b) - ratingOf(world, a)
    if (Math.abs(diff) > 1e-9) return diff
    return tieKey(a) - tieKey(b)
  })
}

function compatiblePool(world: World): Track[] {
  const seen = new Set<string>()
  const out: Track[] = []
  for (const t of [...world.likes, ...world.history, ...world.reactions]) {
    if (!t?.id) continue
    if (seen.has(t.id) || seen.has(anchorKey(t))) continue
    if (world.removed.has(t.id) || world.removed.has(anchorKey(t))) continue
    if (!inMainOrAdjacent(world, t) && world.mainGroup !== 'untagged') continue
    seen.add(t.id)
    seen.add(anchorKey(t))
    out.push(t)
  }
  return out
}

function diversity(existing: Track[]) {
  const count = new Map<string, number>()
  const primary = new Set<string>()
  for (const t of existing) {
    const names = extraArtists(t)
    primary.add(names[0])
    for (const name of names) count.set(name, (count.get(name) ?? 0) + 1)
  }
  return (track: Track) => {
    const names = extraArtists(track)
    const peak = Math.max(0, ...names.map(name => count.get(name) ?? 0))
    return peak >= 2 ? 10 + peak : primary.has(names[0]) ? 2 : peak
  }
}

export function selectAnchors(input: AnchorSource): AnchorSelection {
  const world = buildWorld(input)
  const chosen: FlowAnchor[] = []
  const chosenKeys = new Set<string>()
  const chosenIds = new Set<string>()

  const canAdd = (track: Track | undefined): track is Track => {
    if (!track?.id) return false
    if (chosenIds.has(track.id) || chosenKeys.has(anchorKey(track))) return false
    if (!allowed(input, track)) return false
    if (world.removed.has(track.id) || world.removed.has(anchorKey(track))) return false
    return true
  }
  const add = (track: Track | undefined, role: FlowAnchorRole): boolean => {
    if (!canAdd(track)) return false
    chosen.push({ track, role })
    chosenIds.add(track.id)
    chosenKeys.add(anchorKey(track))
    return true
  }
  for (const t of world.manual.slice(0, MAX_ANCHORS)) add(t, 'manual')
  const sorted = sortByRating(world, compatiblePool(world))
  // Keep the main style, but give other proven tastes real recommendation
  // sources. A single tagged artist in an otherwise untagged import is not
  // evidence that the whole library belongs to that style.
  const alternatives: Track[] = []
  if (input.variety != null && !chosen.length && !input.preferredGenres?.length && !input.preferredArtists?.length) {
    const pool = sortByRating(world, [...world.likes, ...world.history])
      .filter(t => !inMainOrAdjacent(world, t) &&
        (world.mainGroup !== 'untagged' || (input.interest?.(t) ?? 0) >= 3))
    const tags = new Set<string>()
    const count = Math.max(1 + Math.round(input.variety * 0.03), MAX_ANCHORS - sorted.length)
    while (alternatives.length < count) {
      const cost = diversity(alternatives)
      const next = pool.find(t => !cost(t) && !tags.has(primaryGroup(world, t))) ??
        pool.find(t => !cost(t))
      if (!next) break
      alternatives.push(next)
      tags.add(primaryGroup(world, next))
    }
  }
  const main = sorted.filter(t => primaryGroup(world,t) === world.mainGroup || primaryGroup(world,t) === 'untagged')
  const reserve = main.filter(t => !isReaction(world,t))
  function fill(role: keyof typeof ANCHOR_QUOTA | 'release', candidates: Track[], count:number=role==='release'?2:ANCHOR_QUOTA[role]) {
    for (let i = 0; i < count && chosen.length < MAX_ANCHORS; i++) {
      const cost = diversity(chosen.map(a => a.track))
      const list = candidates.filter(canAdd)
      const reaction = role==='session' ? list.find(t => isReaction(world,t) && cost(t)<10) : undefined
      const best = reaction ?? list.find(t => !cost(t)) ?? list.find(t => cost(t) < 2)
      if (best) add(best, role)
      else if (list.length && !sorted.some(t => canAdd(t) && cost(t) < 2))
        add(list.find(t => cost(t) < 10) ?? list[0], role)
      else break
    }
  }
  const byTime = (t: Track) => Math.max(world.likedAt[t.id] ?? 0, world.playedAt[t.id] ?? 0)
  const core = sortByArtistThenRating(world,reserve.filter(t => isFavorite(world,t)))
  const fresh = new Set(reserve.filter(t=>isRecentTrack(world,t)).sort((a,b)=>byTime(b)-byTime(a)).slice(0,3))
  const old = new Set(reserve.filter(t=>byTime(t)>0 && !isRecentTrack(world,t)).sort((a,b)=>byTime(a)-byTime(b)).slice(0,2))
  const available = core.filter(t => !fresh.has(t) && !old.has(t))
  if(input.budget) {
    const budget=input.budget
    const present=[...world.reactions.slice().reverse(),...sorted.filter(t=>isRecentTrack(world,t))]
      .sort((a,b)=>budget.fit(b)-budget.fit(a)||byTime(b)-byTime(a))
    const recentLikes=reserve.filter(t=>world.now-(world.likedAt[t.id]??0)<RECENT_LIKE_MS)
      .sort((a,b)=>byTime(b)-byTime(a))
    const releases=sorted.filter(budget.fresh).sort((a,b)=>budget.fit(b)-budget.fit(a))
    const taste=[...core].sort((a,b)=> (input.interest?.(b)??0)-(input.interest?.(a)??0))
    const near=[...present,...sorted.filter(t=>budget.fit(t)>0).sort((a,b)=>budget.fit(b)-budget.fit(a))]
    fill('recent',near,2)
    fill('core',taste,2)
    fill('release',releases,1)
    fill('session',[...world.reactions.slice().reverse(),...recentLikes],2)
    fill('recent',near,1)
    fill('adjacent',[...alternatives,...sorted.filter(t=>world.adjacentGroups.has(primaryGroup(world,t)))],2)
    fill('release',releases,1)
    fill('core',taste,1)
    fill('forgotten',[...old],2)
    // An undated library still supplies a full budget, without claiming recency.
    fill('adjacent',sorted.slice().reverse(),MAX_ANCHORS)
    return {anchors:chosen,group:world.mainGroup}
  }
  fill('core', core.length >= 12 ? [...available,...core] : core)
  // The first five seeds are fetched before playback. The rest arrive later.
  for (const track of alternatives) {
    if (diversity(chosen.map(a => a.track))(track) < 2) add(track, 'adjacent')
  }
  fill('recent', [...reserve.filter(t => isRecentTrack(world,t)).sort((a,b) => byTime(b)-byTime(a)), ...reserve])
  fill('session', [...world.reactions.filter(t => inMainOrAdjacent(world,t)).reverse(), ...available, ...reserve])
  fill('forgotten', [...reserve.filter(t => byTime(t)>0 && !isRecentTrack(world,t)).sort((a,b) => byTime(a)-byTime(b)), ...reserve.slice().reverse()])
  fill('adjacent', [...sorted.filter(t => world.adjacentGroups.has(primaryGroup(world,t))), ...sorted.slice().reverse()])
  while (chosen.length < MAX_ANCHORS) {
    const cost = diversity(chosen.map(a => a.track))
    const pool = sorted.filter(canAdd)
    if (!pool.length) break
    const next = pool.reduce((a,b) => cost(a) <= cost(b) ? a : b)
    add(next, primaryGroup(world,next) === world.mainGroup ? 'core' : 'adjacent')
  }

  return { anchors: chosen, group: world.mainGroup }
}

function roleBucket(role: FlowAnchorRole): 'core' | 'recent' | 'session' | 'adjacent' | 'manual' | 'other' {
  if (role === 'manual') return 'manual'
  if (role === 'core' || role === 'like' || role === 'top') return 'core'
  if (role === 'recent' || role === 'middle' || role === 'history') return 'recent'
  if (role === 'session') return 'session'
  if (role === 'adjacent' || role === 'unexpected') return 'adjacent'
  return 'other'
}

interface Candidate {
  track: Track
  rating: number
  artistPower: number
  reaction: boolean
  adjacent: boolean
}

function candidateRole(
  world: World,
  old: FlowAnchor,
  pick: { track: Track; adjacent: boolean }
): FlowAnchorRole {
  if (isReaction(world, pick.track)) return 'session'
  if (pick.adjacent) return 'adjacent'
  const oldBucket = roleBucket(old.role)
  if (oldBucket === 'core') return 'core'
  if (oldBucket === 'session') return 'session'
  if (oldBucket === 'recent') return 'recent'
  if (oldBucket === 'adjacent') return 'adjacent'
  return old.role
}

/**
 * План ротации: видит весь совместимый резерв за пределами текущих 12 якорей.
 * Успешное ядро и закреплённые не трогаются; удалённое не возвращается;
 * поток пустых пулов отсекается `hasPool`.
 */
export function planRotation(input: RotationInput): RotationPlan {
  const world = buildWorld(input)
  const current = input.current ?? []
  const currentIds = new Set(current.map((a) => a.track.id))
  const currentKeys = new Set(current.map((a) => anchorKey(a.track)))
  const pinned = new Set(input.pinned ?? [])

  const scoreOf = (a: FlowAnchor): number => lookupScore(input.anchorScore, a.track.id)
  const yieldOf = (a: FlowAnchor): number => lookupScore(input.anchorYield, a.track.id)
  const performance = (a: FlowAnchor): number => scoreOf(a) + yieldOf(a) * 0.45

  const candidates: Candidate[] = []
  const candidateSeen = new Set<string>()
  const themes = new Set(current.filter(a => a.role === 'adjacent')
    .map(a => primaryGroup(world, a.track)).filter(key => key !== 'untagged' && key !== world.mainGroup))
  const rotationPool = compatiblePool(world)
  // Don't lose a whole secondary genre when its first seed runs dry.
  if (input.variety != null && themes.size) {
    rotationPool.push(...[...world.likes, ...world.history].filter(t => themes.has(primaryGroup(world, t))))
  }
  for (const t of rotationPool) {
    if (!t?.id || currentIds.has(t.id) || currentKeys.has(anchorKey(t))) continue
    // Не возвращаем на следующем пополнении то, что только что убрали за пропуски.
    if (lookupScore(input.anchorScore, t.id) < 0 && !isReaction(world, t)) continue
    const key = anchorKey(t)
    if (candidateSeen.has(t.id) || candidateSeen.has(key)) continue
    if (input.hasPool && !input.hasPool(t)) continue
    candidateSeen.add(t.id)
    candidateSeen.add(key)
    const names = world.artists.get(t.id) ?? []
    candidates.push({
      track: t,
      rating: ratingOf(world, t) - Math.min(2, lookupScore(input.anchorYield, t.id) * 0.15),
      artistPower: Math.max(0, ...names.map((n) => world.artistRank.get(n) ?? 0)),
      reaction: isReaction(world, t),
      adjacent: world.adjacentGroups.has(primaryGroup(world,t)) || themes.has(primaryGroup(world,t))
    })
  }
  const byRating = (a: Candidate, b: Candidate): number =>
    b.rating - a.rating || b.artistPower - a.artistPower || tieKey(a.track) - tieKey(b.track)

  const limit = input.limit ?? (input.force ? 4 : 2)
  const replacements: { old: FlowAnchor; next: Track; role: FlowAnchorRole }[] = []
  const usedCandidateIds = new Set<string>()
  const usedCandidateKeys = new Set<string>()
  const oldRemoved = new Set<string>()

  const movable = (a: FlowAnchor): boolean => {
    if (pinned.has(a.track.id)) return false
    const bucket = roleBucket(a.role)
    if (bucket === 'manual') return false
    if (input.review) return input.review(a)
    const score = scoreOf(a)
    if (score < 0) return true
    if (bucket === 'core') return Boolean(input.force && !score && !yieldOf(a))
    if (isReaction(world, a.track) && bucket === 'session') return false
    return !score || Boolean(input.force)
  }

  const takeCandidate = (old: FlowAnchor, preferSession: boolean): Candidate | undefined => {
    const oldGroup = primaryGroup(world, old.track)
    let free = candidates.filter(c =>
      c.reaction === preferSession &&
      (inMainOrAdjacent(world, c.track) || (old.role === 'adjacent' && primaryGroup(world,c.track) === oldGroup)) &&
      !usedCandidateIds.has(c.track.id) &&
      !usedCandidateKeys.has(anchorKey(c.track))
    )
    if (!free.length) return undefined
    if(input.budget) {
      const fresh=free.filter(c=>input.budget!.fresh(c.track))
      if (fresh.length && old.role==='release') free=fresh
      for(const c of free) c.rating=ratingOf(world,c.track)+input.budget.fit(c.track)
    }
    const cost = diversity([...current.filter(a => a !== old && !oldRemoved.has(a.track.id)).map(a => a.track),
      ...replacements.map(r => r.next)])
    const min = Math.min(...free.map(c => cost(c.track)))
    if (min >= 10 && preferSession && candidates.some(c => cost(c.track) < 10)) return undefined
    free = free.filter(c => cost(c.track) === min)
    const oldBucket = roleBucket(old.role)
    let pick: Candidate | undefined
    if (preferSession) {
      const recent = world.reactions.map(t => t.id)
      pick = free.sort((a,b) => recent.indexOf(b.track.id) - recent.indexOf(a.track.id))[0]
    } else if (oldBucket === 'core') {
      pick = free
        .filter((c) => !c.adjacent)
        .sort((a, b) => b.artistPower - a.artistPower || byRating(a, b))[0]
    } else if (oldBucket === 'adjacent') {
      pick = free.filter(c => c.adjacent && primaryGroup(world, c.track) === oldGroup).sort(byRating)[0] ??
        free.filter((c) => c.adjacent).sort(byRating)[0] ?? free.sort(byRating)[0]
    } else {
      pick = free.sort(byRating)[0]
    }
    if (!pick && !preferSession) pick = free.sort(byRating)[0]
    if (!pick) return undefined
    if (!preferSession && scoreOf(old) >= 0 && !input.force && pick.rating + 0.5 < ratingOf(world, old.track)) return undefined
    return pick
  }

  const chooseReplacement = (old: FlowAnchor, preferSession = false): boolean => {
    if (!movable(old) && !(preferSession && old.role === 'session' && !pinned.has(old.track.id))) return false
    const pick = takeCandidate(old, preferSession)
    if (!pick) return false
    const key = anchorKey(pick.track)
    if (usedCandidateIds.has(pick.track.id) || usedCandidateKeys.has(key)) return false
    usedCandidateIds.add(pick.track.id)
    usedCandidateKeys.add(key)
    oldRemoved.add(old.track.id)
    replacements.push({
      old,
      next: pick.track,
      role: input.budget && !pick.reaction && old.role==='release' ?
        input.budget.fresh(pick.track)?'release':'adjacent' : candidateRole(world, old, pick)
    })
    return true
  }

  // 1. Реакции сессии продвигаем в session-слоты (резерв первым).
  const hasReactionCandidate = candidates.some((c) => c.reaction)
  if (hasReactionCandidate) {
    const reserve = current
      .filter((a) => !pinned.has(a.track.id) && roleBucket(a.role) === 'session' && !isReaction(world, a.track))
      .sort((a, b) => performance(a) - performance(b))
    const spare = current
      .filter((a) => a.role !== 'session' && movable(a))
      .sort((a, b) => performance(a) - performance(b))
      .slice(0, Math.max(0, ANCHOR_QUOTA.session - current.filter(a => a.role === 'session').length))
    for (const old of [...reserve, ...spare]) {
      if (replacements.length >= limit) break
      if (!candidates.some((c) => c.reaction && !usedCandidateIds.has(c.track.id))) break
      chooseReplacement(old, true)
    }
  }

  // 2. Обычная ротация: сначала слабый резерв/recent/adjacent, затем слабое ядро.
  const priority = (a: FlowAnchor): number => {
    const b = roleBucket(a.role)
    if (b === 'session') return 0
    if (b === 'adjacent') return 1
    if (b === 'recent') return 2
    if (b === 'core') return 3
    return 4
  }
  const ordered = [...current]
    .filter((a) => !oldRemoved.has(a.track.id))
    .sort((a, b) => {
      const negative = Math.min(0, scoreOf(a)) - Math.min(0, scoreOf(b))
      if (negative) return negative
      if(input.review && scoreOf(a)!==scoreOf(b)) return scoreOf(a)-scoreOf(b)
      const pa = priority(a) - priority(b)
      if (pa !== 0) return pa
      const diff = performance(a) - performance(b)
      if (Math.abs(diff) > 1e-9) return diff
      return anchorKey(a.track).localeCompare(anchorKey(b.track))
    })
  for (const old of ordered) {
    if (replacements.length >= limit) break
    if (oldRemoved.has(old.track.id)) continue
    chooseReplacement(old, false)
  }

  return {
    keep: current.filter((a) => !oldRemoved.has(a.track.id)),
    remove: current.filter((a) => oldRemoved.has(a.track.id)),
    add: replacements.map((r) => r.next),
    replacements
  }
}

/**
 * Один шаг ручной замены якоря (replace): лучший совместимый кандидат из
 * всего резерва, не из текущих якорей, не удалённый и не дубль.
 */
export function pickAnchorReplacement(
  input: AnchorSource & { current: FlowAnchor[] },
  old: FlowAnchor
): Track | null {
  const world = buildWorld(input)
  const currentIds = new Set(input.current.map((a) => a.track.id))
  const currentKeys = new Set(input.current.map((a) => anchorKey(a.track)))
  const oldBucket = roleBucket(old.role)
  const cost = diversity(input.current.filter(a => a.track.id !== old.track.id).map(a => a.track))
  const list = compatiblePool(world)
    .filter((t) => {
      if (t.id === old.track.id || currentIds.has(t.id)) return false
      if (currentKeys.has(anchorKey(t))) return false
      if (world.removed.has(t.id) || world.removed.has(anchorKey(t))) return false
      return true
    })
    .map((t) => {
      const names = world.artists.get(t.id) ?? []
      return {
        track: t,
        rating: ratingOf(world, t),
        power: Math.max(0, ...names.map((n) => world.artistRank.get(n) ?? 0)),
        reaction: isReaction(world, t),
        main: primaryGroup(world, t) === world.mainGroup
      }
    })
    .sort((a, b) => {
      const delta = cost(a.track) - cost(b.track)
      if (delta) return delta
      if (oldBucket === 'core') {
        if (Number(b.main) !== Number(a.main)) return Number(b.main) - Number(a.main)
        if (Number(b.reaction) !== Number(a.reaction)) return Number(a.reaction) - Number(b.reaction)
        if (Math.abs(b.power - a.power) > 1e-9) return b.power - a.power
      }
      return b.rating - a.rating || tieKey(a.track) - tieKey(b.track)
    })
  return list[0]?.track ?? null
}
