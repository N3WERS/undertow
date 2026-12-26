import Ocean from '../src/renderer/src/components/Ocean'
import React from 'react'
import { createRoot } from 'react-dom/client'
import FlowView from '../src/renderer/src/components/FlowView'
import SearchView from '../src/renderer/src/components/SearchView'
import MemoryView from '../src/renderer/src/components/MemoryView'
import { useOffline, initStores } from '../src/renderer/src/offline'
import { useDownloads, enqueueDownloads } from '../src/renderer/src/downloads'
import { AudioEngine } from '../src/renderer/src/audio/engine'
import { createMemoryRecorder } from '../src/renderer/src/audio/memory'
import memoryCss from '../src/renderer/src/styles.css?inline'
import SoundPanel from '../src/renderer/src/components/SoundPanel'
import PlayerBar from '../src/renderer/src/components/PlayerBar'
import TrackVersions from '../src/renderer/src/components/TrackVersions'
import SongCard from '../src/renderer/src/components/SongCard'
import { setProgress } from '../src/renderer/src/audio/progress'
import NowPlaying from '../src/renderer/src/components/NowPlaying'
import { defaultSoundSettings, soundResponseDb } from '../src/renderer/src/audio/sound'
import soundCss from '../src/renderer/src/styles/sound.css?inline'

