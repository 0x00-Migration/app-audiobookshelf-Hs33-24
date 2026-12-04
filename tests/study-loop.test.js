import { afterAll, beforeAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const clientPatches = [
  'client-folders.patch',
  'client-request-errors.patch',
  'client-playback-progress.patch',
  'client-desktop-tables.patch',
  'client-desktop-layout.patch',
  'client-study-loop.patch'
]
let temporary
let PlayerHandler
let LocalAudioPlayer
let NativePlayer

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
  const nativeSource = readFileSync(join(temporary, 'players/LocalAudioPlayer.js'), 'utf8')
    .replace(/^import Hls from '.+'$/m, 'const Hls = {}')
  ;({ default: NativePlayer } = await import(`data:text/javascript;base64,${Buffer.from(nativeSource).toString('base64')}`))
})

afterAll(() => {
  if (temporary) rmSync(temporary, { recursive: true, force: true })
})

function fixture({ confirmed = 40, actual = confirmed, duration = 120, settings = {}, mediaType = 'book' } = {}) {
  let observedTime = actual
  const writes = []
  const seeks = []
  const warnings = []
  const handler = new PlayerHandler({
    $store: {
      state: { libraries: { libraries: [{ id: 'library', settings }] } },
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
      f.clock(8)
      f.clock(10)
      f.clock(12)
      f.clock(16) // old track/decoder has not landed at A
      expect(f.seeks).toHaveLength(i + 2)
    }
    expect(f.writes).toEqual([])
    expect(await f.handler.sendProgressSync(8)).toBe(true)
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
    f.clock(10)
    f.clock(12.5)
    f.clock(14.1)
    expect(await f.handler.sendProgressSync(10)).toBe(true)
    expect(f.writes.at(-1).data.currentTime).toBe(12.5)
    f.handler.cancelStudyLoop()
    f.clock(10)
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
    expect(f.handler.studyLoopEndLimit).toBe(45)
    expect(f.handler.startStudyLoop(12, 45.1)).toBe('StudyLoopInvalidRange')
    expect(f.handler.startStudyLoop(12, 13.99)).toBe('StudyLoopInvalidRange')
    expect(short.handler.startStudyLoop(0, 2)).toBe('StudyLoopNotReady')
    expect(episode.handler.startStudyLoop(9, 13)).toBe('StudyLoopNotReady')
    expect(f.handler.startStudyLoop(12, 45)).toBeNull()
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
