import React from 'react'
import { createRoot } from 'react-dom/client'
import App from '../src/renderer/src/App'
import { initStores } from '../src/renderer/src/offline'
import { notify } from '../src/renderer/src/notify'
import css from '../src/renderer/src/styles.css?inline'
const styleEl = document.createElement('style')
styleEl.textContent = css
document.head.appendChild(styleEl)

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(test, label = 'condition') {
  for (let i = 0; i < 160; i++) {
    if (test()) return
    await wait(40)
  }
  throw Error('Timed out: ' + label)
}

const svgCover = (a, b, c, label) =>
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset=".55" stop-color="${b}"/><stop offset="1" stop-color="${c}"/></linearGradient></defs><rect width="400" height="400" fill="url(#g)"/><circle cx="290" cy="115" r="58" fill="#ffffff22"/><path d="M0 285Q100 225 200 275T400 250V400H0Z" fill="#06111b88"/><text x="26" y="350" font-family="Segoe UI" font-size="34" font-weight="700" fill="#f2f8fc">${label}</text></svg>`
  )

// Та же локальная тишина, что и в electron-check. Хватает на весь прогон.
function makeSound() {
  const sound = new Uint8Array(44 + 4800000)
  const dv = new DataView(sound.buffer)
  const str = (i, val) => sound.set(new TextEncoder().encode(val), i)
  str(0, 'RIFF')
  dv.setUint32(4, 4800036, true)
  str(8, 'WAVEfmt ')
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true)
  dv.setUint16(22, 1, true)
  dv.setUint32(24, 8000, true)
  dv.setUint32(28, 16000, true)
  dv.setUint16(32, 2, true)
  dv.setUint16(34, 16, true)
  str(36, 'data')
  dv.setUint32(40, 4800000, true)
  return URL.createObjectURL(new Blob([sound], { type: 'audio/wav' }))
}
const silentURL=makeSound()
const covers = [
  svgCover('#0c2740', '#2b918f', '#e3b17a', 'Глубина'),
  svgCover('#241126', '#bf4b3a', '#f6a45f', 'Закат'),
  svgCover('#0b1c3a', '#4e58b8', '#c5a8ef', 'Север'),
  svgCover('#0a2522', '#4c9b82', '#b6e2c9', 'Берег'),
  svgCover('#1b1631', '#7d3f82', '#e08b9c', 'Ночь')
]

let lastEvent = null
const audioInfo = []
const lib = {
  likes: [],
  history: [],
  stats: { likes: 0, history: 0, updatedAt: Date.now() }
}
let queue = []
let queueIndex = -1

const tracks = [
  {
    id: 'qa:1',
    title: 'Северное сияние над очень длинным названием бухты',
    artist: 'Полярный маяк',
    album: 'Тихие воды',
    albumId: 'qa:album:1',
    artistId: 'qa:artist:1',
    durationSec: 248,
    playable: true,
    provider: 'yandex',
    coverUrl: covers[0]
  },
  {
    id: 'qa:2',
    title: 'Касание',
    artist: 'Luma',
    album: 'Охра',
    durationSec: 252,
    playable: true,
    provider: 'youtube',
    coverUrl: covers[1]
  },
  {
    id: 'qa:3',
    title: 'Высота',
    artist: 'Север',
    album: 'Хребет',
    durationSec: 205,
    playable: true,
    provider: 'soundcloud',
    coverUrl: covers[2]
  },
  {
    id: 'qa:4',
    title: 'Спектр',
    artist: 'Phase 04',
    album: 'Призма',
    durationSec: 308,
    playable: true,
    provider: 'youtube',
    coverUrl: covers[3]
  },
  {
    id: 'qa:5',
    title: 'Тепло без обложки',
    artist: 'Июнь',
    album: 'Солнце',
    durationSec: 197,
    playable: true,
    provider: 'local'
  },
  {
    id: 'qa:6',
    title: 'Битая обложка',
    artist: 'Тест ошибок',
    album: 'Проверка',
    durationSec: 189,
    playable: true,
    provider: 'youtube',
    coverUrl: 'data:image/png;base64,AAAA'
  },
  {
    id: 'qa:7',
    title: 'Долгая дорога домой',
    artist: 'Туман',
    album: 'Берег',
    durationSec: 223,
    playable: true,
    provider: 'yandex',
    coverUrl: covers[4]
  }
]
lib.likes = [tracks[0], tracks[2]]
lib.history = [tracks[1], tracks[3]]
lib.stats = { likes: 2, history: 2, updatedAt: Date.now() }

const sections = [
  { id: 'rec-resume', title: 'Недавно слушали', layout: 'list', items: tracks },
  {
    id: 'rec-mix',
    title: 'Вечерняя подборка',
    subtitle: 'Спокойное и глубокое',
    layout: 'list',
    items: tracks.map((t, i) => ({ ...t, id: 'qa:mix:' + i, title: ['Волны', 'Тишина', 'Горизонт', 'Свет', 'Туман', 'Полночь', 'Рассвет'][i] }))
  }
]

const chart = {
  title: 'Чарт недели',
  subtitle: 'Обновлено сегодня',
  scope: 'ru',
  updatedAt: Date.now(),
  items: tracks.map((t, i) => ({ ...t, id: 'qa:chart:' + i }))
}

const demoSummary = {
  completedPlays: 126,
  period: { from: Date.now() - 30 * 86400000, to: Date.now(), label: 'Июль', days: 30 },
  totalPlays: 151,
  totalSeconds: 64800,
  uniqueTracks: 78,
  uniqueArtists: 34,
  legacyPlays: 0,
  incomplete: false,
  secondsKnown: true,
  firstKnownAt: Date.now() - 400 * 86400000,
  topTracks: tracks.slice(0, 4).map((track, i) => ({ track, plays: 22 - i * 4, seconds: 1800 - i * 160, secondsKnown: true })),
  topArtists: [
    { name: 'Полярный маяк', plays: 31, seconds: 6400, secondsKnown: true },
    { name: 'Luma', plays: 24, seconds: 5100, secondsKnown: true },
    { name: 'Север', plays: 18, seconds: 3900, secondsKnown: true }
  ],
  timeline: Array.from({ length: 30 }, (_, i) => ({
    date: new Date(Date.now() - (29 - i) * 86400000).toISOString().slice(0, 10),
    plays: 2 + Math.round(7 * Math.abs(Math.sin(i * 0.7))),
    seconds: 720 + i * 20
  })),
  yearAgo: null,
  fadedArtists: [],
  fadedReliableDays: 0,
  fadedInsufficient: true
}

const flowAnchors = [
  { role: 'core', track: tracks[0], pinned: true },
  { role: 'recent', track: tracks[1], pinned: false },
  { role: 'session', track: tracks[2], pinned: false },
  { role: 'adjacent', track: tracks[3], pinned: false },
  { role: 'adjacent', track: tracks[5], pinned: false }
]

const state = {
  youtube: { ready: true, ytdlp: '2026.01', python: null, engine: 'bundled' },
  yandex: { hasToken: true, valid: true, login: 'demo@example.invalid', hasPlus: true, active: true, lossless: 'available', uid: 1, error: null },
  primary: 'yandex'
}

let miniListener = () => {}
let closeRequestListener = () => {}
let tasteArtists = Array.from({ length: 25 }, (_, i) => ({
  name: `Артист ${i + 1}`,
  key: `артист ${i + 1}`,
  score: Math.round((12 - i * 0.5) * 10) / 10,
  manual: i < 2,
  blocked: false
}))
const base = {
  imageProxy:async url=>{
    if(!covers.includes(url))return null
    const canvas=document.createElement('canvas')
    canvas.width=canvas.height=64
    const context=canvas.getContext('2d')
    const img=new Image()
    img.src=url
    await img.decode()
    context.drawImage(img,0,0,64,64)
    const blob=await new Promise(resolve=>canvas.toBlob(resolve))
    return new Uint8Array(await blob.arrayBuffer())
  },
  setMini: async (on) => { miniListener(on); return on },
  closeRequestForQa: () => closeRequestListener(),
  lyricsHas: async () => true,
  state: async () => state,
  homePreview: async () => sections.slice(0,1),
  home: async () => sections,
  refreshHome: async () => sections,
  topChart: async () => chart,
  library: async () => lib,
  albumPage: async () => ({ kind:'album',coverUrl:covers[1],subtitle:'Полярный маяк', id: 'qa:album', title: 'Тихие воды', artist: 'Полярный маяк', tracks, total: tracks.length }),
  artistPage: async () => ({ kind:'artist',title:'Полярный маяк и Северное сияние над бухтой',subtitle:'Артист · 7 треков',coverUrl:covers[2], id: 'qa:artist', name: 'Полярный маяк', stats: {}, tracks, albums: [] }),
  playlistPage: async () => ({ id: 'qa:pl', title: 'Ночная дорога', description: 'Сборник для поздних поездок', artist: 'Undertow', tracks: tracks.slice(0, 5), total: 5 }),
  albumsList: async () => [{ id: 'qa:album:1', title: 'Тихие воды', artist: 'Полярный маяк', year: '2025', coverUrl: covers[0], tracks, savedAt: Date.now() }],
  hiddenSections: async () => [],
  hideSection: async () => [],
  clearHiddenSections: async () => undefined,
  enrichLibrary: async () => lib,
  genreForArtist: async () => [
    { id: 'alternative', name: 'альтернативный рок' },
    { id: 'independent', name: 'независимая электроника' }
  ],
  releases: async () => ({ items: tracks.slice(0, 4).map((t, i) => ({ id: 'rel' + i, type: i % 2 ? 'single' : 'album', date: '2026-03-15', title: t.title, artist: t.artist, coverUrl: t.coverUrl, track: t })), updatedAt: Date.now(), artists: 2 }),
  playlists: async () => [
    { id: 'qa:pl', title: 'Ночная дорога', count: 5, coverUrl: covers[2] },
    { id: 'qa:pl2', title: 'Тихие воды', count: 4, coverUrl: covers[0] },
    { id: 'qa:pl3', title: 'Без обложки', count: 3 }
  ],
  playlist: async () => ({ id: 'qa:pl', count:5, title: 'Ночная дорога', description: 'Сборник для поздних поездок', tracks: tracks.slice(0, 5), createdAt: Date.now(), updatedAt: Date.now() }),
  playlistList: async () => [{ id: 'qa:pl', title: 'Ночная дорога', description: 'Сборник для поздних поездок', tracks: tracks.slice(0, 5), count: 5, coverUrl: covers[2] }],
  musicMap: async () => ({ nodes: [], edges: [] }),
  versions: async () => ['Ремикс', 'Кавер', 'Live', 'Ремикс', 'Live', 'Кавер'].map((label, i) => {
    const track = tracks[(i + 1) % tracks.length]
    return { track, label, videoId: 'v' + i, title: track.title, channel: track.artist, durationSec: track.durationSec }
  }),
  memorySummary: async (period) => period.month === '2023-02'
    ? { ...demoSummary, totalPlays: 0, completedPlays: 0, totalSeconds: 0, uniqueTracks: 0, uniqueArtists: 0, topArtists: [], topTracks: [], timeline: [] }
    : demoSummary,
  memoryTrack: async () => ({ ...demoSummary.topTracks[0], timeline: demoSummary.timeline.slice(0, 6).map((p) => ({ month: p.date.slice(0, 7), plays: p.plays, seconds: p.seconds })) }),
  memoryArtist: async () => ({ ...demoSummary.topArtists[0], timeline: demoSummary.timeline.slice(0, 6).map((p) => ({ month: p.date.slice(0, 7), plays: p.plays, seconds: p.seconds })) }),
  flowInfo: async () => ({ active: true, anchors: flowAnchors, mode: 'auto' }),
  flowTimeline: async () => [],
  flowLast: async () => null,
  flowStations: async () => [],
  flowDiscoveries: async () => [],
  flowTracks: async () => [],
  flowStart: async () => ({ title: 'Пробный поток', tracks }),
  flowAnchor: async () => ({ active: true, anchors: flowAnchors, mode: 'auto' }),
  flowSeed: async () => ({ active: true, anchors: flowAnchors, mode: 'auto' }),
  presenceGet: async () => ({ enabled: false, connected: false }),
  presenceSet: async () => ({ enabled: false, connected: false }),
  lyrics: async () => ({ synced: true, lines: [
    'От причала до северной кромки', 'По воде расходятся круги',
    'Старый катер у линии берега', 'Зажигает бортовые огни',
    'Тёмный мыс укрывается дымкой', 'На песке остаются следы',
    'Мы пройдём по прибрежной тропинке', 'До последней вечерней звезды'
  ].map((text, i) => ({ t: i * 30, text })) }),
  queueGet: async () => null,
  queueSave: async () => undefined,
  resolve: async (id) => {
    const t = tracks.find((x) => x.id === id || id.endsWith(x.id)) || tracks[Number(id.split(':').at(-1))] || tracks[0]
    return { url: silentURL, mime: 'audio/wav', actualTrack: t }
  },
  prewarm: async () => undefined,
  searchAll: async (q) =>
    q
      ? {
          tracks: tracks.map((t, i) => ({ ...t, id: 'qa:res:' + i })),
          playlists: [
            { id: 'qa:pl', title: 'Ночная дорога', description: 'Сборник для поздних поездок', coverUrl: covers[2], count: 5, tracks: tracks.slice(0, 5) }
          ],
          artists: [{ id: 'qa:artist:1', name: 'Полярный маяк', coverUrl: covers[0], tracks: tracks.slice(0, 3) }],
          albums: [{ id: 'qa:album:1', title: 'Тихие воды', artist: 'Полярный маяк', year: '2025', coverUrl: covers[0], tracks: tracks.slice(0, 4) }]
        }
      : { tracks: [], playlists: [], artists: [], albums: [] },
  searchMore: async () => ({ tracks: [], playlists: [], artists: [], albums: [] }),
  searchYoutube: async () => [],
  soundcloudSearch: async () => [],
  searchYandex: async () => ({ tracks: [], playlists: [], artists: [], albums: [] }),
  searchHistory: async () => ['северное сияние'],
  searchSuggest: async () => [],
  flowTasteList: async () => tasteArtists,
  flowTasteSet: async (name, value) => {
    await wait(300)
    const key = String(name).trim().toLowerCase()
    tasteArtists = tasteArtists.map((a) => {
      if (a.key !== key) return a
      if (value === 'block') return { ...a, blocked: true, manual: true, score: -10 }
      if (value === 'reset') return { ...a, blocked: false, manual: false, score: 0 }
      return { ...a, manual: value !== 0, blocked: false, score: Number(value) * 3 }
    })
    return tasteArtists
  },
  flowResetTaste: async () => {
    tasteArtists = []
    return { active: false, anchors: [], mode: 'auto' }
  },
  defaultOutput: async () => ({ id: '', name: 'Системный вывод' }),
  audioDefaultOutput: async () => ({ id: '', name: 'Системный вывод' }),
  outputDevices: async () => [],
  offlineList: async () => ({ items: [], bytes: 0 }),
  downloadsList: async () => ({ items: [] }),
  onOfflineProgress: () => () => {},
  onDownloadsState: () => () => {},
  playlistAdd: async () => [],
  songCardFind: async () => ({ variants: [], suggestion: null }),
  songCardPreferred: async () => null,
  songCard: async (t) => ({
    songId: 'song-qa-1',
    title: t?.title || tracks[0].title,
    artist: t?.artist || tracks[0].artist,
    versionKind: 'studio',
    versionLabel: 'Студийная версия',
    sharedStats: true,
    preferredTrackId: null,
    preferredVersionId: null,
    stats: { plays: 18, seconds: 4200, secondsKnown: true, legacyPlays: 0, likes: 1, firstPlayedAt: Date.now() - 9000000, lastPlayedAt: Date.now() },
    variants: tracks.slice(0, 3).map((tr, i) => ({
      id: 'v' + i,
      track: tr,
      source: tr.provider === 'yandex' ? 'yandex' : tr.provider === 'soundcloud' ? 'soundcloud' : tr.provider === 'local' ? 'local' : 'youtube',
      versionKind: i === 1 ? 'live' : 'studio',
      versionLabel: i === 1 ? 'Концертная запись' : 'Студийная версия',
      versionId: 'vid' + i,
      available: true,
      preferred: false,
      liked: i === 0,
      current: i === 0
    })),
    suggestion: null
  }),
  songCardShared: async () => [],
  onCloseRequest: (listener) => { closeRequestListener = listener; return () => {} },
  onPlayerCommand: () => () => {},
  onLink: () => () => {},
  onMiniChange: (listener) => { miniListener = listener; return () => { miniListener = () => {} } },
  onUpdateState: () => () => {},
  onDefaultOutput: () => () => {},
  onDurations: () => () => {},
  onAudioInfo: () => () => {},
  onQueue: () => () => {},
  onDownloadState: () => () => {},
  onOffline: () => () => {}
}

const flowEvents = [], memoryEvents = [], outcomes = [], corrections = [], interruptions = [], flowListeners = new Set()
let flowRevision=1
let bookmark, personalQueue, personalIndex
let pilotDemo, submittedRatings
let failNextTune = false
const moodRevisions = []
if (__FLOW_ONLY__) {
  tracks.forEach(t=>{ t.provider='youtube' })
  tracks[0].year='2024'
  const directions = ['инди','электроника','джаз','Полярный маяк','рок','поп'].map((label,i)=>({label,id:'dir'+i}))
  let course, adjustment, turns=0, mood='any'
  const evidence = {
    calm: {measured:3, related:2, metadata:0},
    energetic: {measured:0, related:4, metadata:0},
    atmosphere: {measured:0, related:0, metadata:0}
  }
  Object.assign(base,{
    onFlowChanged:handler=>{flowListeners.add(handler);return ()=>flowListeners.delete(handler)},
    flowInfo:async()=>({active:true,anchors:flowAnchors,mode:'auto',directions,course,adjustment,
      upcomingMood:evidence[mood] && {mood,total:6,...evidence[mood]},
      update:{epoch:1,sessionId:'demo',revision:flowRevision},automatic:pilotDemo?.starts ?? flowEvents.length,
      pilot:pilotDemo}),
    flowRate:async(first,overall)=>{
      submittedRatings=[first,overall]
      pilotDemo.recorded=true
      return base.flowInfo()
    },
    flowTune:async(tuning,reset)=>{
      if(failNextTune) {await wait(100);failNextTune=false;throw new Error('test IPC failure')}
      mood=tuning.mood
      if(reset) {course=undefined;adjustment=undefined}
    },
    flowRecover:async ids=>({ids}),
    flowCanStart:async()=>true,
    flowFeedback:async(action,t,seconds,reason)=>{
      corrections.push({action,id:t.id,seconds,reason})
      adjustment=action==='less'?{kind:reason,remaining:6}:undefined
      return {tracks:action==='undo'?[t]:[]}
    },
    flowRevise:async(id,action,target)=>{
      if(action==='tune') moodRevisions.push(mood)
      if(action==='adapt') return {tracks:personalQueue.slice(personalIndex+1)}
      if(action==='vibe') adjustment=adjustment?undefined:{kind:'vibe',remaining:6}
      if(action==='turn') course=directions[++turns]
      if(action==='focus') course=directions.find(d=>d.id===target)
      return {tracks:tracks.filter(t=>t.id!==id).reverse(),label:course?.label}
    },
    flowLast:async()=>({available:false}),
    flowQueue:async(q,i)=>{personalQueue=q;personalIndex=i},
    flowPoint:async p=>{bookmark=p},
    flowResume:async()=>({queue:personalQueue,index:personalIndex,point:bookmark}),
    flowPlayed:async t=>{flowEvents.push(t)},
    flowListen:async (...args)=>{(args[0]==='interrupted'?interruptions:outcomes).push(args)},
    flowOrder:async ids=>ids,
    flowTimeline:async()=>flowEvents.map((track,i)=>({track,playedAt:Date.now()+i})),
    flowRoute:async()=>({library:true}),
    memoryStart:async play=>{memoryEvents.push(play)}
  })
}
if (__HOME_ONLY__) {
  const dates = [0,0,1,1,1,3,6,9,23,45,75,0,1]
  const items = dates.map((age,i)=>{
    const t=tracks[i%tracks.length]
    const date=new Date()
    date.setDate(date.getDate()-age)
    return {id:'yt-album:MPREb'+i,albumId:'MPREb'+i,type:['single','album','ep'][i%3],
      date:[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-'),
      artist:t.artist,title:t.title,coverUrl:t.coverUrl,unheard:i%2===0,suggested:i>10}
  })
  base.releases=async()=>({items,artists:12,updatedAt:Date.now()})
}
const proxy = new Proxy(base, {
  get(target, prop) {
    if (prop in target) return target[prop]
    if (typeof prop === 'string' && /^on[A-Z]/.test(prop)) return () => () => {}
    return async () => {
      if (/List|Albums|Playlists|Search|History|Devices|Stations/.test(String(prop))) return []
      return null
    }
  }
})
window.undertow = proxy
initStores()

const root = createRoot(document.getElementById('root'))
root.render(<App />)

async function shot(name, width = 1440, height = 900, delay = 380) {
  console.log(`QA_SHOT:${name}:${width}:${height}:${delay}`)
  await until(() => window.__qaShotReady === true, 'shot ' + name)
  window.__qaShotReady = false
  await wait(80)
}

// Для нативного <select> нужен реальный щелчок через Electron.
function clickCenter(element) {
  const box = element.getBoundingClientRect()
  console.log(`QA_CLICK:${Math.round(box.left + box.width / 2)}:${Math.round(box.top + box.height / 2)}`)
}

function assertAligned(selector, label) {
  const boxes = Array.from(document.querySelectorAll(selector), el => el.getBoundingClientRect())
  assert(boxes.length >= 2 && boxes.every(box => box.height === boxes[0].height && Math.abs(box.top - boxes[0].top) < 1), label)
}

const qaChecks = []
const reportSamples = []
const contrastRows = []
let currentPage = 'home'

function assert(cond, msg) {
  if (!cond) throw Error('ASSERT: ' + msg)
  qaChecks.push(msg)
  console.log('ok ' + msg)
}

/* ------------------------- дизайн-система: измерения ------------------------- */

const STYLE_KEYS = [
  'color', 'backgroundColor', 'backgroundImage', 'borderTopColor', 'borderTopWidth', 'borderTopStyle',
  'borderRadius', 'height', 'width', 'boxShadow', 'opacity', 'fontFamily', 'fontSize', 'fontWeight',
  'letterSpacing', 'lineHeight', 'backdropFilter', 'textOverflow', 'overflowX'
]

const parseColor = (str) => {
  if (!str) return null
  let m = str.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)$/i)
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] }
  m = str.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/i)
  if (m) return { r: +m[1] * 255, g: +m[2] * 255, b: +m[3] * 255, a: m[4] === undefined ? 1 : +m[4] }
  if (str === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  return null
}
const overColor = (top, bottom) => {
  const a = top.a + bottom.a * (1 - top.a)
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 }
  return {
    r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
    g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
    b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
    a
  }
}
const fmtColor = (c) => c ? `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${c.a.toFixed(2)})` : 'n/a'
const effectiveBg = (el) => {
  const chain = []
  for (let n = el; n; n = n.parentElement) chain.unshift(n)
  let bg = { r: 8, g: 15, b: 22, a: 1 }
  for (const n of chain) {
    const c = parseColor(getComputedStyle(n).backgroundColor)
    if (c && c.a > 0) bg = overColor(c, bg)
  }
  return bg
}
const luminance = (c) => {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
}
const contrastRatio = (a, b) => {
  const l1 = luminance(a), l2 = luminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function rec(role, selector, label, root = document) {
  const el = root.querySelector ? root.querySelector(selector) : null
  if (!el) {
    reportSamples.push({ role, selector, label, page: currentPage, missing: true })
    return null
  }
  const cs = getComputedStyle(el)
  const r = el.getBoundingClientRect()
  const entry = {
    role, selector, label, page: currentPage,
    text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48),
    rect: { w: Math.round(r.width), h: Math.round(r.height) },
    styles: {}
  }
  for (const k of STYLE_KEYS) entry.styles[k] = cs[k]
  reportSamples.push(entry)
  return el
}

function roleEntries(role) {
  return reportSamples.filter((s) => s.role === role && !s.missing)
}
const roleFailures=[]
function assertRole(role, props, opts = {}) {
  const verify=(condition,msg)=>{if(!condition){roleFailures.push(msg);console.log('Mismatch',msg)}else assert(condition,msg)}
  const arr = roleEntries(role)
  const min = opts.min ?? 2
  verify(arr.length >= min, `QA-роль ${role}: замерено ${arr.length} ≥ ${min} (${arr.map((e) => e.label).join(', ')})`)
  for (const prop of props) {
    const norm = opts.normalize?.[prop] || ((v) => v)
    const vals = arr.map((e) => norm(e.styles[prop]))
    const uniq = [...new Set(vals)]
    verify(uniq.length === 1, `QA-роль ${role}: ${prop} совпадает [${uniq.map(String).join(' | ')}] (${arr.map((e, i) => `${e.label}=${vals[i]}`).join(', ')})`)
  }
  if (opts.expected) {
    for (const [prop, expected] of Object.entries(opts.expected)) {
      for (const e of arr) {
        const actual = e.styles[prop]
        const ok = typeof expected === 'function' ? expected(actual, e) : actual === expected
        verify(ok, `QA-роль ${role}: ${e.label} ${prop}=${actual}${typeof expected === 'string' ? ` (ожидалось ${expected})` : ''}`)
      }
    }
  }
}

function contrastCheck(selector, label, min = 4.5) {
  const el = document.querySelector(selector)
  assert(Boolean(el), `QA-контраст: элемент ${selector} (${label}) найден`)
  if (!el) return
  const cs = getComputedStyle(el)
  const bg = effectiveBg(el)
  const fgRaw = parseColor(cs.color)
  const fg = fgRaw ? overColor(fgRaw, bg) : { r: 242, g: 248, b: 252, a: 1 }
  const ratio = contrastRatio(fg, bg)
  contrastRows.push({ page: currentPage, label, selector, ratio, fg: cs.color, bg: fmtColor(bg), min })
  assert(ratio >= min, `QA-контраст ${label}: ${ratio.toFixed(2)}:1 ≥ ${min}:1 (${selector})`)
}

function assertInViewport(selector, label) {
  const el = document.querySelector(selector)
  assert(Boolean(el), `QA-границы: ${label} найден (${selector})`)
  if (!el) return
  const r = el.getBoundingClientRect()
  assert(r.width > 0 && r.height > 0 && r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1,
    `QA-границы ${label}: панель целиком в окне (${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)})`)
}

function overflowOffenders(scroller) {
  const box = scroller.getBoundingClientRect()
  const out = []
  for (const el of scroller.querySelectorAll('*')) {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) continue
    if (r.right > box.right + 1.5 || r.left < box.left - 1.5) {
      const cs = getComputedStyle(el)
      if (cs.position === 'fixed' || cs.visibility === 'hidden' || cs.opacity === '0') continue
      let clipped = false
      for (let p = el.parentElement; p && p !== scroller; p = p.parentElement) {
        const pcs = getComputedStyle(p)
        if (/(hidden|clip|auto|scroll)/.test(pcs.overflowX)) { clipped = true; break }
      }
      if (clipped) continue
      out.push(`${el.tagName.toLowerCase()}.${(el.className || '').toString().split(' ').filter(Boolean).slice(0, 2).join('.')}[${Math.round(r.left)}..${Math.round(r.right)}]`)
    }
  }
  return out.slice(0, 6)
}
function assertFits(label) {
  const scroller = document.querySelector('.scroll')
  if (scroller) {
    const bad = scroller.scrollWidth > scroller.clientWidth + 1 ? overflowOffenders(scroller).join(' ') : ''
    assert(scroller.scrollWidth <= scroller.clientWidth + 1,
      `QA-переполнение ${label}: контент без горизонтальной прокрутки (${scroller.scrollWidth} ≤ ${scroller.clientWidth}) ${bad}`)
  }
  assert(document.documentElement.scrollWidth <= innerWidth + 1,
    `QA-переполнение ${label}: окно без горизонтальной прокрутки (${document.documentElement.scrollWidth} ≤ ${innerWidth})`)
}

function assertNotCovered(selector, label) {
  const el = document.querySelector(selector)
  assert(Boolean(el), `QA-перекрытие: ${label} найден (${selector})`)
  if (!el) return
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0 || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return
  const x = Math.min(innerWidth - 1, Math.max(1, r.left + r.width / 2))
  const y = Math.min(innerHeight - 1, Math.max(1, r.top + r.height / 2))
  const hit = document.elementFromPoint(x, y)
  assert(Boolean(hit && (hit === el || el.contains(hit) || hit.contains(el))),
    `QA-перекрытие ${label}: центр элемента доступен (${selector})`)
}

/* Перекрытия и доступность реальных кнопок: прямоугольники + elementFromPoint в центре и у краёв. */
function rectBox(el) {
  const r = el.getBoundingClientRect()
  return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }
}
function assertSeparated(aSel, bSel, label) {
  const a = document.querySelector(aSel)
  const b = document.querySelector(bSel)
  assert(Boolean(a && b), `QA-перекрытие ${label}: оба элемента найдены (${aSel} / ${bSel})`)
  if (!a || !b) return
  const ra = rectBox(a)
  const rb = rectBox(b)
  const ox = Math.min(ra.r, rb.r) - Math.max(ra.l, rb.l)
  const oy = Math.min(ra.b, rb.b) - Math.max(ra.t, rb.t)
  assert(!(ox > 0.5 && oy > 0.5),
    `QA-перекрытие ${label}: ${aSel} и ${bSel} не пересекаются (${Math.round(ox)}×${Math.round(oy)})`)
}
function assertHitPoints(selector, label) {
  const els = [...document.querySelectorAll(selector)]
  assert(els.length > 0, `QA-доступность ${label}: найдены кнопки (${selector}: ${els.length})`)
  if (!els.length) return
  for (const el of els) {
    const r = rectBox(el)
    if (r.w <= 0 || r.h <= 0) continue
    const points = [
      [r.l + 3, r.t + r.h / 2],
      [r.l + r.w / 2, r.t + r.h / 2],
      [r.r - 3, r.t + r.h / 2]
    ]
    for (const [x, y] of points) {
      if (x < 0 || y < 0 || x > innerWidth - 1 || y > innerHeight - 1) continue
      const hit = document.elementFromPoint(x, y)
      const ok = Boolean(hit && (hit === el || el.contains(hit) || hit.contains(el)))
      if (!ok) {
        const who = hit ? `${hit.tagName.toLowerCase()}.${(hit.className || '').toString().split(' ').filter(Boolean).slice(0, 3).join('.')}` : 'null'
        throw Error(`ASSERT: QA-доступность ${label}: точка (${Math.round(x)},${Math.round(y)}) кнопки ${selector} перехвачена ${who}`)
      }
    }
  }
  qaChecks.push(`QA-доступность ${label}: ${selector} проверены в центре и у краёв (${els.length} шт.)`)
}
function assertNoClippedText(selector, label) {
  const els = [...document.querySelectorAll(selector)].filter((e) => e.getBoundingClientRect().width > 0)
  assert(els.length > 0, `QA-текст ${label}: найден (${selector})`)
  for (const el of els) {
    const cs = getComputedStyle(el)
    if (!/(hidden|clip)/.test(cs.overflowX + ' ' + cs.overflowY)) continue
    assert(el.scrollWidth <= el.clientWidth + 1,
      `QA-текст ${label}: «${(el.textContent || '').trim().slice(0, 24)}» не обрезан (${el.scrollWidth} ≤ ${el.clientWidth})`)
  }
}
async function sizeTo(w, h) {
  console.log(`QA_SIZE:${w}:${h}`)
  await until(() => window.__qaSizeReady === true, 'size ' + w)
  window.__qaSizeReady = false
  await wait(120)
}

/* Аудит плеера на ширине: транспорт, инструменты, очередь, HQ, like, громкость. */
async function auditPlayer(label) {
  const footer = document.querySelector('.player')
  assert(Boolean(footer), `QA-плеер ${label}: панель найдена`)
  const fr = rectBox(footer)
  assert(fr.b <= innerHeight + 1 && fr.r <= innerWidth + 1,
    `QA-плеер ${label}: панель в окне (${Math.round(fr.w)}×${Math.round(fr.h)} @ ${Math.round(fr.l)},${Math.round(fr.t)}, окно ${innerWidth}×${innerHeight}; root ${document.getElementById('root').getBoundingClientRect().width}; grid ${getComputedStyle(footer).gridTemplateColumns}; body ${document.body.getBoundingClientRect().width})`)
  assertSeparated('.transport-row .repeat-btn', '.player-tools', `${label}: повтор / инструменты`)
  assertSeparated('.transport .tbtn.main', '.player-tools', `${label}: play / инструменты`)
  assertSeparated('.transport', '.now', `${label}: транспорт / инфо`)
  assertSeparated('.player-tools', '.volume', `${label}: инструменты / громкость`)
  assertHitPoints('.transport-row .tbtn', `${label}: транспорт`)
  assertHitPoints('.player-tools .tool-btn', `${label}: инструменты`)
  assertHitPoints('.now-actions .tbtn', `${label}: like/save`)
  assertHitPoints('.volume .icon-btn', `${label}: громкость`)
  assertHitPoints('.volume .vol-bar', `${label}: слайдер громкости`)
  assertNoClippedText('.player-tools .tool-btn', `${label}: подписи инструментов`)
  for (const sel of ['.transport-row .tbtn.main', '.player-tools', '.volume .vol-bar', '.now-title']) {
    const el = document.querySelector(sel)
    if (!el) continue
    const r = rectBox(el)
    assert(r.l >= -1 && r.r <= innerWidth + 1, `QA-плеер ${label}: ${sel} не выходит за окно (${Math.round(r.l)}..${Math.round(r.r)})`)
  }
}

async function scrollToEl(selector) {
  const el = document.querySelector(selector)
  if (el) el.scrollIntoView({ block: 'start', inline: 'nearest' })
  await wait(320)
}
async function scrollTop(selector = '.scroll') {
  const el = document.querySelector(selector)
  if (el) el.scrollTop = 0
  await wait(220)
}

function normalizeFamily(v) {
  return /Onest/.test(v) ? 'Onest' : v
}

async function emitReport() {
  const lines = []
  lines.push('# Undertow — проверка дизайн-системы «Бездна»')
  lines.push('')
  lines.push(`- Сборка: QA-стенд \`scripts/redesign-qa.jsx\` (реальные React-компоненты, синтетические данные, temp-профиль).`)
  lines.push(`- Окна: от 1000×660 до 1920×1080, мини-плеер 460×300.`)
  lines.push(`- Проверок assert: ${qaChecks.length}; ролей с замерами: ${new Set(reportSamples.filter((s) => !s.missing).map((s) => s.role)).size}.`)
  lines.push('')
  lines.push('## Замеры однотипных контролов (getComputedStyle)')
  lines.push('')
  lines.push('| Роль | Страница | Селектор | Пример | Высота | Радиус | Фон | Текст | Шрифт | Границы | Тень |')
  lines.push('|---|---|---|---|---:|---|---|---|---|---|---|')
  const seen = new Set()
  for (const s of reportSamples) {
    if (s.missing) continue
    const key = s.role + '|' + s.selector + '|' + s.label
    if (seen.has(key)) continue
    seen.add(key)
    const st = s.styles
    const bg = st.backgroundImage && st.backgroundImage !== 'none' ? `${st.backgroundColor} + gradient` : st.backgroundColor
    const border = `${st.borderTopWidth} ${st.borderTopStyle} ${st.borderTopColor}`
    const shadow = st.boxShadow === 'none' ? 'none' : st.boxShadow.replace(/\s+/g, ' ')
    lines.push(`| ${s.role} | ${s.page} | \`${s.selector}\` | ${s.label} | ${st.height} | ${st.borderRadius} | ${bg} | ${st.color} | ${st.fontSize}/${st.fontWeight} ${normalizeFamily(st.fontFamily)} | ${border} | ${shadow} |`)
  }
  const missing = reportSamples.filter((s) => s.missing)
  if (missing.length) {
    lines.push('')
    lines.push('Не найдены (необязательные/скрытые на момент замера): ' + [...new Set(missing.map((m) => `${m.role}:${m.selector}`))].join(', '))
  }
  lines.push('')
  lines.push('## Контраст текста (WCAG)')
  lines.push('')
  lines.push('| Страница | Элемент | Селектор | Контраст | Порог | Цвет | Фон |')
  lines.push('|---|---|---|---:|---:|---|---|')
  for (const c of contrastRows) {
    lines.push(`| ${c.page} | ${c.label} | \`${c.selector}\` | ${c.ratio.toFixed(2)}:1 | ${c.min}:1 | ${c.fg} | ${c.bg} |`)
  }
  lines.push('')
  lines.push('## Выполненные проверки')
  lines.push('')
  for (const msg of qaChecks) lines.push('- ' + msg)
  lines.push('')
  const md = lines.join('\n')
  const bytes = new TextEncoder().encode(md)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  const b64 = btoa(bin)
  for (let i = 0; i < b64.length; i += 2400) console.log('QA_REPORT:' + b64.slice(i, i + 2400))
}
const PAGE_NAMES = ['home', 'releases', 'flow', 'memory', 'search', 'library', 'saved', 'playlists', 'settings', 'sound']
const NAV = (i) => {
  currentPage = PAGE_NAMES[i] || 'nav' + i
  const item=document.querySelector('[data-route="'+currentPage+'"]')
  if(!item) throw Error('NAV: '+currentPage)
  item.click()
}
const CTA_BACK = '\u0412\u0435\u0440\u043d\u0443\u0442\u044c\u0441\u044f \u0432'
const CTA_PICK = '\u0412\u043a\u043b\u044e\u0447\u0438\u0442\u044c \u043f\u043e\u0434\u0431\u043e\u0440\u043a\u0443'