function check(ok, name) {
  if (!ok) throw Error(name)
  console.log('ok ' + name)
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(test) {
  for (let i = 0; i < 100; i++) {
    if (test()) return
    await wait(30)
  }
  throw Error('Timed out waiting for ' + test)
}
const fail = e => console.error('FAIL ' + (e?.stack ?? e))
window.onerror = fail
window.onunhandledrejection = e => fail(e.reason)
const track = id => ({ id, title: id, artist: id, durationSec: 20, playable: true, provider: 'youtube' })

// 20 seconds of silence. Different blob URLs identify the active audio source.
function makeSound() {
  const sound = new Uint8Array(44 + 320000)
  const dv = new DataView(sound.buffer)
  const str = (i, val) => sound.set(new TextEncoder().encode(val), i)
  str(0, 'RIFF')
  dv.setUint32(4, 320036, true)
  str(8, 'WAVEfmt ')
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true)
  dv.setUint16(22, 1, true)
  dv.setUint32(24, 8000, true)
  dv.setUint32(28, 16000, true)
  dv.setUint16(32, 2, true)
  dv.setUint16(34, 16, true)
  str(36, 'data')
  dv.setUint32(40, 320000, true)
  return URL.createObjectURL(new Blob([sound], { type: 'audio/wav' }))
}
async function audio() {
  const list = ['A', 'B', 'C'].map(track)
  const urls = list.map(makeSound)
  const stream = id => ({ url: urls['ABC'.indexOf(id)], mime: 'audio/wav',
    ...(id === 'A' ? { codec: 'pcm', sampleRate: 8000, channels: 1, bitrateKbps: 128 } : {}) })
  window.undertow = { resolve: async id => stream(id), prewarm: async () => {}, log: () => {} }
  const starts = [], finishes = []
  const handlers = new Proxy({
    onError: fail, onStarted: t => starts.push(t.id), onFinished: n => finishes.push(n)
  }, { get: (t, key) => t[key] ?? (() => {}) })
  const e = new AudioEngine(handlers)
  await e.restore([...'ABCDEFG'].map(track), 0, false)
  e.moveInQueue(6,4)
  const ids = () => e.getQueue().map(t => t.id).join('')
  window.undertow.flowOrder = async keys => keys.reverse()
  await e.reorderFlow()
  check(ids() === 'ABCFGED', 'flow protects two upcoming tracks and manual moves')
  const reordering = e.reorderFlow()
  e.moveInQueue(6,5)
  await reordering
  check(ids() === 'ABCFGDE', 'flow ignores stale queue updates')
  e.preferFlow([track('X')])
  check(ids().startsWith('ABX') && ids()[4] === 'G', 'explicit flow preference preserves manual moves')
  await e.restore(list, 1, false)
  await e.prev()
  e.seek(15)
  await e.next()
  await wait(250)
  check(e.getIndex() === 1 && !starts.length, 'restored queue controls before Play')
  e.restoreSkipped(list[0])
  check(e.getQueue().map(t => t.id).join('') === 'BAC', 'undo skip moves track after current')
  e.setShuffle(true)
  e.removeUpcomingByArtist('A')
  e.setShuffle(false)
  check(e.getQueue().every(t => t.id !== 'A'), 'artist exclusion survives shuffle')
  e.clearQueue()
  e.addToQueue(list[0])
  check(e.getIndex() === 0 && !starts.length, 'first addition selects without playback')
  e.seek(7)
  await e.toggle()
  await until(() => starts.length && e.els[e.active].currentTime >= 7)
  await e.toggle()
  await e.toggle()
  await wait(100)
  e.clearQueue()
  check(starts.join('') === 'A' && finishes.length === 1 && finishes[0] < 2, 'resume counted once, seek excluded')
  e.destroy()

  const recovery = new AudioEngine(handlers)
  window.undertow.flowRecover = async keys => ({ids:keys.reverse()})
  await recovery.setQueue(list,0)
  await until(() => recovery.started)
  const before = finishes.length
  await recovery.next(true)
  await until(() => starts.at(-1)==='C')
  check(finishes.length===before+1 && recovery.getQueue()[1].id==='C', 'quick skip reorders prepared slots and counts once')
  recovery.destroy()
  const fixed = new AudioEngine(handlers)
  await fixed.restore(list,0,false)
  fixed.moveInQueue(2,1)
  window.undertow.flowRecover = async keys => ({ids:['X',...keys],extra:track('X')})
  await fixed.reorderFlow(true)
  check(fixed.getQueue().map(t=>t.id).join('')==='ACXB','recovery preserves manual next and inserts a favorite')
  fixed.destroy()

  let release
  window.undertow.resolve = async id => id === 'B' ? new Promise(resolve => { release = resolve }) : stream(id)
  const r = new AudioEngine(handlers)
  await r.setQueue(list, 0)
  await until(() => release)
  await r.playAt(2)
  await until(() => starts.at(-1) === 'C')
  release(stream('B'))
  await wait(500)
  const el = r.els[r.active]
  check(r.getQueue()[r.getIndex()].id === 'C' && r.loadedId[r.active] === 'C' &&
    el.currentSrc === urls[2] && !el.paused, 'late preload cannot replace active audio')
  release = null
  const pending = r.setQueue([list[1]], 0)
  await until(() => release)
  await r.toggle()
  release(stream('B'))
  await pending
  await wait(100)
  check(r.els.every(x => x.paused) && starts.at(-1) === 'C', 'pause during load')
  release = null
  await r.setQueue(list, 0)
  await until(() => release)
  r.clearQueue()
  release(stream('B'))
  await wait(200)
  check(r.els.every(x => x.paused && !x.src) && !r.getQueue().length, 'clear during preload')
  r.destroy()
  window.undertow.resolve = async id => stream(id)
  const s = new AudioEngine(handlers)
  await s.setQueue(list.slice(0, 2), 0)
  await wait(300)
  s.cycleRepeat()
  s.seek(7)
  await wait(200)
  await s.next()
  await wait(500)
  await s.next()
  await wait(500)
  check(s.getIndex() === 0 && !s.els[s.active].paused && s.els[s.active].currentTime < 2, 'repeat restarts at zero')
  s.destroy()
  const manualStarts = []
  const manualHandlers = new Proxy({
    onError: fail,
    onStarted: (t, manual) => manualStarts.push([t.id, manual])
  }, { get: (t, key) => t[key] ?? (() => {}) })
  const m = new AudioEngine(manualHandlers)
  await m.setQueue(list.slice(0, 2), 0, true)
  await until(() => manualStarts.length === 1)
  check(manualStarts[0][0] === 'A' && manualStarts[0][1] === true, 'manual queue start is flagged once')
  await m.next()
  await until(() => manualStarts.length === 2)
  check(manualStarts[1][1] === false, 'automatic transition is not a manual replay')
  await m.playAt(0)
  await until(() => manualStarts.length === 3)
  check(manualStarts[2][1] === true, 'user-picked queue item is manual')
  await m.restore(list.slice(0, 2), 0, false, true)
  await until(() => manualStarts.length === 4)
  check(manualStarts[3][1] === false, 'restored flow playback is not a replay')
  m.cycleRepeat()
  await m.next()
  await until(() => manualStarts.length === 5)
  check(manualStarts[4][1] === false && manualStarts.filter(x => x[1]).length === 2,
    'automatic/repeat transitions are not manual and history starts once')
  m.destroy()
  const resume = new AudioEngine(handlers)
  await resume.setQueue(list,0)
  await until(()=>resume.started)
  resume.seek(11.25)
  await until(()=>resume.position()>=11.2)
  const point=resume.position()
  check(resume.listenedSeconds()<2,'seek is not listening time')
  await resume.setQueue([list[1]],0,true)
  await until(()=>resume.started)
  await resume.setQueue([list[2]],0,true)
  await until(()=>resume.started)
  const resolver=window.undertow.resolve
  window.undertow.resolve=async()=>{throw Error('offline')}
  await resume.continueFlow(list,0,point,[],()=>true,()=>fail('offline commit')).catch(()=>{})
  check(resume.queueTrack().id==='C' && !resume.els[resume.active].paused,'offline return preserves manual playback')
  window.undertow.resolve=resolver
  const late=resume.continueFlow(list,0,point,[],()=>false,()=>fail('late commit'))
  check(!await late && resume.queueTrack().id==='C','late return ignored')
  const positions=[]
  for(const el of resume.els) el.addEventListener('playing',()=>positions.push(el.currentTime))
  await resume.continueFlow(list,0,point,[],()=>true,()=>{})
  await until(()=>resume.started)
  check(resume.queueTrack().id==='A' && Math.abs(positions[0]-point)<0.3,'same second before first playing event')
  resume.addToQueue(list[2])
  check(resume.additions()[0].id==='C' && resume.getQueue()[1].id==='C','explicit additions precede recommendations')
  resume.destroy()
  const restarted=new AudioEngine(handlers)
  const restoredPositions=[]
  await restarted.restore(list,0,false,false,{id:'A',position:point,listened:2,sessionId:'one',added:['B']})
  check(!restarted.playing && restarted.additions()[0].id==='B','restart is paused with explicit additions')
  restarted.ensureGraph()
  for (const el of restarted.els) el.addEventListener('playing',()=>restoredPositions.push(el.currentTime))
  await restarted.toggle()
  await until(()=>restarted.started)
  check(Math.abs(restoredPositions[0]-point)<0.3,'restart seeks before playing')
  restarted.destroy()
  const rapid = new AudioEngine(handlers)
  window.undertow.resolve=async()=>stream('B')
  window.undertow.flowRecover=async ids=>({ids})
  await rapid.setQueue(Array.from({length:15},(_,i)=>track('fast'+i)),0)
  await until(()=>rapid.started)
  for(let i=0;i<10;i++){
    await rapid.next(true)
    await wait(35)
  }
  await until(()=>rapid.started && !rapid.switching)
  check(rapid.getIndex()===10 && rapid.queueTrack().id==='fast10','ten rapid skips end on the requested song')
  rapid.destroy()
  window.undertow.resolve=resolver
  const beforeFailure = starts.length
  let failed = false
  const unavailable = new AudioEngine(new Proxy({
    onError: () => { failed = true },
    onStarted: t => starts.push(t.id)
  }, { get: (t, key) => t[key] ?? (() => {}) }))
  window.undertow.resolve = async () => { throw Error('offline test') }
  await unavailable.setQueue([track('missing')], 0, true)
  check(failed && starts.length === beforeFailure, 'resolution failure produces no phantom start')
  unavailable.destroy()
  window.undertow.resolve = async id => stream(id)

  const style = document.createElement('style')
  style.textContent = memoryCss
  document.head.appendChild(style)
  const memList = ['A', 'B', 'D'].map(track)
  const memLocked = { ...memList[2], playable: false }
  const memTool = {
    track: memList[0], plays: 2, seconds: 25, firstPlayedAt: 1700000000000,
    lastPlayedAt: 1700600000000, incomplete: false, secondsKnown: true
  }
  const memSummary = {
    period: { from: 1709251200000, to: 1709337600000, label: '01.03.2024', days: 1 },
    completedPlays: 0, totalPlays: 3, totalSeconds: 25, secondsKnown: true, uniqueTracks: 2, uniqueArtists: 1,
    legacyPlays: 0, incomplete: false, firstKnownAt: 1700000000000,
    topTracks: [memTool, { ...memTool, track: memList[1], plays: 1 }, { ...memTool, track: memLocked, plays: 1 }],
    topArtists: [{ name: 'Кино', plays: 3, seconds: 25, tracks: 2, firstPlayedAt: 1700000000000, lastPlayedAt: 1700600000000, secondsKnown: true }],
    timeline: Array.from({length: 31}, (_, i) => ({ date: '2024-03-' + String(i + 1).padStart(2, '0'), plays: i ? 0 : 3, seconds: i ? 0 : 25 })),
    yearAgo: { label: '01.03.2023', from: 1, to: 2, totalPlays: 1, totalSeconds: 10, secondsKnown: true, topTracks: [memTool], topArtists: [] },
    fadedArtists: [], fadedReliableDays: 90, fadedInsufficient: false
  }
  const memPeriods = []
  window.undertow.memorySummary = async p => { memPeriods.push(p); return memSummary }
  window.undertow.memoryTrack = async id => ({ ...memTool, track: memList.find(t => t.id === id) ?? memList[0], timeline: [{ month: '2024-01', plays: 1, seconds: 10 }, { month: '2024-02', plays: 0, seconds: 0 }, { month: '2024-03', plays: 1, seconds: 15 }] })
  window.undertow.memorySearch = async q => q === 'кино' ? {
    tracks: [memTool],
    artists: [{ name: 'Кино', plays: 2, seconds: 25, tracks: 1, firstPlayedAt: 1700000000000, lastPlayedAt: 1700600000000, secondsKnown: true }]
  } : { tracks: [], artists: [] }
  window.undertow.memoryArtist = async name => name === 'Кино' ? {
    name: 'Кино', plays: 2, seconds: 25, tracks: 1, firstPlayedAt: 1700000000000,
    lastPlayedAt: 1700600000000, secondsKnown: true,
    timeline: [{ month: '2024-01', plays: 1, seconds: 10 }, { month: '2024-02', plays: 0, seconds: 0 }, { month: '2024-03', plays: 1, seconds: 15 }]
  } : null
  let memEngine = null
  const memStarted = [], events = [], manualFlags = [], audioInfos = []
  let requestFlush
  window.undertow.memoryStart = async e => { events.push(['start', e]) }
  window.undertow.memoryProgress = async e => { events.push(['progress', e]) }
  window.undertow.memoryEnd = async e => { events.push(['end', e]) }
  window.undertow.onMemoryFlush = cb => { requestFlush = cb; return () => {} }
  window.undertow.memoryFlushed = () => events.push(['flushed'])

  function MemoryHarness() {
    const [currentId, setCurrentId] = React.useState(null)
    const [playing, setPlaying] = React.useState(false)
    React.useEffect(() => {
      const memory = createMemoryRecorder(fail)
      const handlers = new Proxy({
        onError: fail,
        onAudioInfo: info => audioInfos.push(info),
        onStarted: (t, manual) => { memory.start(t); memStarted.push(t.id); manualFlags.push(manual); setCurrentId(t.id) },
        onFinished: n => memory.finish(n),
        onTrackChange: t => setCurrentId(t?.id ?? null),
        onSnapshot: s => { memory.update(s, memEngine); setPlaying(s.playing) }
      }, { get: (t, key) => t[key] ?? (() => {}) })
      memEngine = new AudioEngine(handlers)
      const disconnect = memory.connect(memEngine)
      return () => { disconnect(); memEngine.destroy() }
    }, [])
    const onPlay = (t, list, src) => {
      const playable = list.filter(x => x.playable)
      const at = Math.max(0, playable.findIndex(x => x.id === t.id))
      void memEngine.setQueue(playable, at, src !== 'collection')
    }
    return <MemoryView currentId={currentId} playing={playing} onPlay={onPlay} onToggle={() => { void memEngine.toggle() }}/>
  }
  const memHost = document.createElement('div')
  memHost.className = 'content'
  memHost.style.height = '540px'
  document.body.appendChild(memHost)
  const memRoot = createRoot(memHost)
  memRoot.render(<MemoryHarness/>)
  await until(() => document.querySelector('.memory-page')?.querySelector('.memory-tracks'))
  check(getComputedStyle(document.querySelector('.memory-page')).overflowY === 'auto' &&
    getComputedStyle(document.querySelector('.memory-actions .btn.primary')).borderRadius !== '0px',
    'memory page uses local styles and scrolls')
  document.querySelector('.memory-actions .btn.primary').click()
  await until(() => memEngine && memEngine.started && memStarted.at(-1) === 'A')
  await until(() => memEngine.els[memEngine.active].currentTime > 0.3)
  const firstSource = audioInfos.at(-1)?.source
  check(firstSource?.trackId === 'A' && firstSource.codec === 'PCM' && firstSource.sampleRateHz === 8000 &&
    firstSource.channels === 1 && firstSource.bitrateKbps === 128, 'reported source format stays separate from output')
  check(memEngine.getQueue().length === 2 && memEngine.getQueue().every(t => t.id !== 'D'),
    'memory period selection plays only available tracks in real engine')
  const lockedBtn = document.querySelectorAll('.memory-track')[2].querySelector('.memory-play')
  check(lockedBtn.disabled === true, 'memory unavailable track is disabled')
  document.querySelectorAll('.memory-track')[1].querySelector('.memory-play').click()
  await until(() => memEngine.getIndex() === 1 && memStarted.at(-1) === 'B')
  await until(() => memEngine.els[memEngine.active].currentTime > 0.2)
  check(memStarted.join(',').startsWith('A,B'), 'memory single track switches real playback')
  memEngine.els[memEngine.active].dispatchEvent(new Event('playing'))
  check(memStarted.length === 2, 'duplicate playing does not create another listen')
  const page = document.querySelector('.memory-page')
  check(page.scrollHeight > page.clientHeight && page.scrollWidth <= page.clientWidth, 'memory content fits the viewport')
  document.querySelectorAll('.memory-bar')[8].click()
  await until(() => memPeriods.some(p => p.kind === 'day' && p.date === '2024-03-09'))
  check(document.querySelector('.memory-mode.active').textContent === 'День', 'timeline opens the chosen day')
  await until(() => document.querySelector('.memory-pickers input[type="date"]'))
  const dateInput = document.querySelector('.memory-pickers input[type="date"]')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(dateInput, '2024-03-15')

  dateInput.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => memPeriods.some(p => p.kind === 'day' && p.date === '2024-03-15'))
  check(dateInput.value === '2024-03-15', 'memory date mode requests selected local day')
  document.querySelector('.memory-track-title').click()
  await until(() => document.querySelector('.memory-detail')?.textContent.includes('Впервые в истории'))
  check(document.querySelector('.memory-detail-timeline').children.length === 3, 'track detail shows first date and monthly history')
  const searchInput = document.querySelector('.memory-search input')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(searchInput, 'кино')
  searchInput.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => document.querySelector('.memory-chip'))
  document.querySelector('.memory-chip').click()
  await until(() => document.querySelector('.memory-detail')?.textContent.includes('Динамика интереса по месяцам'))
  check(document.querySelector('.memory-detail').textContent.includes('февр. 2024'),
    'memory artist detail shows monthly dynamics with zero months')
  check(manualFlags.join(',') === 'false,true', 'selection is automatic and individual play is manual')
  await memEngine.toggle()
  check(events.at(-1)[0] === 'progress' && events.at(-1)[1].listenedSeconds > 0, 'pause saves even a short listen')
  memEngine.cycleRepeat()
  memEngine.cycleRepeat()
  memEngine.seek(19.65)
  await memEngine.toggle()
  await until(() => memStarted.length === 3)
  await until(() => memEngine.els[memEngine.active].currentTime > 0.15)
  requestFlush()
  await until(() => events.at(-1)[0] === 'flushed')
  const startsMemory = events.filter(([key]) => key === 'start').map(([, e]) => e.sessionId)
  const endsMemory = events.filter(([key]) => key === 'end').map(([, e]) => e)
  check(audioInfos.at(-1)?.source?.trackId === 'B' && audioInfos.at(-1).source.bitrateKbps === null &&
    audioInfos.at(-1).source.codec === null, 'switching tracks clears unavailable metadata')
  check(audioInfos.at(-1)?.source?.mime === 'audio/wav' && audioInfos.at(-1)?.output?.sampleRateHz > 0,
    'audio info reports actual source and output metadata')
  check(memStarted.join('') === 'ABB' && new Set(startsMemory).size === 3 && endsMemory.length === 3 &&
    endsMemory.every((e, i) => e.sessionId === startsMemory[i] && e.listenedSeconds > 0 && e.listenedSeconds < 5),
    'memory repeats, seeking and quit each commit exactly one real play')
  const soundStyle = document.createElement('style')
  soundStyle.textContent = soundCss
  document.head.appendChild(soundStyle)
  let soundState = defaultSoundSettings()
  function SoundHarness() {
    const [s, setS] = React.useState(soundState)
    return <SoundPanel sound={s} onSound={v => { soundState = v; setS(v) }}
      devices={[{ deviceId: 'default', label: 'Системное устройство', isDefault: true }, { deviceId: 'hp', label: 'Наушники Test', isDefault: false }]}
      outputDeviceId="" onOutputDevice={() => {}} deviceSupported defaultOutput={{ id: 'win-hp', name: 'Windows HP' }}
      audioInfo={{ source: { trackId: 'A', provider: 'local', mime: 'audio/mpeg', container: 'MP3', codec: 'MP3', bitrateKbps: 192, sampleRateHz: null, channels: null, fallback: false, variant: false }, output: { sampleRateHz: 48000, channels: 2, state: 'running', deviceId: '', sinkSupported: true } }}/>
  }
  const soundHost = document.createElement('div')
  soundHost.style.width = '360px'
  document.body.appendChild(soundHost)
  const soundRoot = createRoot(soundHost)
  soundRoot.render(<SoundHarness/>)
  await until(() => document.querySelector('.sound-panel'))
  check(document.querySelector('.sound-graph polyline')?.getAttribute('points')?.length > 20, 'sound panel draws real response graph')
  document.querySelector('.sound-switch input').click()
  await until(() => soundState.profiles.headphones.enabled === true)
  const gainRange = document.querySelector('.sound-band input[aria-label="Низ: усиление, дБ"]')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(gainRange, '4')
  gainRange.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => soundState.profiles.headphones.bands[0].gain === 4)
  check(soundState.profiles.speakers.bands[0].gain === 0, 'headphone and speaker profiles stay independent')
  document.querySelectorAll('.sound-tab')[1].click()
  await until(() => soundState.activeRole === 'speakers')
  check(soundState.deviceProfiles['win-hp'] === 'speakers', 'profile tab assigns the physical default output manually')
  memEngine.setSound({ ...soundState.profiles.headphones, enabled: true, bassBoost: 4, spatial: 0.5 })
  check(memEngine.soundBands?.length === 5 && memEngine.soundBass && memEngine.spatialNodes?.length === 4,
    'engine builds parametric, bass and spatial stages')
  check(soundHost.scrollWidth <= soundHost.clientWidth, 'sound panel fits a narrow settings column')
  await wait(480)
  const hz = [30, 60, 120, 1000, 8000]
  const measured = hz.map(() => 20 * Math.log10(memEngine.soundPreamp.gain.value))
  for (const filter of [...memEngine.soundBands, memEngine.soundBass]) {
    const magnitude = new Float32Array(hz.length)
    filter.getFrequencyResponse(new Float32Array(hz), magnitude, new Float32Array(hz.length))
    magnitude.forEach((v, i) => { measured[i] += 20 * Math.log10(v) })
  }
  const expected = soundResponseDb(memEngine.sound, hz, memEngine.ctx.sampleRate)
  check(measured.every((v,i) => Math.abs(v - expected[i]) < 0.1), 'EQ graph matches Web Audio response within 0.1 dB')
  const [ll, lr, rl, rr] = memEngine.spatialNodes.map(n => n.gain.value)
  check(lr < 0 && Math.abs(rl - lr) < 0.001 && Math.abs(ll + lr - 1) < 0.001 && Math.abs(rr + rl - 1) < 0.001,
    'active spatial stage preserves the center and widens both channels equally')
  const sinkCalls = []
  let elementSink = false
  memEngine.ctx.setSinkId = async id => { sinkCalls.push(id) }
  memEngine.els.forEach(el => { el.setSinkId = async () => { elementSink = true } })
  memEngine.setOutputDevice('hp-test')
  await until(() => sinkCalls.includes('hp-test'))
  check(memEngine.getOutputDeviceId() === 'hp-test' && memEngine.getAppliedOutputDeviceId() === 'hp-test' && !elementSink,
    'engine routes processed audio through AudioContext.setSinkId, not media elements')
  memEngine.ctx.setSinkId = async id => { if (id === 'gone') throw Error('gone'); sinkCalls.push(id) }
  memEngine.setOutputDevice('gone')
  await until(() => memEngine.outputDeviceError === 'fallback' && memEngine.getAppliedOutputDeviceId() === '')
  check(memEngine.getOutputDeviceId() === 'gone', 'failed output keeps preference and falls back to system')
  let finishChange
  memEngine.ctx.setSinkId = async id => {
    if (id === 'slow') await new Promise(resolve => { finishChange = resolve })
    sinkCalls.push(id)
  }
  memEngine.setOutputDevice('slow')
  await until(() => finishChange)
  memEngine.setOutputDevice('skip')
  memEngine.setOutputDevice('last')
  finishChange()
  await until(() => memEngine.getAppliedOutputDeviceId() === 'last')
  check(sinkCalls.at(-1) === 'last' && !sinkCalls.includes('skip'), 'rapid sink changes finish on the requested device')
  memEngine.clearQueue()
  await wait(80)
  check(audioInfos.at(-1)?.source === null && audioInfos.at(-1)?.output?.channels === memEngine.ctx.destination.channelCount,
    'queue clear resets source metadata and reports destination channels')
  soundRoot.unmount()
  soundHost.remove()
  memRoot.unmount()
  memHost.remove()
  style.remove()
  const sourceIds = [], actualStarts = [], missingCards = []
  const player = new AudioEngine({ ...handlers,
    onTrackChange: () => {}, onSnapshot: () => {}, onQueue: () => {}, onQuality: () => {},
    onCopy: () => {}, onSource: () => {}, onRepeat: () => {},
    onAudioInfo: info => { if (info.source) sourceIds.push(info.source.trackId) },
    onStarted: t => actualStarts.push(t.id),
    onSongUnavailable: t => missingCards.push(t.id)
  })
  let missing = false
  let failedSource
  window.undertow.songUnavailable = async id => { failedSource = id }
  window.undertow.resolve = async (id, _fresh, _meta, exact) => {
    if (missing && id === 'A') throw new Error('[song-unavailable]')
    const chosen = id === 'A' && !exact ? 'B' : id
    return { ...stream(chosen), actualTrack: track(chosen) }
  }
  await player.setQueue([track('A'), track('C')], 0, true)
  await until(() => actualStarts.length === 1)
  check(actualStarts[0] === 'B' && sourceIds.at(-1) === 'B' && player.queueTrack().id === 'A',
    'ordinary play records the preferred version while preserving queue identity')
  await player.setQueue([track('A'), track('C')], 0, true, true)
  await until(() => actualStarts.length === 2)
  check(actualStarts[1] === 'A' && sourceIds.at(-1) === 'A' && player.getQueue()[1].id === 'C',
    'explicit card choice bypasses cached preferred stream and preserves queue tail')
  missing = true
  await player.setQueue([track('A'), track('C')], 0)
  check(missingCards[0] === 'A' && actualStarts.length === 2 && !player.playing,
    'missing preferred source requests the card without starting another recording')
  missing = false
  await player.setQueue([track('A'), track('C')], 0)
  await until(() => actualStarts.length === 3)
  player.onHlsFatal(player.loadedInfo[player.active], 'mediaError', 'fixture')
  check(failedSource === 'B' && missingCards.length === 2 && !player.playing,
    'fatal media error reports actual preferred ID without skipping the queue')
  player.destroy()
  urls.forEach(url => URL.revokeObjectURL(url))
}

