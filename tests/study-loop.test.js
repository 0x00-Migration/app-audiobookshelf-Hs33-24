import { afterAll, beforeAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Sequelize } from 'sequelize'
import { clientPatches } from '../scripts/build-client.mjs'
import sqlite from '../src/sqlite-compat.cjs'

const root = fileURLToPath(new URL('../', import.meta.url))
let temporary
let PlayerHandler
let LocalAudioPlayer
let NativePlayer
let IntegratedHandler
let Container
let MediaProgress

beforeAll(async () => {
  temporary = mkdtempSync(join(tmpdir(), 'abs-study-loop-'))
  cpSync(join(root, 'upstream/client'), temporary, { recursive: true })
  for (const name of clientPatches) {
    const patch = spawnSync('patch', ['-p1', '--batch', '--forward', '--fuzz=0', '-i', join(root, 'patches', name)], {
      cwd: temporary,
      encoding: 'utf8'
    })
    if (patch.status !== 0) throw new Error(`Patch failed: ${name}\n${patch.stdout}${patch.stderr}`)
  }

  const source = readFileSync(join(temporary, 'players/PlayerHandler.js'), 'utf8')
    .replace(/^import LocalAudioPlayer from '.+'$/m, 'export class LocalAudioPlayer {}')
    .replace(/^import (\w+) from '\.\/\w+'$/gm, 'const $1 = class {}')
  ;({ default: PlayerHandler, LocalAudioPlayer } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`))
  // Keep the actual direct-play adapter and handler connected; replace only the
  // out-of-scope HLS engine and remote Cast receiver at the test boundary.
  const players = join(temporary, 'players')
  const nativeSource = readFileSync(join(players, 'LocalAudioPlayer.js'), 'utf8')
    .replace(/^import Hls from '.+'$/m, 'const Hls = { isSupported: () => false }')
  writeFileSync(join(players, 'NativePlayer.fixture.mjs'), nativeSource)
  ;({ default: NativePlayer } = await import(pathToFileURL(join(players, 'NativePlayer.fixture.mjs')).href))
  writeFileSync(join(players, 'CastPlayer.fixture.mjs'), `
    import EventEmitter from 'events'
    export default class extends EventEmitter {
      playableMimeTypes = []
      set() {}
      destroy() {}
      getCurrentTime() { return 0 }
      getDuration() { return 40 }
    }`)
  const integrated = readFileSync(join(players, 'PlayerHandler.js'), 'utf8')
    .replace("from './LocalAudioPlayer'", "from './NativePlayer.fixture.mjs'")
    .replace("from './CastPlayer'", "from './CastPlayer.fixture.mjs'")
    .replace("from './AudioTrack'", "from './AudioTrack.js'")
  writeFileSync(join(players, 'IntegratedHandler.fixture.mjs'), integrated)
  ;({ default: IntegratedHandler } = await import(pathToFileURL(join(players, 'IntegratedHandler.fixture.mjs')).href))

  const vue = readFileSync(join(temporary, 'components/app/MediaPlayerContainer.vue'), 'utf8')
    .split('<script>')[1].split('</script>')[0]
    .replace(/^import PlayerHandler from '.+'$/m, 'const PlayerHandler = class {}')
    .replace(/^import \{ runChiefPlayback \} from '.+'$/m, '')
  ;({ default: Container } = await import(`data:text/javascript;base64,${Buffer.from(vue).toString('base64')}`))

  // Load a private model class so its Sequelize association bindings do not
  // mutate the packaged Server module used by the other regression files.
  const server = join(temporary, 'completion-model')
  mkdirSync(join(server, 'models'), { recursive: true })
  const require = createRequire(import.meta.url)
  const model = readFileSync(join(root, 'upstream/server/models/MediaProgress.js'), 'utf8')
    .replace("require('sequelize')", `require(${JSON.stringify(require.resolve('sequelize'))})`)
  writeFileSync(join(server, 'models/MediaProgress.cjs'), model)
  symlinkSync(join(root, '.dopame-build/server/server/Logger.js'), join(server, 'Logger.js'))
  symlinkSync(join(root, '.dopame-build/server/server/utils'), join(server, 'utils'))
  MediaProgress = require(join(server, 'models/MediaProgress.cjs'))
})

afterAll(() => {
  if (temporary) rmSync(temporary, { recursive: true, force: true })
})

test('an automatic A–B rewind leaves a chief attempt alone; a manual seek supersedes it', () => {
  const f = integratedFixture()
  let superseded = 0
  f.handler.chiefPlayback = { supersede: () => { superseded++ } }
  try {
    expect(f.handler.startStudyLoop(8, 19)).toBeNull()
    f.native.seeked(8)
    f.native.clock(19.8)
    expect(f.handler.pendingSeek?.study).toBe(true)
    expect(superseded).toBe(0)

    f.handler.seek(12)
    expect(superseded).toBe(1)
    expect(f.handler.studyLoop).toBeNull()
  } finally {
    f.dispose()
  }
})

function fixture({ confirmed = 40, actual = confirmed, duration = 120, settings = {}, mediaType = 'book', finished = false } = {}) {
  let observedTime = actual
  const writes = []
  const seeks = []
  const warnings = []
  const handler = new PlayerHandler({
    $store: {
      state: { libraries: { libraries: [{ id: 'library', settings }] } },
      getters: { 'user/getUserMediaProgress': () => ({ isFinished: finished }) },
      commit() {}
    },
    $axios: { async $post(path, data) {
      writes.push({ path, data })
      return { mediaProgress: { id: 'progress', currentTime: data.currentTime } }
    } },
    $config: {},
    $constants: { PlayMethod: { DIRECTPLAY: 1 } },
    setMediaSession() {},
    setCurrentTime() {},
    setPlaying() {},
    setDuration() {},
    mediaFinished() { throw new Error('Loop boundary must not finish the book') },
    showStudyLoopFailure() { warnings.push('loop failure') },
    showFailedProgressSyncs() {}
  })
  handler.libraryItem = { id: 'book', libraryId: 'library', mediaType }
  handler.player = Object.assign(new LocalAudioPlayer(), {
    set() {},
    destroy() {},
    pause() {},
    seek(time, playing) { seeks.push({ time, playing }) },
    getDuration: () => duration,
    getCurrentTime: () => observedTime ?? 0,
    getConfirmedPlaybackTime: () => observedTime,
    setPlaybackRate() {}
  })
  handler.prepareSession({ id: 'sample', progressEpoch: 2, currentTime: confirmed, playMethod: 1, audioTracks: [] })
  handler.playerStateChange('LOADED')
  return {
    handler, writes, seeks, warnings,
    clock(time, playing = true) {
      observedTime = time
      handler.studyPlaybackClock(time, playing)
    },
    observed(time) { observedTime = time },
    land(time) {
      observedTime = time
      handler.finishStudySeek(handler.pendingSeek?.token, time)
    },
    playing() {
      handler.playerStateChange('PLAYING')
      handler.stopPlayInterval()
    }
  }
}

test('three real clock crossings rewind playback without independent progress writes or a lower saved position', async () => {
  const f = fixture()
  try {
    f.playing()
    expect(f.handler.startStudyLoop(8, 12)).toBeNull()
    expect(f.seeks).toEqual([{ time: 8, playing: true }])
    for (let i = 0; i < 3; i++) {
      f.clock(8) // a coincidental timestamp cannot complete a native seek
      expect(f.handler.pendingSeek.study).toBe(true)
      f.land(7.5)
      f.clock(10)
      f.clock(12)
      f.clock(16) // old track/decoder has not landed at A
      expect(f.seeks).toHaveLength(i + 2)
    }
    expect(f.writes).toEqual([])
    expect(await f.handler.sendProgressSync(8)).toBe(true)
    f.handler.pause()
    f.handler.playerStateChange('PAUSED')
    expect(await f.handler.closePlayer()).toBe(true)
    expect(f.writes.map(({ data }) => [data.epoch, data.seq, data.currentTime])).toEqual([[2, 1, 40], [2, 2, 40], [2, 3, 40]])
  } finally {
    f.handler.resetPlayer()
  }
})

test('only naturally advancing confirmed media can raise saved progress before a manual drag supersedes the loop', async () => {
  const f = fixture({ confirmed: 9, actual: 9 })
  try {
    f.playing()
    expect(f.handler.startStudyLoop(10, 14)).toBeNull()
    f.clock(70) // stale current-time update while a different track is loading
    f.land(9.5)
    f.clock(12.5)
    f.clock(14.1)
    expect(await f.handler.sendProgressSync(10)).toBe(true)
    expect(f.writes.at(-1).data.currentTime).toBe(12.5)
    f.handler.cancelStudyLoop()
    f.land(10)
    expect(await f.handler.sendProgressSync(10)).toBe(true)
    expect(f.writes.at(-1).data.currentTime).toBe(12.5)
    f.clock(15)
    expect(await f.handler.sendProgressSync(15)).toBe(true)
    expect(f.writes.at(-1).data.currentTime).toBe(15)
    f.handler.seek(4)
    f.observed(4)
    f.handler.finishSeek(4)
    expect(f.writes.at(-1).data.currentTime).toBe(4)
  } finally {
    f.handler.resetPlayer()
  }
})

test('pause does not start a rewind and the effective book completion threshold bounds B', () => {
  const f = fixture({ duration: 60, confirmed: 3, settings: { markAsFinishedPercentComplete: 75, markAsFinishedTimeRemaining: 20 } })
  const short = fixture({ duration: 2, confirmed: 0 })
  const episode = fixture({ mediaType: 'podcast' })
  try {
    expect(f.handler.studyLoopEndLimit).toBe(44.999)
    expect(f.handler.startStudyLoop(12, 45.1)).toBe('StudyLoopInvalidRange')
    expect(f.handler.startStudyLoop(12, 13.99)).toBe('StudyLoopInvalidRange')
    expect(short.handler.startStudyLoop(0, 2)).toBe('StudyLoopNotReady')
    expect(episode.handler.startStudyLoop(9, 13)).toBe('StudyLoopNotReady')
    expect(f.handler.startStudyLoop(12, 45)).toBe('StudyLoopInvalidRange')
    expect(f.handler.startStudyLoop(12, 44.999)).toBeNull()
    f.clock(3, false)
    expect(f.seeks).toEqual([])
    f.playing()
    f.clock(4)
    expect(f.seeks).toEqual([{ time: 12, playing: true }])
  } finally {
    f.handler.resetPlayer()
    short.handler.resetPlayer()
    episode.handler.resetPlayer()
  }
})

test('a target that never lands times out and shows failure without publishing the jump target', async () => {
  const f = fixture()
  try {
    f.playing()
    expect(f.handler.startStudyLoop(8, 12)).toBeNull()
    f.clock(50)
    await Bun.sleep(5100)
    expect(f.handler.studyLoop).toBeNull()
    expect(f.handler.pendingSeek).toBeNull()
    expect(f.warnings).toEqual(['loop failure'])
    expect(f.writes).toEqual([])
  } finally {
    f.handler.resetPlayer()
  }
}, 8000)

test('a stale acknowledgement cannot replace the last confirmed playback position', async () => {
  const f = fixture()
  try {
    const older = Promise.withResolvers()
    f.handler.ctx.$axios.$post = (path, data) => data.seq === 1 ? older.promise : Promise.resolve({
      mediaProgress: { id: 'progress', currentTime: 35 }
    })
    const first = f.handler.sendProgressSync(80)
    const second = f.handler.sendProgressSync(35)
    await second
    expect(f.handler.startStudyLoop(8, 12)).toBe('StudyLoopNotReady')
    older.resolve({ mediaProgress: { id: 'progress', currentTime: 80 } })
    await first
    expect(f.handler.startStudyLoop(8, 12)).toBeNull()
    expect(f.handler.studySafeProgress(0)).toBe(35)
    f.handler.markSessionUnavailable()
    expect(f.handler.studyLoop).toBeNull()
    expect(f.handler.studySafeProgress(0)).toBe(0)
  } finally {
    f.handler.resetPlayer()
  }
})

test('native track loads and media seeking cannot be observed as a confirmed book clock', () => {
  const native = Object.create(NativePlayer.prototype)
  native.audioTracks = [{ startOffset: 0 }, { startOffset: 30 }]
  native.currentTrackIndex = 1
  native.player = { currentTime: 7.25, readyState: 1, seeking: false, paused: false }
  native.loadingTrack = true
  const clock = []
  native.on('clock', (time, playing) => clock.push([time, playing]))

  native.evtTimeupdate()
  native.loadingTrack = false
  native.evtTimeupdate()
  native.player.readyState = 2
  native.player.seeking = true
  native.evtTimeupdate()
  expect(clock).toEqual([])

  native.player.seeking = false
  native.evtTimeupdate()
  native.player.paused = true
  native.evtTimeupdate()
  expect(clock).toEqual([[37.25, true], [37.25, false]])
})

class MediaElement extends EventTarget {
  paused = true
  ended = false
  pauseOnLoad = false
  deferSeek = false
  readyState = 0
  seeking = false
  src = ''
  currentSrc = ''
  position = 0
  style = {}

  get currentTime() { return this.position }
  set currentTime(value) {
    if (value === this.position) return
    if (!this.deferSeek) this.position = value
    this.seeking = true
  }

  canPlayType(type) { return type === 'audio/mpeg' ? 'probably' : '' }
  remove() {}

  load() {
    const wasPlaying = !this.paused
    this.readyState = 0
    this.seeking = false
    this.ended = false
    this.position = 0
    this.paused = true
    if (wasPlaying && this.pauseOnLoad) this.dispatchEvent(new Event('pause'))
  }

  play() {
    this.paused = false
    this.dispatchEvent(new Event('play'))
  }

  pause() {
    this.paused = true
    this.dispatchEvent(new Event('pause'))
  }

  loaded() {
    if (this.currentSrc !== this.src) this.position = 0
    this.currentSrc = this.src
    this.readyState = 1
    this.dispatchEvent(new Event('loadedmetadata'))
    this.readyState = 2
    this.dispatchEvent(new Event('loadeddata'))
  }

  seeked(position) {
    this.position = position
    this.seeking = false
    this.ended = false
    this.dispatchEvent(new Event('seeked'))
  }

  clock(position) {
    this.position = position
    this.dispatchEvent(new Event('timeupdate'))
  }

  end() {
    this.ended = true
    this.dispatchEvent(new Event('ended'))
  }
}

function integratedFixture({ confirmed = 4 } = {}) {
  const originalDocument = globalThis.document
  const native = new MediaElement()
  globalThis.document = {
    visibilityState: 'visible',
    getElementById: () => null,
    createElement: () => native,
    body: { appendChild() {} }
  }

  const book = { id: 'book', libraryId: 'library', mediaType: 'book' }
  const base = {
    id: 'original-session', progressEpoch: 2, currentTime: confirmed, playMethod: 1,
    libraryItem: book, audioTracks: [{ index: 0, startOffset: 0, duration: 20 }, { index: 1, startOffset: 20, duration: 20 }]
  }
  const requests = []
  const warnings = []
  const timestamps = []
  const handler = new IntegratedHandler({
    $store: {
      state: { globals: {}, libraries: { libraries: [{ id: 'library', settings: {} }] } },
      commit() {}
    },
    $config: {},
    $constants: { PlayMethod: { DIRECTPLAY: 1 } },
    $axios: { async $post(path, data) {
      requests.push({ path, data })
      if (path.startsWith('/api/items/')) {
        return { ...base, id: 'next-session', progressEpoch: 3, currentTime: 3, playMethod: data.forceTranscode ? 2 : 1 }
      }
      return { mediaProgress: { id: 'progress', currentTime: data.currentTime } }
    } },
    setCurrentTime(time) { timestamps.push(time) },
    setDuration() {},
    setMediaSession() {},
    setPlaying() {},
    showStudyLoopFailure() { warnings.push('loop failure') },
    showFailedProgressSyncs() { warnings.push('save failed') },
    mediaFinished() { warnings.push('queue advanced') }
  })
  handler.getDeviceId = () => 'fixture'
  handler.prepareOpenSession(base, 2)
  native.loaded()
  if (native.seeking) native.seeked(confirmed - handler.player.currentTrack.startOffset)
  native.play()
  handler.stopPlayInterval()

  return {
    handler, native, book, requests, warnings, timestamps, base,
    dispose() {
      handler.resetPlayer()
      if (originalDocument === undefined) delete globalThis.document
      else globalThis.document = originalDocument
    }
  }
}

test('the real local adapter confirms a cross-track 2x loop only after the requested source has decoded', () => {
  const f = integratedFixture()
  try {
    expect(f.native.playbackRate).toBe(2)
    expect(f.handler.startStudyLoop(6, 25)).toBeNull()
    f.native.seeked(5.4) // an actual decoder landing before A by over 250 ms
    expect(f.handler.pendingSeek).toBeNull()
    f.native.clock(10)
    f.native.end() // ordinary first-track boundary
    f.native.loaded()
    expect(f.handler.player.currentTrackIndex).toBe(1)
    f.native.clock(5.05) // B on the second track asks the adapter to load track zero
    const token = f.handler.pendingSeek.token
    expect(f.handler.player.currentTrackIndex).toBe(0)

    f.native.seeked(6) // obsolete source and convenient clock, neither proves a seek
    f.native.dispatchEvent(new Event('loadedmetadata'))
    expect(f.handler.pendingSeek.token).toBe(token)
    f.native.currentSrc = ''
    f.native.dispatchEvent(new Event('loadedmetadata'))
    f.native.seeked(6)
    expect(f.handler.pendingSeek.token).toBe(token)
    f.native.loaded()
    expect(f.handler.pendingSeek.token).toBe(token)
    f.native.clock(6.2) // timeupdate during the seek is not a completion event
    f.native.dispatchEvent(new Event('loadedmetadata')) // repeated metadata may not move it back to 6
    expect(f.native.currentTime).toBe(6.2)
    expect(f.handler.pendingSeek.token).toBe(token)
    f.native.seeked(5.35)
    expect(f.handler.pendingSeek).toBeNull()
    expect(f.handler.studyLoop.lastClock).toBe(5.35)
    expect(f.handler.studyProgressFloor).toBe(10)
    expect(f.requests).toEqual([])
    expect(f.warnings).toEqual([])
  } finally {
    f.dispose()
  }
})

test('cross-track landing at exactly zero can complete from matching metadata and decoded data without seeked', () => {
  const f = integratedFixture({ confirmed: 22 })
  try {
    expect(f.handler.startStudyLoop(0, 10)).toBeNull()
    expect(f.handler.player.currentTrackIndex).toBe(0)
    expect(f.handler.pendingSeek.study).toBe(true)
    f.native.loaded()
    expect(f.handler.pendingSeek).toBeNull()
    expect(f.handler.studyLoop.lastClock).toBe(0)
    expect(f.handler.studyProgressFloor).toBe(22)
  } finally {
    f.dispose()
  }
})

test('starting a loop preserves unsynced natural progress and a manual drag invalidates its in-flight token', async () => {
  const f = integratedFixture()
  try {
    f.native.clock(5)
    f.native.clock(16)
    expect(f.handler.startStudyLoop(8, 12)).toBeNull()
    const oldToken = f.handler.pendingSeek.token
    expect(f.handler.studyProgressFloor).toBe(16)
    expect(await f.handler.sendProgressSync(8)).toBe(true)
    expect(f.requests.at(-1).data.currentTime).toBe(16)

    f.handler.seek(3)
    expect(f.handler.studyLoop).toBeNull()
    expect(f.handler.player.studySeek).toBeNull()
    f.handler.finishStudySeek(oldToken, 8)
    expect(f.handler.pendingSeek.target).toBe(3)
    f.native.seeked(3)
    expect(f.requests.at(-1).data.currentTime).toBe(3)
  } finally {
    f.dispose()
  }
})

test('a book prepare closes at the held floor and drops callbacks from an old playback session', async () => {
  const f = integratedFixture()
  try {
    expect(f.handler.startStudyLoop(8, 12)).toBeNull()
    const oldToken = f.handler.pendingSeek.token
    f.handler.libraryItem = { ...f.book, id: 'second-book' }
    await f.handler.prepare()
    expect(f.handler.currentSessionId).toBe('next-session')
    expect(f.handler.studyProgressFloor).toBeNull()
    expect(f.handler.studyLoop).toBeNull()
    expect(f.handler.pendingSeek).toBeNull()
    f.handler.finishStudySeek(oldToken, 8)
    expect(f.requests.map(({ path }) => path)).toEqual(['/api/session/original-session/close', '/api/items/second-book/play'])
    expect(f.requests[0].data.currentTime).toBe(4)
  } finally {
    f.dispose()
  }
})

test('the HLS fallback and stream reset remove loop state and stale confirmation authority', async () => {
  const f = integratedFixture()
  const reload = Promise.withResolvers()
  try {
    expect(f.handler.startStudyLoop(8, 12)).toBeNull()
    const token = f.handler.pendingSeek.token
    const prepare = f.handler.prepare.bind(f.handler)
    f.handler.prepare = (forceTranscode) => prepare(forceTranscode).then(reload.resolve, reload.reject)
    f.native.dispatchEvent(new Event('error'))
    await reload.promise
    expect(f.requests.at(-1).data.forceTranscode).toBe(true)
    expect(f.handler.studyLoop).toBeNull()
    expect(f.handler.pendingSeek).toBeNull()
    f.handler.finishStudySeek(token, 8)

    // Exercise the reload state after the HLS media has become ready; the
    // external engine remains a test double and no HLS content is decoded.
    f.native.loaded()
    if (f.native.seeking) f.native.seeked(3)
    f.native.play()
    f.handler.stopPlayInterval()
    expect(f.handler.startStudyLoop(8, 12)).toBeNull()
    let resetPosition
    f.handler.player.resetStream = (position) => { resetPosition = position }
    f.handler.resetStream(2, 'next-session')
    expect(resetPosition).toBe(2)
    expect(f.handler.studyLoop).toBeNull()
    expect(f.handler.pendingSeek).toBeNull()
    expect(f.handler.player.studySeek).toBeNull()
    expect(f.warnings).toEqual(['loop failure'])
  } finally {
    f.dispose()
  }
})

test('switching to the cast path cancels local study state and ignores the prior player events', async () => {
  const f = integratedFixture()
  const switched = Promise.withResolvers()
  try {
    expect(f.handler.startStudyLoop(8, 12)).toBeNull()
    const retired = f.handler.player
    const oldToken = f.handler.pendingSeek.token
    const prepare = f.handler.prepare.bind(f.handler)
    f.handler.prepare = () => prepare().then(switched.resolve, switched.reject)
    f.handler.ctx.$store.state.globals.isCasting = true
    f.handler.switchPlayer()
    await switched.promise
    f.handler.playerStateChange('LOADED')
    retired.emit('studyseeked', oldToken, 8)
    retired.emit('finished')
    expect(f.handler.studyLoop).toBeNull()
    expect(f.handler.pendingSeek).toBeNull()
    expect(f.handler.startStudyLoop(8, 12)).toBe('StudyLoopNotReady')
    expect(f.warnings).toEqual([])
  } finally {
    f.dispose()
  }
})

test('unexpected terminal playback and session loss never advance the queue or write a synthetic endpoint', () => {
  const f = integratedFixture()
  try {
    expect(f.handler.startStudyLoop(8, 12)).toBeNull()
    f.native.seeked(8)
    f.handler.player.currentTrackIndex = 1
    f.native.end()
    expect(f.handler.studyLoop).toBeNull()
    expect(f.handler.pendingSeek).toBeNull()
    expect(f.requests).toEqual([])
    expect(f.warnings).toEqual(['loop failure'])

    f.handler.markSessionUnavailable()
    expect(f.handler.studyProgressFloor).toBeNull()
    expect(f.handler.startStudyLoop(8, 12)).toBe('StudyLoopNotReady')
    const modal = { showStudyLoopModal: true }
    Container.watch['playerHandler.sessionExpired'].call(modal, true)
    expect(modal.showStudyLoopModal).toBe(false)
  } finally {
    f.dispose()
  }
})

test('finished and near-completion books have an explicit playback state reason before range validation', () => {
  const finished = fixture({ confirmed: 0, finished: true })
  const near = fixture({ confirmed: 111 })
  const modest = fixture({ confirmed: 60 })
  try {
    expect(finished.handler.startStudyLoop(8, 12)).toBe('StudyLoopFinished')
    expect(near.handler.startStudyLoop(8, 12)).toBe('StudyLoopNearCompletion')
    expect(modest.handler.startStudyLoop(8, 12)).toBeNull()
    expect(modest.handler.studyProgressFloor).toBe(60)
    modest.handler.ctx.$store.state.libraries = {}
    expect(modest.handler.studyLoopEndLimit).toBeNull()
  } finally {
    finished.handler.resetPlayer()
    near.handler.resetPlayer()
    modest.handler.resetPlayer()
  }
})

test('the real study form parses dot and comma decimals and rejects other syntax without handing it to playback', () => {
  for (const [a, b, expected] of [
    ['0', '2.5', [0, 2.5]], ['2,5', '9.5', [2.5, 9.5]], ['.5', ',8', [0.5, 0.8]],
    ['1e1', '20', null], ['0x2', '20', null], ['-1', '20', null], ['', '20', null], ['8.1.2', '20', null]
  ]) {
    let values = null
    const modal = {
      studyLoopStart: a, studyLoopEnd: b, showStudyLoopModal: true,
      playerHandler: { startStudyLoop(...parsed) {
        values = parsed
        return parsed[1] - parsed[0] < 2 ? 'StudyLoopInvalidRange' : null
      } }
    }
    Container.methods.startStudyLoop.call(modal)
    expect(values).toEqual(expected)
    expect(modal.showStudyLoopModal).toBe(!expected || expected[1] - expected[0] < 2)
  }
})

test('client completion margin survives real MediaProgress SQLite updates under percent and seconds policies', async () => {
  const db = new Sequelize({ dialect: 'sqlite', dialectModule: sqlite, storage: join(temporary, 'study-finish.sqlite'), logging: false })
  const bookModel = db.define('book', {})
  db.define('podcastEpisode', {})
  const userModel = db.define('user', {})
  MediaProgress.init(db)
  try {
    await db.sync()
    const user = await userModel.create()
    for (const [duration, threshold, settings] of [
      [73.337, 73.337 * (73.3 / 100), { markAsFinishedPercentComplete: 73.3, markAsFinishedTimeRemaining: 18 }],
      [72.293, 72.293 - 10, { markAsFinishedTimeRemaining: 10 }]
    ]) {
      const f = fixture({ confirmed: 12, actual: 12, duration, settings })
      try {
        const book = await bookModel.create()
        const media = await MediaProgress.create({ userId: user.id, mediaItemId: book.id, mediaItemType: 'book', currentTime: 12, duration, isFinished: false })
        f.handler.ctx.$axios.$post = async (path, { currentTime }) => {
          return { mediaProgress: await media.applyProgressUpdate({ currentTime, duration, ...settings }) }
        }
        const limit = f.handler.studyLoopEndLimit
        expect(limit).toBeLessThan(threshold)
        expect(f.handler.startStudyLoop(8, threshold)).toBe('StudyLoopInvalidRange')
        expect(f.handler.startStudyLoop(8, limit)).toBeNull()
        f.playing()
        f.clock(limit)
        expect(await f.handler.sendProgressSync(limit)).toBe(true)
        const saved = await MediaProgress.findByPk(media.id)
        expect(saved.currentTime).toBe(limit)
        expect(saved.isFinished).toBe(false)

        // The same model really can finish at the other side of the boundary.
        await media.applyProgressUpdate({ currentTime: threshold + 0.01, duration, ...settings })
        expect((await MediaProgress.findByPk(media.id)).isFinished).toBe(true)
      } finally {
        f.handler.resetPlayer()
      }
    }
  } finally {
    await db.close()
  }
})

test('queued ended while a same-track loop seek is pending cannot steal the next source transition', () => {
  const f = integratedFixture()
  try {
    expect(f.handler.startStudyLoop(8, 19)).toBeNull()
    f.native.seeked(8)
    f.native.clock(19.5)
    const pending = f.handler.pendingSeek
    f.native.end() // race: nonfinal track ends while its A seek is running
    expect(f.handler.player.currentTrackIndex).toBe(0)
    expect(f.handler.pendingSeek).toBe(pending)
    expect(f.handler.player.loadingTrack).toBe(false)

    f.native.seeked(7.8)
    expect(f.handler.pendingSeek).toBeNull()
    f.native.dispatchEvent(new Event('ended')) // queued event after the decoder left EOF
    expect(f.handler.player.currentTrackIndex).toBe(0)
    expect(f.handler.studyLoop.lastClock).toBe(7.8)

    f.handler.cancelStudyLoop()
    f.native.end() // a genuine ordinary end still loads the following track
    expect(f.handler.player.currentTrackIndex).toBe(1)
    f.native.loaded()
    expect(f.handler.player.loadingTrack).toBe(false)
    expect(f.native.paused).toBe(false)
    expect(f.warnings).toEqual([])
  } finally {
    f.dispose()
  }
})

test('a failed study jump on a genuinely ended nonfinal source resumes the following track after timeout', async () => {
  const f = integratedFixture()
  try {
    expect(f.handler.startStudyLoop(8, 19)).toBeNull()
    f.native.seeked(8)
    f.native.clock(19.8)
    f.native.end()
    expect(f.handler.player.currentTrackIndex).toBe(0)

    await Bun.sleep(5100)
    expect(f.handler.pendingSeek).toBeNull()
    expect(f.handler.studyLoop).toBeNull()
    expect(f.handler.player.currentTrackIndex).toBe(1)
    expect(f.handler.player.studySeek).toBeNull()
    f.native.loaded()
    expect(f.handler.player.loadingTrack).toBe(false)
    expect(f.native.paused).toBe(false)
    expect(f.requests).toEqual([])
    expect(f.warnings).toEqual(['loop failure'])
  } finally {
    f.dispose()
  }
}, 8000)

test('cross-track load and synthetic pause preserve the held UI time and only explicit pause saves', () => {
  const f = integratedFixture({ confirmed: 24 })
  try {
    expect(f.handler.startStudyLoop(18, 25)).toBeNull()
    f.native.pauseOnLoad = true
    f.native.deferSeek = true
    const uiStart = f.timestamps.length
    f.native.clock(5.2)
    expect(f.handler.player.currentTrackIndex).toBe(0)
    expect(f.native.currentTime).toBe(0)
    expect(f.handler.pendingSeek.study).toBe(true)
    f.native.loaded()
    expect(f.native.currentTime).toBe(0)
    expect(f.handler.pendingSeek.study).toBe(true)
    const beforeConfirmation = f.timestamps.slice(uiStart)
    expect(beforeConfirmation.length).toBeGreaterThanOrEqual(3)
    expect(beforeConfirmation.every((time) => time === 25.2)).toBe(true)
    expect(f.requests).toEqual([])

    f.handler.pause()
    expect(f.requests.map(({ path, data }) => [path, data.currentTime])).toEqual([['/api/session/original-session/sync', 24]])
    f.native.seeked(17.8)
    expect(f.timestamps.at(-1)).toBe(17.8)
    expect(f.requests).toHaveLength(1)
  } finally {
    f.dispose()
  }
})

test('repeated native track starts do not reset the five-second loop progress checkpoint', () => {
  const f = integratedFixture()
  const systemPerformance = globalThis.performance
  const systemSetInterval = globalThis.setInterval
  let now = 1000
  let playbackTick
  globalThis.performance = { now: () => now }
  globalThis.setInterval = (callback, delay, ...args) => {
    if (delay !== 1000) return systemSetInterval(callback, delay, ...args)
    playbackTick = callback
    return systemSetInterval(() => {}, delay)
  }
  try {
    expect(f.handler.startStudyLoop(18, 25)).toBeNull()
    f.native.seeked(18)
    now = 3100
    f.native.clock(19.8)
    f.native.end()
    f.native.loaded() // normal forward track load resets the interval, not the loop checkpoint
    now = 4900
    f.native.clock(5.15)
    f.native.loaded() // loop seek back across the same track boundary
    f.native.seeked(17.7)
    now = 6300
    playbackTick()
    expect(f.requests.map(({ path, data }) => [path, data.currentTime])).toEqual([
      ['/api/session/original-session/sync', 19.8]
    ])
  } finally {
    globalThis.performance = systemPerformance
    globalThis.setInterval = systemSetInterval
    f.dispose()
  }
})