async function flowCheck() {
  await until(()=>document.querySelector('.home-hero') && !document.querySelector('.splash'),'home')
  assert(document.querySelectorAll('.home-hero button').length===1,'one home flow action')
  await shot('home',1440,900)
  document.querySelector('.home-hero-cta').click()
  await until(()=>document.querySelector('.flow-main-play'),'flow')
  await shot('idle',1440,900)
  assert(!flowEvents.length,'Navigation does not start audio')
  document.querySelector('.flow-main-play').click()
  await until(()=>flowEvents.length===1 && document.querySelector('.water-art'),'first song')
  await shot('playing',1440,900)
  assert(parseFloat(getComputedStyle(document.querySelector('.water-meta h1')).fontSize)>=25,'larger flow heading')
  assert(document.querySelectorAll('.water-mood').length===4 &&
    document.querySelectorAll('.water-mood[aria-pressed=true]').length===1,'four distinct mood choices')
  await shot('wide',1920,1080)
  assertFits('Flow 1920x1080')
  await shot('narrow',1000,660)
  assertFits('Flow 1000x660')
  assert(document.querySelector('.water-byline span')?.textContent==='2024','Flow shows release year')
  const moodButton = document.querySelector('.water-mood[data-mood=calm]')
  const moodText = () => document.querySelector('#flow-mood-note')?.textContent ?? ''
  moodButton.click()
  await until(()=>moodButton.getAttribute('aria-pressed')==='true' && moodText().includes('3 из 6 по звучанию'),'mood selected')
  assert(moodText().includes('2 из 6 по похожим трекам') && moodRevisions.at(-1)==='calm',
    'measurements and indirect matches are distinct')
  await shot('mood',1000,660,800)
  assert(document.querySelector('#flow-mood-note').getBoundingClientRect().bottom <
    document.querySelector('.player').getBoundingClientRect().top,'evidence clears the player')
  const dates=document.querySelector('.water-dates select')
  dates.value='fresh'
  dates.dispatchEvent(new Event('change', {bubbles:true}))
  await until(()=>JSON.parse(localStorage.getItem('undertow.flowTuning')).freshness==='fresh','release preference saved')
  assert(flowEvents.length===1 && !outcomes.length,'quick preferences keep the playhead')
  document.querySelector('.water-skip').click()
  await until(()=>document.querySelector('.water-reasons:popover-open'),'reasons opened')
  await shot('corrections',1000,660)
  const reasons = document.querySelector('.water-reasons')
  const bounds = reasons.getBoundingClientRect()
  assert(bounds.top>=0 && bounds.bottom<=document.querySelector('.player').getBoundingClientRect().top &&
    bounds.left>=0 && bounds.right<=innerWidth &&
    reasons.querySelectorAll('button').length===5,'all five corrections are reachable')
  reasons.hidePopover()
  const lock = document.querySelector('.water-feedback [aria-pressed]')
  lock.click()
  await until(()=>lock.getAttribute('aria-pressed')==='true','mood held')
  await shot('vibe',1440,900)
  await shot('held-narrow',1000,660)
  assert(flowEvents.length===1 && !outcomes.length,'hold keeps playback')
  lock.click()
  await until(()=>lock.getAttribute('aria-pressed')==='false','mood released')
  const box=document.querySelector('.player').getBoundingClientRect()
  const x=box.left+box.width*.42
  document.querySelector('.player-seek').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:x}))
  window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,clientX:x}))
  await wait(300)
  NAV(0)
  await until(()=>document.querySelectorAll('.home-shelf-card').length>=3,'manual options')
  for(const i of [1,2]) {
    document.querySelectorAll('.home-shelf-card')[i].click()
    await until(()=>memoryEvents.length===i+1,'manual '+i)
    assert(!document.querySelector('.close-card'),'no stop dialog')
  }
  const point=bookmark
  assert(point.position>90 && point.listened<30,'seek is separate from listening '+JSON.stringify(point))
  await shot('manual',1000,660)
  document.querySelector('.home-hero-cta').click()
  await until(()=>document.querySelector('.water-meta h2'),'interrupted track')
  assert(document.querySelector('.water-meta h2').textContent===flowEvents[0].title,'flow retains its own title')
  const savedTime = Math.floor(point.position / 60) + ':' + String(Math.floor(point.position % 60)).padStart(2,'0')
  assert(document.querySelector('.water-reason').textContent.includes(savedTime),'shows saved playback position')
  assert(document.querySelector('.flow-main-play').textContent.trim()==='', 'ordinary play icon')
  assert(document.querySelector('.water-controls [aria-label="Пропустить"]').disabled,'manual queue protected')
  assert(!document.querySelector('.water-return'),'no duplicate return button on flow page')
  await shot('paused',1000,660)
  document.querySelector('.flow-setup-toggle').click()
  await until(()=>document.querySelector('.flow-setup.open'),'settings while paused')
  await scrollToEl('.flow-setup-head')
  await shot('settings',1000,660)
  assertFits('Paused settings')
  assert(document.querySelector('.flow-setup-head h2').getBoundingClientRect().top >= 56, 'settings heading clears navigation')
  const page = document.querySelector('.flow-page')
  page.scrollTop += 140
  const settingsTop = page.scrollTop
  NAV(4)
  await until(()=>document.activeElement?.matches('.search-field input'),'search from Flow settings')
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  await until(()=>page.clientHeight>0,'back to Flow settings')
  await wait(100)
  assert(Math.abs(page.scrollTop-settingsTop)<2,'search preserves position in Flow settings')
  document.querySelector('.flow-setup-toggle').click()
  assert(memoryEvents.length===3,'opening paused flow leaves manual song playing')
  document.querySelector('.flow-main-play').click()
  await until(()=>memoryEvents.length===4,'return')
  assert(memoryEvents[3].sessionId===memoryEvents[0].sessionId && memoryEvents[3].resume,'original memory event')
  assert(Math.abs(bookmark.position-point.position)<.4 && bookmark.id===point.id,'returned to same second')
  assert(!outcomes.length && flowEvents.length===1,'no extra exposure or skip')
  NAV(0)
  await until(()=>document.querySelectorAll('.home-shelf-card').length>=3,'manual options again')
  document.querySelectorAll('.home-shelf-card')[1].click()
  await until(()=>memoryEvents.length===5,'second interruption')
  await until(()=>document.querySelector('.water-return'),'return control rendered')
  document.querySelector('.water-return').click()
  await until(()=>memoryEvents.length===6,'second return')
  assert(memoryEvents[5].sessionId===point.sessionId && flowEvents.length===1 && !outcomes.length,'second return remains one event')
  await until(()=>document.querySelector('.queue-btn'),'player rendered after return')
  document.querySelector('.queue-btn').click()
  await until(()=>document.querySelector('.queue-panel .water-row'),'history')
  assert(document.querySelectorAll('.queue-panel .water-row').length===1,'no future songs')
  await shot('history',1000,660)
  document.querySelector('.queue-btn').click()
  NAV(2)
  await until(()=>document.querySelector('.flow-course-turn') && !document.querySelector('.queue-panel'),'return to Flow')
  document.querySelector('.flow-setup-toggle').click()
  await until(()=>document.querySelector('.flow-direction-options button'),'course choices')
  await scrollToEl('.flow-setup-head')
  await shot('directions',1000,660)
  assertFits('Course settings')
  document.querySelector('.flow-direction-options button').click()
  await until(()=>document.querySelector('.flow-direction-options [aria-pressed=true]'),'personal direction selected')
  assert(flowEvents.length===1 && bookmark.id===point.id && !outcomes.length,'style choice preserves the current song')
  document.querySelector('.flow-setup-toggle').click()
  document.querySelector('.flow-three').scrollTop=0
  document.querySelector('.flow-course-turn').click()
  await until(()=>flowEvents.length===2 && document.querySelector('.water-course')?.textContent.includes('электроника'),'change course')
  assert(outcomes.length===1 && outcomes[0][0]==='redirected' && outcomes[0][2]<30,'turn counts only listened time without a skip')
  assert(bookmark.id===flowEvents[1].id && bookmark.id!==point.id,'playing turn advances immediately')
  await shot('course',1440,900)
  assertFits('Course playing')
  document.querySelector('.flow-main-play').click()
  await until(()=>document.querySelector('.flow-main-play[aria-label="Воспроизвести"]'),'pause before turning')
  const pausedId=bookmark.id
  document.querySelector('.water-mood[data-mood=atmosphere]').click()
  await until(()=>moodText().includes('Пока нет явных совпадений'),'unknown mood evidence')
  document.querySelector('.water-mood[data-mood=energetic]').click()
  await until(()=>moodText().includes('4 из 6 по похожим трекам'),'indirect evidence')
  assert(!moodText().includes('по звучанию') && moodRevisions.at(-1)==='energetic' &&
    document.querySelector('.flow-main-play[aria-label="Воспроизвести"]') && bookmark.id===pausedId &&
    flowEvents.length===2 && outcomes.length===1,'mood while paused preserves song and history')
  await shot('mood-paused',1440,900,850)
  failNextTune=true
  document.querySelector('.water-mood[data-mood=calm]').click()
  await until(()=>!failNextTune && document.body.textContent.includes('Не удалось сохранить настройки Течения') &&
    document.querySelector('.water-mood[data-mood=energetic][aria-pressed=true]') &&
    JSON.parse(localStorage.getItem('undertow.flowTuning')).mood==='energetic','restore previous mood after failed IPC')
  assert(moodRevisions.at(-1)==='energetic' && moodText().includes('4 из 6'),
    'failed preference was not applied / ' + moodRevisions.at(-1) + ' / ' + moodText())
  document.querySelector('.flow-course-turn').click()
  await until(()=>document.querySelector('.water-course')?.textContent.includes('джаз'),'paused course change')
  assert(flowEvents.length===2 && outcomes.length===1 && bookmark.id===flowEvents[1].id,'paused turn keeps song and history')
  assert(document.querySelector('.flow-main-play[aria-label="Воспроизвести"]'),'turn keeps pause')
  assert(interruptions.length===2 && interruptions.every(x=>x[3]===point.sessionId),'departures separate from feedback')
  const panel=document.querySelector('.flow-influence')
  panel.open=true
  await until(()=>panel.querySelector('.flow-anchor'),'sources opened')
  const focus=panel.querySelector('.flow-anchor-actions button')
  focus.focus()
  flowAnchors[0].influence={starts:1,completed:1,likes:1,early:0,recent:1,latest:1,lastAt:Date.now()}
  flowAnchors[1]={role:'release',track:{...tracks[6],title:'Отложенная замена на паузе'}}
  flowAnchors[2].influence={starts:1,completed:0,likes:0,early:0,recent:1,latest:1,lastAt:Date.now()}
  flowRevision++
  const at=performance.now()
  for(const fn of flowListeners) fn({epoch:1,sessionId:'demo',revision:flowRevision})
  await until(()=>panel.textContent.includes('Отложенная замена на паузе'),'background rotation')
  assert(performance.now()-at<1000 && document.activeElement===focus,'live update without focus loss')
  for (const [w,h] of [[1440,900],[1000,660]]) {
    await sizeTo(w,h)
    panel.scrollIntoView({block:'start'})
    await wait(180)
    await shot('influence-'+w,w,h)
    assert(panel.scrollWidth<=panel.clientWidth+1,'anchor layout '+w)
  }
  panel.open=false
  document.querySelector('.flow-three').scrollTop=0
  document.querySelector('.flow-setup-toggle').click()
  await until(()=>document.querySelector('.flow-tuning-reset'),'open settings to reset')
  document.querySelector('.flow-tuning-reset').click()
  await until(()=>!document.querySelector('.water-course')?.textContent,'clear course')
  assert(flowEvents.length===2 && outcomes.length===1,'reset has no playback side effects')
  document.querySelector('[aria-label="Закрыть настройки потока"]').click()
  await until(()=>!document.querySelector('.flow-setup.open'),'settings closed')
  document.querySelector('.flow-main-play').click()
  await until(()=>document.querySelector('.flow-main-play[aria-label="Пауза"]'),'resume before feedback')
  document.querySelector('.water-skip').click()
  document.querySelector('.water-reasons button').click()
  await until(()=>flowEvents.length===3 && document.querySelector('.water-undo'),'skip by reason')
  assert(corrections.length===1 && corrections[0].reason==='old' && outcomes.length===1,'one correction, no duplicate skip')
  await shot('adjusted',1440,900)
  document.querySelector('.water-undo').click()
  await until(()=>!document.querySelector('.water-undo'),'cancel correction')
  assert(corrections.at(-1).action==='undo' && corrections[0].id===corrections.at(-1).id,'undo the corrected song')
  const lab=document.querySelector('.flow-lab')
  lab.querySelector('summary').click()
  function showPilot(starts) {
    pilotDemo={active:true,count:1,pairs:0,starts}
    for (const fn of flowListeners) fn({epoch:1,sessionId:'demo',revision:++flowRevision})
  }
  showPilot(9)
  await until(()=>lab.querySelector('fieldset select'),'pilot form')
  for(const [i,select] of lab.querySelectorAll('fieldset select').entries()) {
    select.value=String(4+i)
    select.dispatchEvent(new Event('change',{bubbles:true}))
  }
  const rate=lab.querySelector('fieldset button')
  assert(rate.disabled,'too early to rate a pair')
  showPilot(10)
  await until(()=>!rate.disabled,'pilot ready at ten automatic starts')
  await until(()=>!document.querySelector('.toasts .toast'),'notifications clear')
  await scrollToEl('.flow-lab')
  await shot('pilot',1000,660)
  assert(lab.scrollWidth<=lab.clientWidth+1,'pilot fits narrow view')
  assertHitPoints('.flow-lab fieldset select','Оценки пилота')
  assertHitPoints('.flow-lab fieldset button','Сохранение оценок')
  assert(rate.getBoundingClientRect().bottom<=document.querySelector('.player').getBoundingClientRect().top,
    'player leaves pilot controls accessible')
  rate.click()
  await until(()=>lab.textContent.includes('Оценка сохранена'),'pilot score saved')
  assert(submittedRatings.join(',')==='4,5' && !lab.textContent.includes('вариант'),'first arm hidden')
  console.log('QA_DONE')
}