async function ui() {
  let more, update, local = []
  window.undertow = {
    searchMore: () => new Promise(resolve => { more = resolve }),
    searchAll: async q => ({ tracks: [{ ...track(q), id: 'yt:' + q, artist: 'Artist' }], playlists: [], artists: [], albums: [] }),
    soundcloudSearch: async () => [], searchYoutube: async () => [],
    offlineList: async () => ({ items: local, bytes: 0 }),
    downloadsList: async () => ({ items: [] }), onOfflineProgress: () => () => {},
    onDownloadsState: cb => { update = cb; return () => {} }
  }
  const state = () => JSON.parse(sessionStorage.getItem('undertow.searchState'))
  const container = document.querySelector('main')
  const root = createRoot(container)
  const show = () => root.render(<SearchView currentId={null} playing={false} onPlay={() => {}} onToggle={() => {}}/>)
  async function submit(q) {
    const el = document.querySelector('input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, q)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    await wait(60)
    document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await wait(420)
  }
  function Store() {
    const offline = useOffline(), dl = useDownloads()
    return <div>downloads={dl.items.length} offline={offline.items.length}</div>
  }
  show()
  await until(() => document.querySelector('input'))
  await wait(200)
  await submit('first')
  await until(() => document.querySelector('.search-more'))
  document.querySelector('.search-more').click()
  await until(() => more)
  await submit('second')
  more([track('first extra')])
  await wait(420)
  check(state().query === 'second' && state().tracks.map(t => t.title).join() === 'second', 'late search page ignored')
  root.render(null)
  await until(() => !document.querySelector('input'))
  show()
  await until(() => document.querySelector('input'))
  check(document.querySelector('input').value === 'second', 'search restored after navigation')
  window.undertow.soundcloudSearch = async () => [track('sc success')]
  window.undertow.searchAll = async () => { await wait(35); throw Error('catalog failed') }
  await submit('testquery')
  check(state().scTracks.length === 1 && document.querySelector('.sc-section'), 'partial SoundCloud result visible')
  initStores()
  root.render(<Store/>)
  await wait(100)
  local = [{ track: track('second') }]
  update({ items: [{ id: 'second', track: track('second'), status: 'done' }] })
  await until(() => container.textContent.includes('downloads=1 offline=1'))
  check(true, 'download completion refreshes offline view')
  const batches = []
  window.undertow.downloadsEnqueue = async batch => {
    batches.push(batch.length)
    return { items: [], added: batch.length }
  }
  await enqueueDownloads(Array.from({ length: 451 }, (_, i) => track(String(i))))
  check(batches.join() === '200,200,51', 'bulk download passes every track to IPC')
  window.undertow.flowLast = async () => null
  window.undertow.flowStations = async () => []
  root.render(<FlowView active={false} queue={[]} index={-1} loading={false} playing={false}/>)
  await until(() => document.querySelector('.flow-setup-toggle'))
  document.querySelector('.flow-setup-toggle').click()
  await until(() => document.querySelector('#flow-mood-select'))
  const mood = document.querySelector('#flow-mood-select')
  mood.value = 'energetic'
  mood.dispatchEvent(new Event('change', { bubbles: true }))
  await until(() => JSON.parse(localStorage.getItem('undertow.flowTuning'))?.mood === 'energetic')
  Array.from(document.querySelectorAll('.flow-mode-chip')).find(b => b.textContent.includes('В моменте')).click()
  await until(() => localStorage.getItem('undertow.flowMode') === 'moment')
  check(true, 'flow settings and mode persist')
  const roles = ['forgotten','core', 'recent', 'session', 'adjacent', 'manual', 'top']
  let anchors = roles.map(role => ({ role, track: track(role) }))
  window.undertow.flowDiscoveries = async () => []
  window.undertow.flowInfo = async () => ({ active: true, anchors })
  window.undertow.flowAnchor = async (action, id) => {
    anchors = anchors.flatMap(a => {
      if (a.track.id !== id) return [a]
      if (action === 'pin') return [{ ...a, pinned: !a.pinned }]
      if (action === 'replace') return [{ ...a, track: track('replacement') }]
      if (action === 'remove') return []
      throw Error(action)
    })
    return window.undertow.flowInfo()
  }
  let toast
  root.render(<FlowView active queue={[]} index={-1} loading={false} playing={false} onToast={message => { toast = message }}/>)
  await until(() => document.querySelector('.water-details'))
  document.querySelector('.water-details').open = true
  await until(() => document.querySelectorAll('.flow-anchor').length === roles.length)
  check(roles.every(role => document.querySelector('.flow-anchor-role.role-' + role)?.textContent.trim()),
    'new and restored anchor roles have labels')
  const clickAnchor = label => document.querySelector('.flow-anchor-actions [aria-label="' + label + '"]').click()
  clickAnchor('Учитывать при подборе')
  await until(() => document.querySelector('.flow-anchor.pinned [aria-pressed="true"]'))
  clickAnchor('Открепить трек')
  await until(() => !document.querySelector('.flow-anchor.pinned'))
  check(toast === 'Трек откреплён', 'unpin confirmed')
  const respond = window.undertow.flowAnchor
  window.undertow.flowAnchor = window.undertow.flowInfo
  clickAnchor('Заменить трек')
  await until(() => toast === 'Пока нет подходящей замены')
  window.undertow.flowAnchor = respond
  clickAnchor('Заменить трек')
  await until(() => document.querySelector('.flow-anchor-text b')?.textContent === 'replacement')
  clickAnchor('Убрать трек')
  await until(() => document.querySelectorAll('.flow-anchor').length === roles.length - 1)
  check(!container.textContent.includes('replacement'), 'anchor controls refresh cards after IPC')
  const css = document.createElement('style')
  css.textContent = memoryCss
  document.head.appendChild(css)
  for(const width of [540,960,1300]){
    container.style.width=width+'px'
    const renderSong=i=>root.render(<FlowView active playing actual={{...track('ui'+i),title:i%2?'Название '.repeat(60):'Вода'}}
      loading={false} onNext={()=>{}} onToggle={()=>{}}/>)
    renderSong(0)
    await until(()=>document.querySelector('.water-meta h2')?.textContent==='Вода')
    const skip=document.querySelector('.water-controls [aria-label="Пропустить"]')
    skip.focus()
    const scroller=document.querySelector('.flow-three')
    scroller.style.height="485px"
    scroller.scrollTop=20
    await wait(240)
    const before=skip.getBoundingClientRect()
    const top=scroller.scrollTop
    for(let i=1;i<=10;i++) {
      renderSong(i)
      await until(()=>document.querySelector('.water-art')?.getAttribute('src') && document.querySelector('.water-meta p')?.textContent==='ui'+i)
      const now=skip.getBoundingClientRect()
      const art=document.querySelector('.water-art').getBoundingClientRect()
      const heading=document.querySelector('.water-meta h1').getBoundingClientRect()
      if (heading.left >= art.right && Math.abs(heading.top-art.top)>1)
        throw Error('Flow heading misaligned at '+width)
      if(Math.abs(now.x-before.x)>1 || Math.abs(now.y-before.y)>1 || document.activeElement!==skip || top!==scroller.scrollTop)
        throw Error('unstable controls at '+JSON.stringify([width,before.x,now.x,before.y,now.y,top,scroller.scrollTop,document.activeElement===skip]))
    }
    check(!document.querySelector('.flow-next') && scroller.scrollWidth<=scroller.clientWidth+1,'stable flow controls, focus and scroll at '+width)
  }
  container.style.width=''
  const cardTrack = { ...track('card-a'), title: 'Линия прилива', artist: 'Северный берег', durationSec: 200 }
  const cardLive = { ...cardTrack, id: 'card-b', title: 'Линия прилива (Live)', durationSec: 225 }
  const cardMissing = { ...cardTrack, id: 'card-c', playable: false }
  const cardRemix = { ...cardTrack, id: 'card-d', title: 'Линия прилива (Delta Remix)', durationSec: 243 }
  let cardPref = cardMissing.id
  const variant = (t, source, versionLabel) => ({
    id: t.id, track: t, source, versionLabel, available: t.playable,
    preferred: t.id === cardPref, current: t.id === cardTrack.id, liked: t.id === cardTrack.id
  })
  const cardData = () => ({
    songId: 'test', title: cardTrack.title, artist: cardTrack.artist, versionKind: 'studio', versionLabel: 'Студийная версия',
    sharedStats: true, preferredTrackId: cardPref,
    stats: { plays: 24, seconds: 4356, secondsKnown: true, legacyPlays: 0, likes: 1, firstPlayedAt: 1739192400000, lastPlayedAt: 1766314800000 },
    variants: [variant(cardTrack, 'youtube', 'Студийная версия'), variant(cardLive, 'local', 'Live'),
      variant(cardMissing, 'yandex', 'Студийная версия'), variant(cardRemix, 'soundcloud', 'Delta Remix')],
    suggestion: cardPref === cardMissing.id ? { ...variant(cardTrack, 'youtube', 'Студийная версия'), note: 'То же исполнение' } : null
  })
  const cardCalls = []
  window.undertow.songCard = async () => cardData()
  window.undertow.songCardFind = async () => cardData()
  window.undertow.songCardPreferred = async (_t, track) => { cardCalls.push(['prefer', track?.id ?? null]); cardPref = track?.id ?? null; return cardData() }
  window.undertow.songCardShared = async (_t, shared) => { cardCalls.push(['shared', shared]); return { ...cardData(), sharedStats: shared } }
  const cardPlayed = []
  let opened
  const open = e => { opened = e.detail }
  window.addEventListener('undertow:open-song-card', open)
  root.render(<TrackVersions track={cardTrack} versions={{ loading: false, list: [] }} />)
  await until(() => document.querySelector('.alt-song-card'))
  document.querySelector('.alt-song-card').click()
  check(opened?.id === cardTrack.id, 'theater opens card for the active track')
  opened = null
  root.render(<PlayerBar track={cardTrack} source="soundcloud" volume={0.5} eq={{ enabled: false, gains: Array(10).fill(0) }} />)
  await until(() => document.querySelector('.open-song-card'))
  document.querySelector('.open-song-card').click()
  window.removeEventListener('undertow:open-song-card', open)
  check(opened?.id === cardTrack.id, 'player opens card independently of provider search')
  const seeks = []
  const seekPlayer = track => <PlayerBar track={track} volume={0.5} onSeek={sec => seeks.push(sec)} />
  setProgress(3, 300, 0, cardTrack.id)
  root.render(seekPlayer(cardTrack))
  await until(() => document.querySelector('.player-seek[aria-disabled=false]'))
  const grab = () => document.querySelector('.player-seek').dispatchEvent(new MouseEvent('mousedown', { bubbles:true, clientX:250 }))
  const release = () => window.dispatchEvent(new MouseEvent('mouseup', { clientX:250 }))
  grab()
  await until(() => document.querySelector('.player-progress-tip'))
  const nextTrack = { ...cardTrack, id:'qa:next' }
  setProgress(0, 300, 0, nextTrack.id)
  root.render(seekPlayer(nextTrack))
  await until(() => !document.querySelector('.player-progress-tip'))
  release()
  check(!seeks.length, 'changing tracks cancels an active drag')
  grab()
  await until(() => document.querySelector('.player-progress-tip'))
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape' }))
  release()
  check(!seeks.length, 'Escape cancels the pending seek')
  grab()
  release()
  check(seeks.length === 1, 'a new drag after cancellation seeks exactly once')
  let closed = false
  root.render(<SongCard track={opened} currentId={null} onPlay={t => cardPlayed.push([t.id])} onChange={() => {}} onClose={() => { closed = true }} />)
  await until(() => document.querySelectorAll('.song-card-variant').length === 4)
  const dialog = document.querySelector('.song-card')
  check(dialog.scrollWidth <= dialog.clientWidth && getComputedStyle(dialog).overflowY === 'auto' &&
    document.querySelector('.song-card-suggestion')?.textContent.includes('недоступна'),
    'song card fits the window and shows all sources and replacement')
  console.log('SONG_CARD_READY')
  await wait(400)
  document.querySelector('.song-card-suggestion .song-card-btn').click()
  check(cardPlayed[0] && cardPlayed[0][0] === cardTrack.id, 'song card plays only the chosen record')
  document.querySelectorAll('.song-card-variant')[1].querySelector('.song-choose').click()
  await until(() => cardCalls.some(c => c[0] === 'prefer' && c[1] === cardLive.id))
  document.querySelectorAll('.song-card-modes button')[1].click()
  await until(() => cardCalls.some(c => c[0] === 'shared' && c[1] === false))
  check(true, 'song card preference and separate stats mode are sent to main')
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  check(closed, 'Escape closes the song card')
  console.log('THEATER_SIZE:normal')
  await until(() => innerWidth === 1100)
  const coverUrl = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640">
    <defs>
      <linearGradient id="sky" x2="0.35" y2="1"><stop stop-color="#292454"/><stop offset=".62" stop-color="#ff907a"/><stop offset="1" stop-color="#ffd38d"/></linearGradient>
      <linearGradient id="sea" x2=".3" y2="1"><stop stop-color="#1597ab"/><stop offset="1" stop-color="#051633"/></linearGradient>
    </defs>
    <path fill="url(#sky)" d="M0 0h640v640H0z"/><circle cx="414" cy="275" r="115" fill="#ffefb0"/>
    <path fill="#433861" d="M0 260L135 230 280 363 418 400 640 306V640H0Z"/>
    <path fill="url(#sea)" d="M0 355Q220 447 460 371T730 370V640H0Z"/>
    <path fill="#192745" d="M0 275L128 300 290 465 457 506 640 408V640H0Z"/>
    <path fill="#071229" d="M0 396Q230 622 670 491V640H0Z"/>
  </svg>`)
  const theaterTrack = { ...track('theater-1'), title: 'За горизонтом', artist: 'Тестовый исполнитель', album: 'Вечерний свет', coverUrl }
  setProgress(2, 200, 0, theaterTrack.id)
  window.undertow.lyrics = async () => ({ synced: true, lines: [{ t: 0, text: 'Строка песни' }, { t: 5, text: 'Вторая строка' }] })
  let frames = 0
  let spectrumOk = true
  const spectrumBuf = new Uint8Array(256)
  // Drive reduced-motion changes without modifying the user's Windows settings.
  const realMatch = window.matchMedia
  const motion = Object.assign(new EventTarget(), { matches: false })
  window.matchMedia = query => query.includes('prefers-reduced-motion') ? motion : realMatch.call(window, query)
  const theaterProps = {
    track: theaterTrack, playing: true, resolving: false, duration: 200,
    getSpectrum: out => { frames++; if (!spectrumOk) return false; out.set(spectrumBuf); return true },
    volume: 0.7, quality: 'AAC 128', source: 'youtube', copyLabel: null, versions: null,
    onVersions: () => {}, onPickVersion: () => {}, onAddVersion: () => {}, onRestoreOriginal: () => {},
    queue: [theaterTrack], queueIndex: 0, queueShuffled: false, flowIds: new Set(),
    onQueuePlay: () => {}, onQueueMove: () => {}, onQueueRemove: () => {}, onQueueShuffle: () => {}, onQueueClear: () => {},
    queueOpen: false, onToggleQueue: () => {}, lyricsOpen: false, onToggleLyrics: () => {}, hasLyrics: true,
    normalize: true, onNormalize: () => {}, liked: false, onLike: () => {}, onToggle: () => {}, onNext: () => {}, onPrev: () => {},
    onSeek: () => {}, onVolume: () => {}, onRadio: () => {}, onFlow: () => {}, onAddToPlaylist: () => {}, onClose: () => {}
  }
  root.render(<NowPlaying {...theaterProps} />)
  await until(() => document.querySelectorAll('.immersion-switch-btn').length === 5 && document.querySelector('.immersion-canvas'))
  const modeButtons = [...document.querySelectorAll('.immersion-switch-btn')]
  spectrumBuf.fill(0)
  for (let i = 0; i < 160; i++) spectrumBuf[i] = Math.round(70 + 150 * Math.pow(Math.sin((i + 1) * 0.37), 2) * Math.exp(-i / 90))
  const shot = async name => {
    window.shotReady = false
    console.log('SAVE_IMMERSION:' + name)
    await until(() => window.shotReady)
  }
  const key = (el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  const choose = async mode => {
    const b = modeButtons.find(b => b.dataset.mode === mode)
    b.click()
    await until(() => b.getAttribute('aria-checked') === 'true' && localStorage.getItem('undertow.theaterImmersion') === mode)
  }
  const box = selector => document.querySelector(selector).getBoundingClientRect()
  for (const b of modeButtons) {
    await choose(b.dataset.mode)
    await wait(480)
    check(box('.theater-info').bottom <= box('.theater-dock').top && box('.theater-top').bottom <= box('.theater-info').top,
      'theater layout ' + b.dataset.mode)
    if (b.dataset.mode === 'cinema') {
      await until(() => document.querySelector('.cinema-lyric')?.textContent === 'Строка песни')
      setProgress(6, 200, 0, theaterTrack.id)
      await until(() => document.querySelector('.cinema-lyric')?.textContent === 'Вторая строка')
      check(true, 'cinema follows the actual track progress')
    }
    await shot(b.textContent)
  }
  modeButtons[4].focus()
  key(modeButtons[4], 'ArrowRight')
  await until(() => document.activeElement === modeButtons[0] && modeButtons[0].getAttribute('aria-checked') === 'true')
  check(true, 'arrow key switches modes and wraps keyboard focus')
  await choose('vinyl')
  await until(() => document.querySelector('.vinyl-record'))
  root.render(<NowPlaying {...theaterProps} playing={false} />)
  await until(() => document.querySelector('.theater.paused'))
  await wait(80)
  const pausedFrames = frames
  const disc = document.querySelector('.vinyl-record')
  const angle = getComputedStyle(disc).transform
  console.log('THEATER_SIZE:small')
  await until(() => innerWidth === 1000 && innerHeight === 660)
  await wait(180)
  const canvas = document.querySelector('.immersion-canvas')
  check(frames === pausedFrames && getComputedStyle(disc).transform === angle &&
    canvas.getContext('2d').getImageData(25, 25, 1, 1).data[3] > 0, 'pause and resize preserve the scene and vinyl angle')
  spectrumOk = false
  root.render(<NowPlaying {...theaterProps} queueOpen />)
  await until(() => frames > pausedFrames + 1 && document.querySelector('.theater-panel'))
  await wait(400)
  check(box('.theater-info').bottom <= box('.theater-panel').top && box('.theater-dock').bottom <= innerHeight,
    'resume without spectrum and show queue at minimum window size')
  await shot('очередь')
  motion.matches = true
  motion.dispatchEvent(new Event('change'))
  const stillFrames = frames
  await wait(120)
  check(frames === stillFrames && document.querySelector('.immersion.still'), 'reduced motion suspends rendering')
  motion.matches = false
  motion.dispatchEvent(new Event('change'))
  await until(() => frames > stillFrames)
  Object.defineProperty(document, 'hidden', { value: true, configurable: true })
  document.dispatchEvent(new Event('visibilitychange'))
  const backgroundFrames = frames
  await wait(120)
  check(frames === backgroundFrames, 'hidden theater stops rendering')
  delete document.hidden
  document.dispatchEvent(new Event('visibilitychange'))
  await until(() => frames > backgroundFrames)
  let panelClosed = false
  root.render(<NowPlaying {...theaterProps} escBlocked versions={{ loading: false, list: [] }} onVersions={() => { panelClosed = true }} />)
  await until(() => document.querySelector('.tp-body-versions .alt-song-card'))
  let versionTrack
  window.addEventListener('undertow:open-song-card', e => { versionTrack = e.detail }, { once: true })
  document.querySelector('.tp-body-versions .alt-song-card').click()
  key(window, 'Escape')
  check(versionTrack?.id === theaterTrack.id && !panelClosed, 'theater opens song card and leaves Escape to the modal')
  await choose('cinema')
  window.undertow.lyrics = async () => null
  const next = { ...track('theater-2'), title: 'Без обложки и текста' }
  root.render(<NowPlaying {...theaterProps} track={next} />)
  await until(() => document.querySelector('.cinema-lyric')?.textContent === next.title)
  check(!document.querySelector('.immersion-cinema-bg'), 'track change clears stale lyrics and artwork')
  await choose('vinyl')
  await until(() => document.querySelector('.vinyl-label svg'))
  root.render(null)
  await until(() => !document.querySelector('.theater'))
  await wait(80)
  const stoppedFrames = frames
  await wait(100)
  check(frames === stoppedFrames, 'unmount stops spectrum reads')
  root.render(<NowPlaying {...theaterProps} />)
  await until(() => document.querySelector('.immersion-mode-vinyl'))
  check(true, 'theater restores the chosen mode on reopen')
  let reads=0, amplitude=0
  const spectrum=out=>{reads++;out.fill(amplitude);return true}
  const ocean=(playing,stopped=false,reactivity=1)=><Ocean playing={playing} stopped={stopped} spectrum={spectrum} intensity={100} reactivity={reactivity}/>
  root.render(ocean(true))
  await until(()=>reads>1)
  const crest = document.querySelector('.swell-breathe')
  const glow = document.querySelector('canvas.ocean-glow')
  const ctx = glow.getContext('2d')
  // Sample the rendered overlay. An absent CSS property would also convert to zero.
  const hasGlint = () => {
    const { data } = ctx.getImageData(0, 0, glow.width, glow.height)
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) return true
    return false
  }
  check(!hasGlint(),'silent spectrum produces no glint')
  amplitude=220
  await until(hasGlint)
  const scale = new DOMMatrixReadOnly(getComputedStyle(crest).transform)
  check(scale.m22 > scale.m11,'synthetic bass raises the crest and glint')
  await wait(900)
  check(!hasGlint(), 'steady spectrum does not keep flashing')
  root.render(ocean(true,false,0.45))
  await wait(350)
  root.render(ocean(true))
  await wait(150)
  check(!hasGlint(), 'returning from the queue on a steady tone produces no glint')
  setProgress(88, 200, 0, theaterTrack.id)
  amplitude = 0
  await wait(55)
  amplitude = 220
  await wait(150)
  check(!hasGlint(), 'seeking across different levels does not simulate an impact')
  const idle=async label=>{
    await wait(60)
    const n=reads
    const pose=crest.style.transform
    await wait(200)
    check(reads===n && crest.style.transform===pose,label)
  }
  Object.defineProperty(document,'hidden',{value:true,configurable:true})
  document.dispatchEvent(new Event('visibilitychange'))
  await idle('hidden window suspends the ocean')
  delete document.hidden
  document.dispatchEvent(new Event('visibilitychange'))
  const lastRead=reads
  await until(()=>reads>lastRead)
  root.render(ocean(true,true))
  await idle('theater suspends the ocean')
  root.render(ocean(true))
  motion.matches=true
  motion.dispatchEvent(new Event('change'))
  await idle('system reduced motion freezes the ocean')
  motion.matches=false
  motion.dispatchEvent(new Event('change'))
  root.render(ocean(false))
  await wait(100)
  const pausedReads=reads
  await wait(220)
  check(reads===pausedReads && !hasGlint(),'paused ocean has no simulated beats')
  window.matchMedia = realMatch
  root.unmount()

}
try {
  await audio()
  await ui()
  console.log('PASS')
} catch (e) {
  fail(e)
}
