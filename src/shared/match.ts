/**
 * Чистые функции матчинга треков.
 *
 * Раньше в проекте было три копии одной эвристики
 * (`fallback.ts`, `yandexMatch.ts`, `youtubeImport.ts`), и они расходились:
 * одна комбинировала оценки через `Math.max`, другая через `Math.min`, третья
 * вообще не умела работать с неизвестной длительностью. Здесь одна формула,
 * одинаково строгая для всех потребителей, плюс нормализация, которая терпит
 * «Кино»/«kino», «ё»/«е» и хвосты вроде «(Official Video)».
 */

/** Приводит строку к сравнимому виду: нижний регистр, без диакритики и мусора. */
export function foldText(input: string): string {
  return input
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ё/g, 'е')
    .replace(/[×✕✖]/g, 'x')
    .replace(/[’‘`´]/g, "'")
    .replace(/[«»"„“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const TRANSLIT: Record<string, string> = {
  ё: 'e', а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's',
  т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '',
  ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya'
}

/** Транслитерация для сравнения русских названий с латинскими (и наоборот). */
export function translit(input: string): string {
  let out = ''
  for (const ch of input.toLowerCase()) out += TRANSLIT[ch] ?? ch
  return out.replace(/j/g, 'y')
}

/** Пары символов, которые транслитерация делает многозначными. */
function looseForm(input: string): string {
  return translit(foldText(input))
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\bsh(ch)?\b/g, 'sh')
    .replace(/\bkh\b/g, 'h')
    .replace(/\byo\b/g, 'e')
    .replace(/\s+/g, ' ')
    .trim()
}

/** «The»/«A» в начале названия не должны мешать совпадению. */
function stripArticles(text: string): string {
  return text.replace(/^(the|a|an|о|об)\s+/, '')
}

/**
 * Оценка похожести названия 0..1. Сравниваем и сырые строки, и «свободную»
 * форму (латиница, без артиклей), берём лучшее — так «Кино — Группа крови»
 * совпадает с «Kino - Gruppa Krovi», но не с произвольным текстом.
 */
export function titleSimilarity(a: string, b: string): number {
  const fa = stripArticles(foldText(a))
  const fb = stripArticles(foldText(b))
  if (!fa || !fb) return 0
  if (fa === fb) return 1
  const la = stripArticles(looseForm(a))
  const lb = stripArticles(looseForm(b))
  const direct: number = fa === fb ? 1 : ratio(fa, fb)
  const loose: number = la && lb ? (la === lb ? 1 : ratio(la, lb)) : 0
  const contains = hasWordSubset(fa, fb) ? 0.9 : 0
  const looseContains = hasWordSubset(la, lb) ? 0.88 : 0
  return Math.max(direct, loose, contains, looseContains)
}

/**
 * Содержит ли одна строка другую как последовательность целых слов.
 * Обычный `includes` склеивает «Home» с «Homesick Blues»; здесь нужны границы слов.
 */
function hasWordSubset(a: string, b: string): boolean {
  if (!a || !b) return false
  const wa = a.split(' ').filter(Boolean)
  const wb = b.split(' ').filter(Boolean)
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa]
  if (!short.length || short.length === long.length) return false
  for (let i = 0; i <= long.length - short.length; i++) {
    if (short.every((w, j) => long[i + j] === w)) return true
  }
  return false
}

/** коэффициент похожести на основе наибольшей общей подпоследовательности */
function ratio(a: string, b: string): number {
  if (!a || !b) return 0
  const longest = Math.max(a.length, b.length)
  if (longest === 0) return 1
  return 1 - levenshtein(a, b) / longest
}

const lru = new Map<string, number>()
const LRU_LIMIT = 2000

export function levenshtein(a: string, b: string): number {
  const key = `${a}\u0000${b}`
  const cached = lru.get(key)
  if (cached !== undefined) return cached
  const prev: number[] = Array.from({ length: b.length + 1 }, () => 0)
  const curr: number[] = Array.from({ length: b.length + 1 }, () => 0)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]
  }
  const result = prev[b.length]
  lru.set(key, result)
  if (lru.size > LRU_LIMIT) {
    const first = lru.keys().next().value
    if (first !== undefined) lru.delete(first)
  }
  return result
}

/**
 * Убирает из названия хвосты версий/фитов, которые ломают поиск:
 * «(Remastered 2011)», «[Live]», «feat. X». Раньше это было скопировано
 * в fallback.ts и yandexMatch.ts с разными регулярками.
 */
export function cleanTitle(input: string): string {
  const stripped = input
    .replace(/\((?:feat|ft|prod|remaster|live|version)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped || input
}

/** Первый исполнитель из строки вида «A, B feat. C» — для запросов поиска. */
export function firstArtist(artist: string): string {
  return artist.split(/\s*(?:,|&|feat\.|ft\.|\/)\s*/i)[0]?.trim() || artist
}

/** Только текстовые части оценки (без длительности) — общие ворота для провайдеров. */
export function textScore(input: MatchInput, target: MatchTarget): { title: number; artist: number | null } {
  const title = titleSimilarity(input.title, target.title)
  const artist = input.artist && target.artist ? titleSimilarity(input.artist, target.artist) : null
  return { title, artist }
}

export interface MatchInput {
  title: string
  artist?: string
  durationSec?: number | null
}

export interface MatchTarget {
  title: string
  artist?: string
  durationSec?: number | null
}

export interface MatchScore {
  total: number
  title: number
  artist: number
  duration: number
  /** длительность у цели неизвестна — оценка не может быть полной */
  durationUnknown: boolean
}

export interface MatchOptions {
  /** минимальный порог со «строгой» длительностью */
  strict?: number
  /** минимальный порог, если длительность неизвестна (сознательно выше) */
  unknownDuration?: number
  /** допуск по длительности, секунды */
  toleranceSec?: number
  /** порог только по тексту (название+исполнитель), считается при известной длительности */
  textFloor?: number
  /** соотношение весов название vs исполнитель (0..1), по умолчанию 0.7 */
  titleWeight?: number
}

/** Порог, ниже которого название уже точно «не то»: не тратим время на оценку. */
const TITLE_FLOOR = 0.42

const DEFAULTS: Required<MatchOptions> = {
  strict: 0.6,
  // Неизвестная длительность — это не «ничья в полях», а отсутствие данных:
  // допускаем, но требуем заметно более точного названия, иначе под «Home»
  // выигрывает любая песня с похожим словом в заголовке.
  unknownDuration: 0.88,
  toleranceSec: 8,
  // Текстовый порог отдельно от суммарного: провайдеры, которые не доверяют
  // длительности, поднимают его и получают более строгие ворота.
  textFloor: 0,
  titleWeight: 0.7
}

/**
 * Оценка длительности 0..1.
 *
 * Штраф за неизвестную длительность — не «ничья», а отдельный низкий балл:
 * кандидат без длительности не может обойти кандидата с точной, но и не
 * выбрасывается целиком (yt-dlp иногда не отдаёт duration).
 */
export function durationScore(
  inputSec: number | null | undefined,
  targetSec: number | null | undefined,
  toleranceSec = DEFAULTS.toleranceSec
): { value: number; unknown: boolean; comparable: boolean } {
  const have = Number(inputSec) > 0 && Number(targetSec) > 0
  if (!have) return { value: 0.45, unknown: true, comparable: false }
  const diff = Math.abs(Number(targetSec) - Number(inputSec))
  if (diff <= toleranceSec) return { value: 1, unknown: false, comparable: true }
  if (diff <= toleranceSec * 2) return { value: 0.6, unknown: false, comparable: true }
  if (diff <= toleranceSec * 4) return { value: 0.15, unknown: false, comparable: true }
  return { value: 0, unknown: false, comparable: true }
}

/**
 * Комбинированная оценка. Все части опциональны: если у кандидата нет
 * исполнителя — уменьшается знаменатель, а не оценка.
 */
export function scoreMatch(input: MatchInput, target: MatchTarget, options: MatchOptions = {}): MatchScore {
  const cfg = { ...DEFAULTS, ...options }
  const title = titleSimilarity(input.title, target.title)
  const artist = input.artist && target.artist ? titleSimilarity(input.artist, target.artist) : null
  const dur = durationScore(input.durationSec, target.durationSec, cfg.toleranceSec)
  const durationUnknown = dur.unknown
  const duration = dur.value

  // Веса: название — главное, исполнитель уточняет, длительность отсекает
  // чужую песню с тем же названием. Отсутствующие данные не штрафуют, а
  // перенормируют веса: иначе трек без исполнителя не мог бы набрать 1.0.
  //
  // Неизвестная длительность — отдельный случай: штраф уже заложен в
  // `unknownDuration` (он выше `strict`), поэтому в сумме её не учитываем
  // вовсе. Иначе точное название без длительности не могло бы пройти порог.
  const parts: [number, number][] = [[title, cfg.titleWeight]]
  if (!durationUnknown) parts.push([duration, 1 - cfg.titleWeight])
  if (artist !== null) parts.push([artist, 0.15])
  const weightSum = parts.reduce((s, [, w]) => s + w, 0)
  const total = parts.reduce((s, [v, w]) => s + (v * w) / weightSum, 0)

  return { total, title, artist: artist ?? 1, duration, durationUnknown }
}

/** Проходит ли кандидат порог. Неизвестная длительность требует более точного названия. */
export function isMatch(
  input: MatchInput,
  target: MatchTarget,
  options: MatchOptions = {}
): { ok: boolean; score: MatchScore } {
  const cfg = { ...DEFAULTS, ...options }
  const score = scoreMatch(input, target, options)
  if (score.title < TITLE_FLOOR) return { ok: false, score }
  // Длительность не «штрафует», а отсекает: если оба значения известны и
  // расходятся больше чем на 4 допуска — это заведомо другой трек (live,
  // ремикс, другой трек с тем же названием), сколько бы ни совпало название.
  if (!score.durationUnknown && score.duration === 0) return { ok: false, score }
  if (cfg.textFloor > 0 && (score.title + score.artist) / 2 < cfg.textFloor) {
    return { ok: false, score }
  }
  const threshold = score.durationUnknown ? cfg.unknownDuration : cfg.strict
  return { ok: score.total >= threshold, score }
}

/** Сортирует кандидатов по убыванию оценки (стабильно, без мутации входа). */
export function rankMatches<T extends { title: string; artist?: string; durationSec?: number | null }>(
  input: MatchInput,
  candidates: readonly T[],
  options: MatchOptions = {}
): { item: T; score: MatchScore }[] {
  return candidates
    .map((item) => ({ item, score: scoreMatch(input, item, options) }))
    .sort((a, b) => b.score.total - a.score.total)
}

/** Keep performance qualifiers before cleanTitle removes parentheses. */
export function performanceKind(title:string) {
  const x=foldText(title)
  // A song can itself be called "Кавер" or be a classical concerto.
  if (/^(кавер|cover|live|remix|ремикс|концерт)$/.test(x)) return 'studio'
  if (/\blive\b|концертн|[([]концерт(?!\s*(?:№|для))|живое исполнение|лайв/.test(x)) return 'live'
  if (/\bremix\b|ремикс/.test(x)) return 'remix'
  if (/\bcover\b|кавер/.test(x)) return 'cover'
  if (/\bacoustic\b|акустич/.test(x)) return 'acoustic'
  if (/\b(sped ?up|slowed|nightcore|reverb)\b|ускорен|замедлен/.test(x)) return 'speed'
  if (/\bremaster(ed)?\b|ремастер/.test(x)) return 'remaster'
  return 'studio'
}

/** Conservative metadata-only match. A close runner-up is a reason to abstain. */
export function recordingMatch<T extends MatchTarget & {id:string}>(input:MatchInput, targets:T[]) {
  const kind=performanceKind(input.title)
  const ranked=targets.flatMap(target=>{
    if(!input.artist||!target.artist||performanceKind(target.title)!==kind) return []
    const score=scoreMatch(input,target,{toleranceSec:3})
    if(score.durationUnknown||score.duration!==1||score.title<0.96||score.artist<0.94) return []
    if(kind!=='studio' && foldText(input.title)!==foldText(target.title)) return []
    return [{target,score:score.total}]
  }).sort((a,b)=>b.score-a.score)
  if(!ranked.length || ranked.some(x=>x.target.id!==ranked[0].target.id && ranked[0].score-x.score<0.04))return
  return ranked[0].target
}