async function homeCheck() {
  await until(()=>document.querySelector('.home-shelf-card') && !document.querySelector('.splash'),'home ready')
  const rows=[...document.querySelectorAll('.home-scroll .section')]
  const row=rows.find(el=>el.querySelector('h2')?.textContent==='Свежие релизы')
  assert(row?.querySelectorAll('.card').length===6,'home shows six recent releases')
  assert(Boolean(row.compareDocumentPosition(document.querySelector('#home-chart')) & Node.DOCUMENT_POSITION_FOLLOWING),'releases before chart')
  await shot('home',1440,900)
  await sizeTo(1000,660)
  Array.from(document.querySelectorAll('.section-chip')).find(b=>b.textContent==='Свежие релизы').click()
  await wait(800)
  await shot('shelf',1000,660)
  assert(row.querySelector('h2').getBoundingClientRect().top>=document.querySelector('.chips-wrap').getBoundingClientRect().bottom,'release heading clears sticky menu')
  const tops = Array.from(row.querySelectorAll('.card-img')).map(el=>el.getBoundingClientRect().top)
  assert(Math.max(...tops)-Math.min(...tops)<1,'release covers align for long titles')
  assertFits('home')
  Array.from(row.querySelectorAll('button')).find(b=>b.textContent.includes('Все новинки')).click()
  await until(()=>document.querySelector('.rel-card'),'open releases from home')
  await shot('releases',1440,900)
  await shot('compact',1000,660)
  assertFits('compact')
  assert(document.querySelectorAll('.rel-group').length===5,'date groups and related artists')
  const filters=document.querySelectorAll('.release-filters button')
  filters[2].click()
  await until(()=>document.querySelectorAll('.rel-card').length===4,'only EP')
  filters[4].click()
  await until(()=>document.querySelectorAll('.rel-card').length===2,'unheard EP')
  assert(document.querySelectorAll('.rel-new').length===2,'unheard markers')
  await shot('filtered',1000,660)
  document.querySelector('.releases-page .ghost-btn').click()
  await wait(300)
  assert(document.querySelectorAll('.rel-card').length===2,'refresh preserves filters')
  console.log('QA_DONE')
}

async function main() {
  if (__HOME_ONLY__) return homeCheck()
  if (__FLOW_ONLY__) return flowCheck()
  await until(() => document.querySelector('.home-hero'), 'home rendered')
  await document.fonts.ready
  assert(await document.fonts.check('16px Onest'), 'Onest font is loaded')
  assert(document.querySelector('.splash') && !document.querySelector('.splash').classList.contains('splash-out'), 'splash visible before fade')
  await wait(420)
  await shot('splash-1000x660', 1000, 660, 20)
  await wait(460)
  const splashNow = document.querySelector('.splash')
  assert(splashNow && !splashNow.classList.contains('splash-out'), 'final splash frame captured before fade')
  await shot('splash-final-1000x660', 1000, 660, 20)
  await wait(900)
  assert(!document.querySelector('.splash'), 'splash removed after animation')
  window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  await wait(220)
  assert(!document.querySelector('.splash'), 'splash never returns after pointerdown')

  assert(document.querySelectorAll('.brand-name').length === 1, 'Undertow brand shown only in titlebar')
  assert(!document.querySelector('.sidebar-brand') && !document.querySelector('.home-hero-brand') && !document.querySelector('.brand-legacy'), 'no duplicate brand markup')
  assert(!document.querySelector('.home-compact-head h1'), 'no duplicate heading under hero')
  const heroH = document.querySelector('.home-hero').getBoundingClientRect().height
  assert(heroH>=200 && heroH<=224,'Минимальная высота Течения '+heroH)
  const shelf = document.querySelector('.home-shelf')
  const chartBlock = document.querySelector('#home-chart')
  assert(shelf && chartBlock && (shelf.compareDocumentPosition(chartBlock) & Node.DOCUMENT_POSITION_FOLLOWING), 'home shelf comes before chart')
  assert(document.querySelectorAll('.home-shelf-card').length >= 4, 'home shelf has cover cards')
  await until(() => document.querySelector('.home-shelf-card img[data-fallback="error"]'), 'broken cover falls back')
  assert(document.querySelector('.home-shelf-card img[data-fallback="error"]')?.src.startsWith('data:image/svg+xml'), 'broken cover got deterministic fallback')
  assert(document.querySelector('.section-chip.active')?.textContent === shelf.querySelector('h2').textContent, 'shelf is first navigation target')
  assert(Number(getComputedStyle(document.documentElement).getPropertyValue('--ut-scrim'))===.6,'Затемнение изображений 60%')
  const wave=document.querySelector('.swell canvas')
  const swell=wave.closest('.swell')
  const motion=wave.closest('.swell-breathe')
  assert(wave.width===2000 && getComputedStyle(swell).maskImage.includes('gradient'),'Волна и плавная маска')
  assert(getComputedStyle(swell).opacity==='1','Полная яркость')
  const expand = shelf.querySelector('button[aria-expanded]')
  expand.click()
  await until(() => shelf.querySelectorAll('.track').length === tracks.length, 'all shelf tracks accessible')
  expand.click()
  await until(() => shelf.querySelector('.home-shelf-card'), 'shelf grid restored')
  // Замеры ролей на главной
  rec('primary', '.home-hero-cta', 'Главная: герой')
  rec('sectionAction', '.home-shelf .section-play', 'Главная: полка')
  rec('cover', '.home-shelf-art', 'Главная · полка')
  rec('heading', '.home-shelf h2', 'Главная: заголовок секции')
  rec('chip', '.section-chip', 'Главная: чип раздела')
  rec('heroPanel', '.home-hero .ui-surface, #home-chart', 'Главная: герой-панель')
  contrastCheck('.home-hero .eyebrow', 'Главная: текст героя', 4.5)
  assert(!document.querySelector('.water-line') && motion.contains(document.querySelector('.ocean-glow')), 'Главная: единый слой движения и света')
  const resting=motion.style.transform
  await wait(240)
  assert(motion.style.transform!==resting,'Живое движение волны')
  await shot('home-1320x860',1320,860)
  await shot('home-1920x1080',1920,1080)
  await shot('home-1440x900', 1440, 900)
  await shot('home-1000x660', 1000, 660)
  assertFits('Главная 1000x660')
  assert(document.querySelectorAll('.routes button').length===6,'Шесть разделов')
  assert(!document.querySelector('.sidebar,.status-chip'),'Без боковой панели и технических статусов')
  assertHitPoints('.mast button','Навигация 1000')
  assert(document.querySelector('.utilities').getBoundingClientRect().right<=innerWidth-140,'Кнопки Windows свободны')
  // Ниже первого экрана: чарт недели
  await scrollToEl('#home-chart')
  await wait(300)
  assertInViewport('#home-chart', 'Главная: чарт недели')
  rec('sectionAction', '.chart-list-section .section-play', 'Главная: чарт — слушать всё')
  await shot('home-chart-1000x660', 1000, 660)
  await sizeTo(1440, 900)
  await scrollToEl('#home-chart')
  await shot('home-chart-1440x900', 1440, 900)
  const homeTop=document.querySelector('.home-scroll').scrollTop
  NAV(4)
  await until(()=>document.activeElement?.matches('.search-field input'),'Фокус при входе в поиск')
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  await until(()=>document.querySelector('.home-scroll')?.clientHeight>0,'Выход из поиска')
  assert(Math.abs(homeTop-document.querySelector('.home-scroll').scrollTop)<2,'Поиск сохраняет позицию')
  await scrollTop()
  await wait(200)
  document.querySelector('.home-hero-cta').click()
  await until(()=>document.querySelector('.flow-main-play'),'Течение с главной')
  assertInViewport('.water-meta h1','Заголовок Течения')
  assertHitPoints('.mast button','Навигация 1440')
  NAV(4)
  await until(()=>document.activeElement?.matches('.content input'),'Фокус в поиске')
  NAV(0)
  await until(()=>document.querySelector('.home-hero'),'Главная')
  document.activeElement?.blur()
  document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true}))
  await until(() => document.querySelector('.palette'), 'palette open')
  assert(true, 'Ctrl+K opens command palette')
  await wait(260)
  assertInViewport('.palette', 'палитра команд')
  assertHitPoints('.palette-search', 'палитра: поле')
  rec('field', '.palette-search', 'Палитра: поиск')
  rec('raised', '.palette', 'Палитра: поверхность')
  await shot('palette-1440x900', 1440, 900)
  document.querySelector('.palette-backdrop').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  await until(() => !document.querySelector('.palette'), 'palette closed')

  NAV(1)
  await until(() => document.querySelector('.rel-cover'), 'release covers')
  await wait(400)
  rec('heading', '.rel-group-head h2', 'Новинки · год')
  rec('pageHeading', '.releases-page h1', 'Новинки')
  rec('cover', '.rel-cover', 'Новинки')
  rec('secondary', '.releases-page .ghost-btn', 'Новинки · обновить')
  await shot('releases-1000x660',1000,660)
  assertFits('releases 1000')
  await shot('releases-1440x900', 1440, 900)

  // Flow
  NAV(2)
  await until(() => document.querySelector('.current-water'), 'flow')
  await wait(500)
  assert(wave===document.querySelector('.swell canvas'),'Единая волна в Течении')
  assert(!document.querySelector('.flow-hero-art,.flow-topo,.water-line'),'Без второй панорамы')
  assert(getComputedStyle(swell).maskImage.includes('gradient'),'Течение: плавная маска')
  assert(getComputedStyle(swell).mixBlendMode==='normal','Течение: естественный свет')
  rec('primary', '.flow-main-play', 'Течение: запуск')
  rec('panel', '.current-water', 'Течение до старта')
  contrastCheck('.water-meta p', 'Течение: текст героя', 4.5)
  assertFits('Течение 1440x900')
  await shot('flow-1440x900', 1440, 900)
  await shot('flow-1000x660', 1000, 660)
  assertFits('Течение 1000x660')
  // Нижние секции: настройка/отчёт
  document.querySelector('.flow-setup-toggle').click()
  await until(() => document.querySelector('.flow-setup.open'), 'setup expanded')
  rec('heading', '.flow-setup h2', 'Настройки потока')
  rec('panel', '.flow-setup', 'Течение: настройка')
  const flowBottom = document.querySelector('#flow-setup')
  if (flowBottom) {
    // At minimum window height the settings span more than one screen.
    // Check both ends of the scrollable page, including click targets.
    flowBottom.scrollIntoView({ block: 'end' })
    await wait(450)
    assertInViewport('.flow-stations-head', 'Течение: сохранение станции')
    assertHitPoints('.flow-station-save input', 'Течение: название станции')
    assert(flowBottom.getBoundingClientRect().bottom<=document.querySelector('.player').getBoundingClientRect().top+1,
      'Конец настроек Течения выше плеера')
    await shot('flow-bottom-1000x660', 1000, 660)
    await scrollToEl('.flow-setup-head')
    assertInViewport('.flow-setup-head', 'Течение: начало настроек')
    assertInViewport('.flow-eras', 'Течение: год выпуска')
    assertHitPoints('#flow-freshness-select', 'Течение: выбор года')
    assertFits('Течение с открытыми настройками')
    rec('field', '.flow-station-save input', 'Течение · станция')
    rec('field', '.flow-tuning-field select', 'Течение · настроение')
    assert(document.querySelector('.flow-tuning').clientWidth > flowBottom.clientWidth * .85, 'Тонкая настройка использует всю ширину панели')
    await shot('flow-options-1000x660', 1000, 660)
    document.querySelector('.flow-setup-toggle').click()
  }
  await scrollTop()
  await sizeTo(1440, 900)

  // Memory
  NAV(3)
  await until(() => document.querySelector('.memory-head') && document.querySelector('.memory-track'), 'memory')
  await wait(500)
  const periodTitle = document.querySelector('.memory-period-title')?.textContent || ''
  assert(periodTitle.length > 3 && periodTitle !== '\u041c\u0443\u0437\u044b\u043a\u0430\u043b\u044c\u043d\u0430\u044f \u043f\u0430\u043c\u044f\u0442\u044c', 'memory shows selected period prominently')
  assert(!document.querySelector('.memory-stat') && document.querySelector('.memory-summary-line'), 'memory stats are compact single line')
  assert(document.querySelector('.memory-timeline-card').getBoundingClientRect().top < document.querySelector('.memory-search-card').getBoundingClientRect().top, 'memory timeline before compact search')
  assert(document.querySelector('.memory-grid').getBoundingClientRect().top < document.querySelector('.memory-search-card').getBoundingClientRect().top, 'memory top tracks before compact search')
  rec('primary', '.memory-actions .btn.primary', 'Память: слушать')
  rec('secondary', '.memory-quick', 'Память · сегодня')
  rec('heading', '.memory-timeline-card h2', 'Память · график')
  rec('chip', '.memory-mode.active', 'Память: период')
  rec('field', '.memory-month-btn', 'Память: поле месяца')
  rec('panel', '.memory-timeline-card', 'Память: карта графика')
  rec('displayHeading', '.memory-head h1', 'Память: заголовок-витрина')
  contrastCheck('.memory-summary-line', 'Память: сводка', 4.5)
  assertFits('Память 1440x900')
  const cta = () => document.querySelector('.memory-actions .btn.primary')?.textContent || ''
  assert(cta().includes(CTA_BACK), 'month CTA says return to month')
  await shot('memory-1440x900', 1440, 900)
  await shot('memory-1000x660', 1000, 660)
  assertFits('Память 1000x660')

  // Выбор месяца — стилизованное окно под приложение вместо системного календаря
  const monthBtn = document.querySelector('.memory-month-btn')
  assert(Boolean(monthBtn), 'Память: кнопка выбора месяца найдена')
  assert(!document.querySelector('.memory-pickers input[type=month]'), 'Память: системный input[type=month] заменён')
  monthBtn.click()
  await until(() => document.querySelector('.memory-month-pop'), 'month popover')
  await wait(180)
  assertInViewport('.memory-month-pop', 'Память: окно выбора месяца')
  assertNotCovered('.memory-month-cell.on', 'Память: текущий месяц доступен')
  assert(document.activeElement === document.querySelector('.memory-month-cell.on'), 'Память: фокус на выбранном месяце')
  await shot('memory-month-1000x660', 1000, 660)
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => !document.querySelector('.memory-month-pop'), 'month escape')
  assert(document.activeElement === monthBtn, 'Память: Escape возвращает фокус')
  monthBtn.click()
  await until(() => document.querySelector('.memory-month-pop'), 'month reopened')
  rec('raised', '.memory-month-pop', 'Память: окно месяца')
  rec('chip', '.memory-month-cell.on', 'Память: месяц')
  assert(document.querySelectorAll('.memory-month-cell').length === 12, 'Память: 12 месяцев в окне')
  let yearGuard = 0
  while (document.querySelector('.memory-month-year b').textContent !== '2023' && yearGuard++ < 20) {
    document.querySelector('.memory-month-year .ui-action[aria-label="Предыдущий год"]').click()
    await wait(30)
  }
  assert(document.querySelector('.memory-month-year b').textContent === '2023', 'Память: переключатель года в окне месяца')
  document.querySelectorAll('.memory-month-cell')[1].click()
  await until(() => !document.querySelector('.memory-month-pop'), 'month picked')
  await until(() => document.querySelector('.memory-timeline-card .memory-empty'), 'empty month')
  document.querySelectorAll('.memory-mode')[2].click()
  await wait(300)
  assert(cta().includes(CTA_PICK) && !cta().includes(CTA_BACK), 'range CTA has no return wording')
  document.querySelectorAll('.memory-mode')[1].click()
  await wait(300)
  assert(cta().includes(CTA_BACK), 'month CTA restored')

  const enterDate = (input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }
  assert(document.querySelector('.memory-actions .btn.primary').disabled, 'empty month cannot start playback')
  document.querySelectorAll('.memory-mode')[2].click()
  await until(() => document.querySelectorAll('.memory-pickers input[type=date]').length === 2, 'date inputs')
  const dates = document.querySelectorAll('.memory-pickers input[type=date]')
  enterDate(dates[0], '2023-12-27')
  enterDate(dates[1], '2024-01-03')
  await until(() => document.querySelector('.memory-track'), 'range populated')
  const period = document.querySelector('.memory-period-title')
  assert(period.textContent.includes('2023') && period.textContent.includes('2024'), 'range spans two years')
  await shot('range-1000x660', 1000, 660)

  function assertCoverInset(label) {
    const head = document.querySelector('.browse-head').getBoundingClientRect()
    const cover = document.querySelector('.browse-cover').getBoundingClientRect()
    assert(Math.min(cover.left - head.left, cover.top - head.top, head.bottom - cover.bottom) >= 20, label + ' · отступы обложки')
  }

  // Library
  await sizeTo(1440,900)
  NAV(5)
  await until(() => document.querySelector('.library-page, .tabs'), 'library')
  await wait(350)
  rec('pageHeading', '.scroll .page-head h1', 'Библиотека: заголовок')
  rec('chip', '.tabs .ui-chip', 'Библиотека: вкладка')
  assertFits('Библиотека 1440x900')
  await shot('library-1000x660',1000,660)
  assertFits('Библиотека 1000')
  rec('field', '.library-search', 'Поиск в библиотеке')
  rec('field', '.library-sort', 'Сортировка библиотеки')
  rec('formAction', '.library-select', 'Выбор в библиотеке')
  const sort = document.querySelector('.library-sort')
  assert(getComputedStyle(sort).appearance === 'base-select', 'Тематическое меню сортировки')
  assert(parseFloat(getComputedStyle(sort).paddingRight) >= 12, 'Отступ стрелки сортировки')
  assertAligned('.library-search, .library-sort, .library-select', 'Поиск, сортировка и выбор выровнены')
  const originalIndex = sort.selectedIndex
  for (const index of [1, originalIndex]) {
    clickCenter(sort)
    await until(() => sort.matches(':open') && sort.options[index].offsetHeight > 0, 'Открытие сортировки')
    if (index === 1) await shot('library-sort-1000x660', 1000, 660)
    clickCenter(sort.options[index])
    await until(() => !sort.matches(':open') && sort.selectedIndex === index, 'Выбор сортировки ' + index)
  }
  const imports = document.querySelector('.imports')
  imports.querySelector('summary').click()
  await shot('library-import-1000x660', 1000, 660)
  assertInViewport('.imports > div', 'Меню импорта')
  assertHitPoints('.imports button', 'Команды импорта')
  imports.open = false
  await shot('library-1440x900', 1440, 900)

  document.querySelector('.track .artist-link').click()
  await until(() => document.querySelector('.browse-info .browse-genre'), 'Жанры артиста')
  for (const [w, h] of [[1440,900],[1000,660]]) {
    await shot('artist-' + w + 'x' + h,w,h)
    const genre=document.querySelector('.browse-genre').getBoundingClientRect()
    const title=document.querySelector('.browse-title').getBoundingClientRect()
    assert(genre.top >= title.bottom && Math.abs(genre.left-title.left)<1, 'Жанры под именем артиста ' + w)
    assertSeparated('.browse-genre','.browse-actions','Жанры и действия ' + w)
    assertSeparated('.browse-genre','.browse-cover','Жанры и обложка ' + w)
    assertCoverInset('Артист ' + w)
    assertFits('Артист ' + w)
  }
  document.querySelector('.browse-top .back-btn').click()
  await until(() => !document.querySelector('.browse-title'), 'Назад из артиста')
  await sizeTo(1440,900)
  document.querySelectorAll('.tabs [role=tab]')[1].click()
  await until(() => document.querySelector('.saved-album-cover'), 'album shelf')
  rec('cover', '.saved-album-cover', 'Альбомы библиотеки')
  await shot('albums-1440x900', 1440, 900)
  const albumBtn=document.querySelector('.saved-album-open')
  albumBtn.focus()
  albumBtn.click()
  await until(()=>document.querySelector('.browse-title'),'Просмотр альбома')
  await shot('album-1000x660',1000,660)
  assertCoverInset('Альбом 1000')
  assert(document.querySelector('[data-route=library]').ariaCurrent==='page','Контекст альбома')
  document.querySelector('.browse-top .back-btn').click()
  await until(()=>document.activeElement===albumBtn,'Возврат к выбранному альбому')
  for(const [i,name] of [[2,'history'],[3,'river'],[4,'map']]){
    document.querySelectorAll('.tabs [role=tab]')[i].click()
    await wait(340)
    assert(document.querySelectorAll('.tabs [role=tab]')[i].ariaSelected==='true',name+' выбран')
    await shot(name+'-1000x660',1000,660)
    await shot(name+'-1440x900',1440,900)
  }
  NAV(6)
  await until(()=>document.querySelector('.page-head h1')?.textContent==='Сохранённые','Сохранённые')
  assert(document.querySelector('[data-route=library]').ariaCurrent==='page','Сохранённые в библиотеке')
  await shot('saved-1000x660',1000,660)
  await shot('saved-1440x900',1440,900)

  // Search
  NAV(4)
  await until(() => document.querySelector('.search-field input'), 'search')
  await wait(350)
  rec('field', '.search-field', 'Поиск: поле')
  await shot('search-1000x660',1000,660)
  assertFits('search 1000')
  await shot('search-1440x900', 1440, 900)
  const searchInput = document.querySelector('.search-field input')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(searchInput, 'северное сияние')
  searchInput.dispatchEvent(new Event('input', { bubbles: true }))
  await wait(80)
  const searchForm = searchInput.closest('form')
  searchForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => document.querySelectorAll('.search-tabs').length > 0 && document.querySelectorAll('.search-page .track').length > 0, 'search filled')
  await wait(350)
  rec('chip', '.search-tabs .tab.on', 'Поиск: активная вкладка')
  rec('cover', '.search-album-cover', 'Альбомы в поиске')
  rec('flat', '.search-album-card', 'Поиск: карточка альбома')
  assertFits('Поиск с результатами')
  await shot('search-filled-1440x900', 1440, 900)

  // Playlists
  NAV(7)
  await until(() => document.querySelectorAll('.playlist-card').length >= 2, 'playlists filled')
  assert(document.querySelectorAll('.playlist-card').length >= 2, 'filled playlists example is shown')
  await wait(350)
  rec('cover', '.playlist-cover', 'Плейлисты')
  rec('panel', '.playlist-card', 'Плейлисты: карточка')
  rec('pageHeading', '.playlists-page h1', 'Плейлисты: заголовок')
  await shot('playlists-1000x660',1000,660)
  assertFits('playlists 1000')
  await shot('playlists-1440x900', 1440, 900)
  document.querySelector('.playlist-card').click()
  await until(() => document.querySelector('.playlist-actions') && document.querySelector('.playlist-title-input'), 'playlist opened')
  await wait(300)
  rec('primary', '.playlist-actions .play-btn', 'Плейлист: слушать')
  rec('field', '.playlist-title-input', 'Плейлист: название')
  assertFits('Плейлист 1440x900')
  await shot('playlist-1000x660',1000,660)
  assertFits('playlist 1000')
  await shot('playlist-1440x900', 1440, 900)
  document.querySelector('.back-link')?.click()
  await wait(250)

  // Settings
  currentPage = 'settings'
  NAV(8)
  await until(() => document.querySelector('#settings-updates'), 'settings')
  await wait(400)
  rec('panel', '.scroll .panel', 'Настройки: панель')
  rec('pageHeading', '.scroll .page-head h1', 'Настройки: заголовок')
  rec('formAction', '.token-row .ui-action--secondary', 'Настройки · отключение')
  rec('field', '.token-input', 'Настройки: поле токена')
  rec('formAction', '.token-row .ui-action--primary', 'Настройки · подключение')
  rec('switch', '.settings-page .check .ui-switch', 'Подсветка обложки')
  rec('heading', '.panel-head h2', 'Настройки · панель')
  assert(document.querySelector('.settings-page').textContent.includes(__APP_VERSION__),'Версия в настройках')
  assert(!document.querySelector('#settings-dpi'),'Настройки обхода DPI удалены')
  rec('switch', '.motion-switch', 'Настройки: переключатель')
  contrastCheck('.panel-head p', 'Настройки: описание панели', 4.5)
  assertFits('Настройки 1440x900')
  await shot('settings-1000x660',1000,660)
  assertFits('settings 1000')
  assertAligned('.token-row > *', 'Поле токена и обе команды выровнены')
  assert(document.querySelector('.dj-panel').parentElement.matches('.settings-page'), 'DJ-режим в отдельной секции')
  document.querySelector('.sound-bands').scrollIntoView({ block: 'start', behavior: 'instant' })
  await shot('settings-eq-1000x660', 1000, 660)
  assertFits('Эквалайзер 1000')
  document.querySelector('.settings-page').scrollTo({ top: 0, behavior: 'instant' })
  await shot('settings-1440x900', 1440, 900)
  document.querySelector('#settings-updates')?.scrollIntoView({ block: 'start' })
  await wait(300)
  await shot('settings-bottom-1440x900', 1440, 900)
  document.querySelector('.settings-page, .scroll')?.scrollTo?.(0, 0)
  document.querySelector('.scroll') && (document.querySelector('.scroll').scrollTop = 0)
  await wait(200)

  // Вкусы в настройках: свёрнутый топ-10, разворот, сворачивание и полный сброс
  const tastePanel = document.querySelector('.taste-panel')
  assert(Boolean(tastePanel), 'Настройки: панель «Вкусы» найдена')
  assert(tastePanel.querySelectorAll('.taste-row').length === 10, 'Вкусы: свёрнуто показываются ровно топ-10')
  tastePanel.scrollIntoView({ block: 'start' })
  await wait(350)
  await shot('taste-1440x900', 1440, 900)
  const tasteMore = tastePanel.querySelector('.taste-more-btn')
  assert(Boolean(tasteMore) && tasteMore.getAttribute('aria-expanded') === 'false', 'Вкусы: есть кнопка «Показать все» (aria-expanded=false)')
  tasteMore.click()
  await wait(120)
  assert(tastePanel.querySelectorAll('.taste-row').length === 25, 'Вкусы: разворот показывает весь список (25)')
  tastePanel.querySelector('.taste-more-btn').click()
  await wait(120)
  assert(tastePanel.querySelectorAll('.taste-row').length === 10, 'Вкусы: сворачивается обратно до топ-10')
  const tasteReset = tastePanel.querySelector('.panel-foot .ui-action--danger')
  assert(Boolean(tasteReset), 'Вкусы: есть кнопка сброса вкусов')
  const firstTasteAction = tastePanel.querySelector('.taste-row button:not(:disabled)')
  assert(Boolean(firstTasteAction), 'Вкусы: доступна оценка артиста')
  firstTasteAction.click()
  await until(() => tastePanel.querySelector('.taste-row.busy'), 'taste change pending')
  assert(tasteReset.disabled, 'Вкусы: сброс недоступен во время сохранения оценки')
  await until(() => !tastePanel.querySelector('.taste-row.busy'), 'taste change saved')
  assert(!tasteReset.disabled, 'Вкусы: сброс снова доступен после сохранения')
  tasteReset.focus()
  tasteReset.click()
  await wait(80)
  assert(tasteReset.textContent.includes('Точно'), 'Вкусы: сброс просит подтверждение')
  tasteReset.click()
  await until(() => tastePanel.querySelectorAll('.taste-row').length === 0, 'taste reset')
  assert(Boolean(tastePanel.querySelector('.taste-empty')), 'Вкусы: после сброса список пуст')
  assert(tasteReset.disabled, 'Вкусы: после сброса кнопка сброса недоступна')
  assertFits('Настройки после вкусов')

  const motionSwitch = document.querySelector('.motion-switch')
  assert(motionSwitch?.getAttribute('aria-checked') === 'true', 'motion switch exists and on by default')
  motionSwitch.click()
  await until(() => document.documentElement.dataset.undertowMotion === 'off', 'motion off')
  assert(motionSwitch.getAttribute('aria-checked') === 'false' && localStorage.getItem('undertow.motion') === 'off', 'motion setting persists off')
  await wait(200)
  assert(!motion.style.transform,'Отключение движения останавливает волну')
  await shot('motion-off-1440x900', 1440, 900)
  motionSwitch.click()
  await until(() => document.documentElement.dataset.undertowMotion === 'on', 'motion on')
  assert(motionSwitch.getAttribute('aria-checked') === 'true' && localStorage.getItem('undertow.motion') === 'on', 'motion setting restores on')

  const light=document.querySelector('.wave-range input')
  for(const value of [35,100]){
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(light,String(value))
    light.dispatchEvent(new Event('input',{bubbles:true}))
    await until(()=>Number(document.querySelector('.ocean').style.opacity)===value/100,'Яркость '+value)
    assert(localStorage.getItem('undertow.wave')===String(value),'Свет '+value+'% сохраняется')
  }
  // Home + player
  NAV(0)
  await until(() => document.querySelector('.home-hero') && document.querySelector('.track'), 'home again')
  await wait(250)
  document.querySelector('.track .track-title button, .track .track-title')?.click()
  await wait(700)
  assert(getComputedStyle(document.querySelector('.tbtn.main')).borderRadius === '50%', 'player play button is round')
  assert(document.querySelector('.now-cover')?.tagName === 'IMG', 'player cover is image with fallback')
  assert(!document.querySelector('.player .timeline'), 'ползунок прогресса убран из нижней части плеера')
  {
    const playerBox = document.querySelector('.player').getBoundingClientRect()
    const fillBox = document.querySelector('.player-progress-fill').getBoundingClientRect()
    assert(Math.abs(fillBox.top - playerBox.top) < 2 && Math.abs(fillBox.height - playerBox.height) < 3, 'прогресс заполняет всю высоту панели')
    const seek = document.querySelector('.player-seek')
    seek.focus()
    const track = document.querySelector('.player-seek-track')
    await until(() => getComputedStyle(track).opacity === '1' &&
      getComputedStyle(document.querySelector('.player-seek-times')).opacity === '1', 'Анимация фокуса перемотки завершена')
    assert(getComputedStyle(track).opacity === '1', 'верхняя полоска видна при наведении или фокусе на панели')
    assert(getComputedStyle(document.querySelector('.player-seek-times')).opacity === '1', 'временные рамки появляются при наведении на полоску')
    assert(document.querySelector('.player-seek-now')?.textContent.trim() !== '' && document.querySelector('.player-seek-total')?.textContent.trim() !== '', 'показаны текущее время и длительность')
    seek.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: playerBox.left + playerBox.width * 0.3 }))
    window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: playerBox.left + playerBox.width * 0.7 }))
    await wait(40)
    const preview = document.querySelector('.player-seek-preview')
    assert(preview && Math.abs(preview.getBoundingClientRect().width - playerBox.width * 0.7) < 4, 'при перетягивании видно будущее положение')
    assert(Math.abs(document.querySelector('.player-progress-fill').getBoundingClientRect().width - playerBox.width * 0.7) < 4, 'стекло движется синхронно с перемоткой')
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: playerBox.left + playerBox.width * 0.7 }))
    await wait(40)
    assert(!document.querySelector('.player-seek-preview'), 'после отпускания перемотка применяется и выделение скрывается')
    assert(seek.getBoundingClientRect().height >= 20, 'Зона перемотки от 20 px')
    for (const ratio of [0,1]) {
      const clientX = playerBox.left + playerBox.width * ratio
      seek.dispatchEvent(new MouseEvent('mousedown', { bubbles:true, clientX }))
      await until(()=>document.querySelector('.player-progress-tip'),'Подсказка при перемотке')
      assertInViewport('.player-progress-tip', 'Подсказка у края ' + ratio)
      assert(!document.querySelector('.player-seek-times'),'Время не дублируется')
      window.dispatchEvent(new Event('blur'))
      await until(()=>!document.querySelector('.player-progress-tip'),'Потеря фокуса отменяет перемотку')
    }
    seek.dispatchEvent(new MouseEvent('mousedown', {bubbles:true, button:2, clientX:playerBox.left+40}))
    await wait(60)
    assert(!document.querySelector('.player-progress-tip'), 'Правая кнопка не начинает перемотку')
    seek.blur()
    await wait(220)
  }
  rec('iconCompact', '.player-tools .tool-btn', 'Плеер: инструмент')
  rec('iconBtn', '.now-actions .tbtn', 'Плеер: like')
  contrastCheck('.now-artist', 'Плеер: исполнитель', 4.5)
  await auditPlayer('1440x900')
  await until(()=>!document.querySelector('.toast'),'Уведомления скрыты')
  assert(document.documentElement.classList.contains('ambient-on'),'Адаптивный свет обложки')
  await shot('player-1440x900', 1440, 900)
  await shot('player-1000x660', 1000, 660)
  await auditPlayer('1000x660')
  assertFits('Плеер 1000x660')
  await sizeTo(1040, 680)
  await auditPlayer('1040x680')
  await shot('player-1040x680', 1040, 680)
  await sizeTo(1100, 700)
  await auditPlayer('1100x700')
  await sizeTo(1200, 760)
  await auditPlayer('1200x760')
  await shot('player-1200x760', 1200, 760)
  await sizeTo(1440, 900)
  // Очередь — всплывающая панель плеера; эквалайзер удалён из плеера
  document.querySelector('.queue-btn')?.click()
  await until(() => document.querySelector('.queue-panel'), 'queue open')
  await wait(300)
  assertInViewport('.queue-panel', 'Очередь')
  assert(document.querySelector('.current-song b').textContent===document.querySelector('.now-title').textContent,'Отдельная текущая запись')
  assertSeparated('.queue-panel','.player','Очередь и стекло')
  assertHitPoints('.queue-actions button','Очередь')
  await shot('queue-1000x660',1000,660)
  const queueList=document.querySelector('.queue-list')
  assert(queueList.scrollWidth<=queueList.clientWidth,'Нет горизонтальной прокрутки очереди')
  assertSeparated('.queue-main .queue-cover','.queue-main .queue-text','Очередь: обложка и текст')
  await shot('queue-1440x900', 1440, 900)
  document.querySelector('.queue-btn')?.click()
  await until(() => !document.querySelector('.queue-panel'), 'queue closed')
  assert(!document.querySelector('.player-tools .eq-btn'), 'в нижней панели больше нет кнопки эквалайзера')
  assert(!document.querySelector('.eq-pop'), 'в нижней панели нет окна эквалайзера')
  assert(!document.querySelector('.player-tools .tool-btn[title*="Эквалайзер"]'), 'нет инструмента «Эквалайзер» среди кнопок плеера')

  document.querySelector('.more-btn').click()
  await until(()=>document.querySelector('.extras'),'Ещё')
  await wait(300)
  assertHitPoints('.extras button','Все команды плеера')
  assertInViewport('.extras','Меню плеера')
  await shot('more-1000x660',1000,660)
  assertHitPoints('.extras button','Меню 1000')
  assertSeparated('.extras','.player','Ещё над стеклом')
  document.querySelector('.lyrics-btn').click()
  await until(()=>document.querySelector('.lyrics-panel'),'Текст')
  await until(() => document.querySelector('.lyrics-line[aria-current]'), 'Подсветка строки')
  await shot('lyrics-1000x660',1000,660)
  assertInViewport('.lyrics-panel', 'Текст')
  assertSeparated('.lyrics-panel', '.player', 'Текст над плеером')
  rec('raised', '.lyrics-panel', 'Текст песни')
  document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  await until(()=>!document.querySelector('.lyrics-panel'),'Закрытие текста')
  document.querySelector('.more-btn').click()
  await until(()=>document.querySelector('.alt-btn'),'Версии в меню')
  document.querySelector('.alt-btn').click()
  await until(()=>document.querySelector('.versions-menu'),'Версии открыты')
  await shot('versions-1000x660',1000,660)
  assertInViewport('.versions-menu','Версии')
  assertSeparated('.versions-menu', '.player', 'Версии над плеером')
  rec('raised', '.versions-menu', 'Другие версии')
  assert(document.querySelectorAll('.alt-version-row').length === 6, 'Список версий')
  document.querySelectorAll('.alt-chip')[1].click()
  await until(() => document.querySelectorAll('.alt-version-row').length === 2, 'Фильтр версий')
  document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  await until(()=>!document.querySelector('.versions-menu'),'Версии закрыты')
  document.querySelector('.more-btn').click()
  await until(()=>document.querySelector('.extras'),'Меню плейлистов')
  ;[...document.querySelectorAll('.extras button')].find(el=>el.textContent.includes('Добавить в плейлист')).click()
  await until(()=>document.querySelector('.picker-row .added'),'Плейлист с треком отмечен')
  await shot('picker-1000x660',1000,660)
  document.querySelector('.picker-head button').click()
  await until(()=>!document.querySelector('.playlist-picker'),'Выбор плейлиста закрыт')
  await sizeTo(1440,900)
  // Theater
  document.querySelector('.now-media').click()
  await until(() => document.querySelector('.theater'), 'theater visible')
  assert(getComputedStyle(document.querySelector('.routes')).visibility==='hidden','Театр без вкладок')
  const flightOpen = Boolean(document.querySelector('.cover-flight-clone'))
  await wait(500)
  assert(flightOpen, 'cover flight clone animates into theater')
  await shot('theater-1440x900', 1440, 900)
  const stoppedTransform=motion.style.transform
  await shot('theater-1000x660', 1000, 660)
  document.querySelector('.theater-dock-btn[title="Другие версии трека"]').click()
  await until(() => document.querySelector('.tp-body-versions .alt-main'), 'Версии в Театре')
  await shot('theater-versions-1000x660', 1000, 660)
  assertInViewport('.theater-panel', 'Панель версий в Театре')
  document.querySelector('.tp-close').click()
  await until(() => !document.querySelector('.theater-panel'), 'Закрытие версий в Театре')
  document.querySelector('.theater-dock-btn[title="Текст песни"]').click()
  await until(() => document.querySelector('.tp-body-lyrics .lyrics-line.on'), 'Текст в Театре')
  await shot('theater-lyrics-1000x660', 1000, 660)
  assertInViewport('.theater-panel', 'Текст в Театре')
  document.querySelector('.tp-close').click()
  await until(() => !document.querySelector('.theater-panel'), 'Закрытие текста в Театре')
  assert(stoppedTransform===motion.style.transform,'Волна остановлена в Театре')
  document.querySelector('.theater-close').click()
  await until(() => document.querySelector('.cover-flight-clone'), 'flight back')
  const returning = document.querySelector('.cover-flight-clone')
  const frames = returning.getAnimations()[0].effect.getKeyframes()
  assert(new DOMMatrix(frames.at(-1).transform).a < 1, 'cover shrinks on its way back to player')
  document.querySelector('.now-media').click()
  await until(() => document.querySelector('.theater'), 'rapid reopen')
  await wait(450)
  assert(!document.querySelector('.cover-flight-clone') && getComputedStyle(document.querySelector('.theater-art')).visibility === 'visible', 'interrupted animation cleaned up')
  const modes=[...document.querySelectorAll('.theater [data-mode]')]
  assert(modes.length===5,'Пять режимов Театра')
  for(const mode of modes){
    mode.click()
    const id=mode.dataset.mode
    await until(()=>document.querySelector('.theater.immersion-mode-'+id),id)
    await shot('mode-'+id,1000,660)
  }
  window.dispatchEvent(new CustomEvent('undertow:open-song-card',{ detail: tracks[0] }))
  await until(()=>document.querySelector('.song-card'),'Карточка над Театром')
  await wait(350)
  document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  await until(()=>!document.querySelector('.song-card'),'Escape закрывает карточку')
  assert(document.querySelector('.theater'),'Театр остался открытым')
  document.querySelector('[data-mode="cinema"]')?.click()
  await wait(350)
  assert(document.querySelector('.theater.immersion-mode-cinema'), 'cinema mode active')
  // Без анимаций фон Театра остаётся статичным, а не исчезает.
  document.documentElement.dataset.undertowMotion = 'off'
  window.dispatchEvent(new Event('undertow:motion'))
  await wait(350)
  const stillCanvas = document.querySelector('.theater .immersion-canvas')
  assert(Boolean(stillCanvas), 'motion off: canvas Театра остался в DOM')
  assert(getComputedStyle(stillCanvas).display !== 'none', 'motion off: фон Театра не скрыт (display != none)')
  const stillRect = stillCanvas.getBoundingClientRect()
  assert(stillRect.width > 100 && stillRect.height > 100, `motion off: канвас Театра имеет размер (${Math.round(stillRect.width)}×${Math.round(stillRect.height)})`)
  assert(document.querySelector('.theater .immersion.still'), 'motion off: фон помечен как статичный кадр')
  const stillPixels = stillCanvas.getContext('2d')?.getImageData(Math.floor(stillCanvas.width / 2), Math.floor(stillCanvas.height / 2), 1, 1).data
  assert(Boolean(stillPixels && stillPixels[3] > 0), 'motion off: статичный кадр фона нарисован')
  document.documentElement.dataset.undertowMotion = 'on'
  window.dispatchEvent(new Event('undertow:motion'))
  await wait(250)
  document.querySelector('.theater-close').click()
  await wait(60)
  assert(!document.querySelector('.theater'), 'theater closes from cinema')
  await wait(450)
  assert(!document.querySelector('.cover-flight-clone'), 'flight clone cleaned after close')
  document.querySelector('.now-media').click()
  await until(() => document.querySelector('.theater.immersion-mode-cinema'), 'cinema theater reopened')
  await wait(350)
  document.querySelector('.theater-close').click()
  await wait(450)

  // Song card
  window.dispatchEvent(new CustomEvent('undertow:open-song-card', { detail: tracks[0] }))
  await until(() => document.querySelector('.song-card'), 'song card')
  await wait(400)
  assertInViewport('.song-card', 'Карточка песни')
  assertAligned('.song-card-variant:first-child .song-card-variant-actions button', 'Кнопки варианта песни выровнены')
  currentPage = 'song-card'
  rec('raised', '.song-card', 'Карточка песни: поверхность')
  rec('primary', '.song-card-btn.primary', 'Карточка песни: слушать')
  rec('iconCompact', '.song-card-close', 'Карточка песни: крестик')
  contrastCheck('.song-card-note', 'Карточка песни: примечание', 4.5)
  await shot('song-card-1440x900', 1440, 900)
  document.querySelector('.song-card-close')?.click()
  await until(() => !document.querySelector('.song-card'), 'card closed')
  await wait(300)

  // Sound
  NAV(8)
  await until(() => document.querySelector('#settings-updates'), 'settings again')
  await wait(250)
  const soundPanel = document.querySelector('.sound-graph')
  assert(Boolean(soundPanel), 'sound panel rendered')
  if (soundPanel) {
    soundPanel.scrollIntoView({ block: 'center' })
    await wait(450)
    currentPage = 'sound'
    rec('chip', '.sound-preset', 'Звук: пресет')
    // Пресеты «Идеального звука», перенесённые из эквалайзера
    const presets = [...document.querySelectorAll('.sound-presets .sound-preset')]
    assert(presets.length === 5, `Идеальный звук: пять пресетов (${presets.length})`)
    assert(presets.map((p) => p.textContent.trim()).join(',') === 'Ровно,Бас,Вокал,Рок,Электроника', 'Идеальный звук: состав пресетов')
    const bassPreset = presets.find((p) => p.textContent.trim() === 'Бас')
    bassPreset.click()
    await wait(120)
    const stored = JSON.parse(localStorage.getItem('undertow.sound.v2'))
    const hp = stored.profiles.headphones
    assert(hp.enabled === true, 'Идеальный звук: пресет включает профиль')
    assert(hp.bands[0].gain === 6 && hp.bassBoost === 3, `Идеальный звук: «Бас» даёт +6 дБ на низе и +3 дБ мягкого баса (${hp.bands[0].gain}, ${hp.bassBoost})`)
    assert(document.querySelector('.sound-preset.on')?.textContent.trim() === 'Бас', 'Идеальный звук: активный пресет подсвечен')
    assert(document.querySelector('.sound-graph')?.getAttribute('aria-label')?.includes('включён'), 'Идеальный звук: график АЧХ включён')
    const flatPreset = [...document.querySelectorAll('.sound-presets .sound-preset')].find((p) => p.textContent.trim() === 'Ровно')
    flatPreset.click()
    await wait(120)
    const flat = JSON.parse(localStorage.getItem('undertow.sound.v2')).profiles.headphones
    assert(flat.bands.every((b) => b.gain === 0) && flat.bassBoost === 0, 'Идеальный звук: «Ровно» обнуляет полосы и бас')
    const resetProfile = [...document.querySelectorAll('.sound-presets .sound-preset')].find((p) => p.textContent.trim() === 'Рок')
    resetProfile.click()
    await wait(100)
    await shot('sound-1440x900', 1440, 900)
  }

  document.querySelector('.more-btn').click()
  await until(()=>document.querySelector('.mini-command'),'Мини-плеер доступен')
  document.querySelector('.mini-command').click()
  await until(() => document.querySelector('.mini-player'), 'mini opened')
  await shot('mini-460x300', 460, 300)
  assert(document.querySelector('.mini-play').getBoundingClientRect().bottom <= innerHeight, 'mini transport fits')
  document.querySelector('.mini-drag-open').click()
  await until(() => !document.querySelector('.mini-player'), 'mini closed')
  await sizeTo(1440, 900)

  // Диалог закрытия (реальный CloseDialog) + тост
  window.undertow.closeRequestForQa()
  await until(() => document.querySelector('.close-card'), 'close dialog')
  await wait(250)
  assertInViewport('.close-card', 'Диалог закрытия')
  assertSeparated('.close-primary', '.close-danger', 'Диалог: кнопки')
  assertHitPoints('.close-actions .ui-action', 'Диалог: действия')
  currentPage = 'close-dialog'
  rec('modal', '.close-card', 'Диалог: карточка')
  assert(getComputedStyle(document.querySelector('.close-halo')).display === 'none', 'Диалог: без старого гало-свечения')
  rec('primary', '.close-primary', 'Диалог: свернуть')
  rec('secondary', '.close-cancel', 'Диалог: остаться')
  rec('iconCompact', '.close-x', 'Диалог: крестик')
  contrastCheck('.close-copy', 'Диалог: текст', 4.5)
  await shot('close-dialog-1440x900', 1440, 900)
  document.querySelector('.close-cancel').click()
  await until(() => !document.querySelector('.close-card'), 'close dialog dismissed')

  NAV(2)
  await until(() => document.querySelector('.flow-main-play'), 'return to flow')
  document.querySelector('.flow-main-play').click()
  await until(() => document.querySelector('.water-meta h2'), 'active flow with fixture')
  await scrollToEl('.current-water')
  await wait(550)
  rec('panel', '.current-water', 'Течение · текущая песня')
  assert(!document.querySelector('.flow-next'),'Течение не раскрывает будущие песни')
  await shot('flow-live-1440x900', 1440, 900)
  await shot('flow-live-1000x660', 1000, 660)
  assertFits('Активное течение')

  NAV(0)
  await until(()=>document.querySelector('.home-shelf-card'),'Главная после Течения')
  document.querySelectorAll('.home-shelf-card')[1].click()
  assert(!document.querySelector('.close-card'),'Ручное переключение без подтверждения')
  await until(()=>document.querySelector('.now-title')?.textContent===tracks[1].title,'Тёплая обложка')
  await wait(850)
  NAV(5)
  await until(()=>document.querySelector('.library-page'),'Библиотека при воспроизведении')
  await shot('warm-1320x860',1320,860)
  assert(getComputedStyle(document.querySelector('.tbtn.main')).backgroundColor==='rgb(148, 244, 255)','Акцент кнопок не меняет цвет от обложки')
  assert(getComputedStyle(document.querySelector('.player-progress-fill')).backgroundImage.includes('linear-gradient'),'Прогресс заполнен стеклом')

  // Сводные проверки ролей между разделами
  assertRole('cover', ['borderRadius', 'backgroundColor', 'borderTopColor', 'borderTopWidth', 'boxShadow'], { min: 5, expected: { borderRadius: '12px' } })
  assertRole('primary', ['height', 'borderRadius', 'backgroundColor', 'color', 'fontSize', 'fontWeight'], {
    min: 4,
    normalize: { fontFamily: normalizeFamily },
    expected: {
      height: '48px', borderRadius: '99px', backgroundColor: 'rgb(148, 244, 255)', color: 'rgb(6, 32, 50)'
    }
  })
  assertRole('sectionAction', ['height', 'borderRadius', 'backgroundColor', 'color', 'fontSize'], {
    min: 1, expected: { height: '36px', borderRadius: '99px', backgroundColor: 'rgb(148, 244, 255)', color: 'rgb(6, 32, 50)' }
  })
  assertRole('secondary', ['height', 'borderRadius', 'fontSize', 'color', 'backgroundColor', 'fontWeight'], {
    min: 2, expected: { height: '40px', borderRadius: '99px' }
  })
  assertRole('chip', ['height', 'borderRadius', 'fontSize', 'fontFamily', 'color', 'backgroundColor', 'fontWeight'], {
    min: 4, normalize: { fontFamily: normalizeFamily }, expected: { height: '36px', borderRadius: '99px', fontSize: '13px' }
  })
  assertRole('formAction', ['height', 'borderRadius', 'fontSize'], {
    min: 3, expected: { height: '40px', borderRadius: '12px', fontSize: '13px' }
  })
  assertRole('field', ['height', 'borderRadius', 'fontSize', 'fontFamily'], {
    min: 3, normalize: { fontFamily: normalizeFamily }, expected: { height: '40px', borderRadius: '12px' }
  })
  assertRole('panel', ['backgroundColor', 'backgroundImage', 'borderRadius', 'backdropFilter', 'fontFamily'], {
    min: 3, normalize: { fontFamily: normalizeFamily },
    expected: {
      backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', borderRadius: '0px',
      backdropFilter: 'none'
    }
  })
  assertRole('raised', ['backgroundColor', 'borderRadius'], {
    min: 3, expected: { backgroundColor: 'rgb(16, 40, 57)', borderRadius: '16px' }
  })
  assertRole('modal', ['backgroundColor', 'borderRadius', 'backdropFilter'], {
    min: 1,
    expected: { backgroundColor: 'rgb(16, 40, 57)', borderRadius: '20px', backdropFilter: 'none' }
  })
  assertRole('pageHeading', ['fontFamily', 'fontWeight', 'fontSize', 'color'], {
    min: 3,
    normalize: { fontFamily: normalizeFamily },
    expected: { fontWeight: '700', fontSize: '57.6px', color: 'rgb(244, 249, 255)' }
  })
  assertRole('heading', ['fontFamily', 'fontWeight', 'color', 'fontSize', 'letterSpacing'], {
    min: 5,
    normalize: { fontFamily: normalizeFamily },
    expected: { color: 'rgb(244, 249, 255)' }
  })
  assertRole('iconCompact', ['height', 'width', 'borderRadius'], {
    min: 2, expected: { height: '36px', width: '36px', borderRadius: '50%' }
  })
  assertRole('switch', ['height', 'width', 'borderRadius'], { min: 1, expected: { height: '26px', width: '46px', borderRadius: '99px' } })
  assert(!roleFailures.length,roleFailures.join('\n')||'Все роли совпадают')

  await emitReport()
  console.log('QA_DONE')
}
main().catch((e) => {
  console.error('QA_FAIL', e)
  console.log('FAIL ' + (e?.stack || e))
})













