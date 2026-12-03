import { afterAll, beforeAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
let temp
let PlayerHandler

beforeAll(async () => {
  temp = mkdtempSync(join(tmpdir(), 'abs-player-resume-'))
  cpSync(join(root, 'upstream/client'), temp, { recursive: true })
  for (const name of ['client-folders.patch', 'client-request-errors.patch', 'client-playback-progress.patch']) {
    const patch = spawnSync('patch', ['-p1', '--batch', '--forward', '--fuzz=0', '-i', join(root, 'patches', name)], { cwd: temp })
    if (patch.status !== 0) throw new Error(`Patch failed: ${name}\n${patch.stdout}${patch.stderr}`)
  }
  // Run the real staged player handler with passive replacements for the media constructors.
  const module = readFileSync(join(temp, 'players/PlayerHandler.js'), 'utf8')
    .replace(/^import (\w+) from '\.\/\w+'$/gm, 'const $1 = class {}')
  ;({ default: PlayerHandler } = await import(`data:text/javascript;base64,${Buffer.from(module).toString('base64')}`))
})

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true })
})

function playerFixture(writeFailure) {
  const requests = []
  const updates = []
  const notifications = []
  let actualTime = 0
  const handler = new PlayerHandler({
    $store: { commit() {} },
    $config: {},
    $constants: { PlayMethod: { DIRECTPLAY: 1 } },
    $axios: { async $post(path, data) { requests.push({ path, data }); if (writeFailure) throw writeFailure } },
    setMediaSession() {},
    setPlaying() {},
    setDuration() {},
    setCurrentTime(time) { updates.push(time) },
    showFailedProgressSyncs() { notifications.push('Save failed') }
  })
  handler.player = { set() {}, destroy() {}, pause() {}, seek() {}, getDuration: () => 120,
    getCurrentTime: () => actualTime, setPlaybackRate() {} }
  handler.prepareSession({ id: 'sample-session', progressEpoch: 3, currentTime: 20, playMethod: 1, audioTracks: [] })
  return { handler, requests, updates, notifications, setActualTime(value) { actualTime = value } }
}

test('closing while a resumed track is loading saves the confirmed position instead of zero', async () => {
  const { handler, requests } = playerFixture()
  try {
    expect(await handler.closePlayer()).toBe(true)
    expect(requests).toEqual([{
      path: '/api/session/sample-session/close',
      data: { epoch: 3, seq: 1, timeListened: 0, currentTime: 20 }
    }])
  } finally {
    handler.resetPlayer()
  }
})

test('while close is in flight, drag and late playback events cannot send a newer progress write', async () => {
  const { handler, requests, updates } = playerFixture()
  const close = Promise.withResolvers()
  const originalPost = handler.ctx.$axios.$post
  const seekTimes = []
  handler.player.seek = (time) => seekTimes.push(time)
  handler.ctx.$axios.$post = (path, data) => {
    originalPost(path, data)
    return close.promise
  }

  const closing = handler.closePlayer()
  try {
    handler.seek(45)
    expect(seekTimes).toEqual([])
    expect(updates).toEqual([])
    expect(await handler.sendProgressSync(46)).toBe(false)
    expect(requests.map(({ path, data }) => [path, data.seq, data.currentTime])).toEqual([
      ['/api/session/sample-session/close', 1, 20]
    ])
  } finally {
    close.resolve()
    await closing
    handler.resetPlayer()
  }
})

test('seeked accepts a decoder landing more than a second away and preserves the later pause', async () => {
  const { handler, requests, updates, setActualTime } = playerFixture()
  try {
    handler.playerStateChange('PLAYING')
    handler.seek(45)
    expect(handler.getCurrentTime()).toBe(45)
    setActualTime(47.5)
    handler.finishSeek(47.5)
    expect(handler.getCurrentTime()).toBe(47.5)
    expect(updates.at(-1)).toBe(47.5)
    setActualTime(48)
    handler.playerStateChange('PAUSED')
    expect(await handler.closePlayer()).toBe(true)
    expect(requests.map(({ data }) => data.currentTime)).toEqual([45, 47.5, 48, 48])
  } finally {
    handler.resetPlayer()
  }
})

test('a missing seeked event has a bounded lifetime and does not suppress pause', async () => {
  const { handler, requests, setActualTime } = playerFixture()
  try {
    handler.playerStateChange('PLAYING')
    handler.seek(100)
    setActualTime(96)
    handler.playerStateChange('PAUSED')
    expect(requests.at(-1).data.currentTime).toBe(100)
    await Bun.sleep(1550)
    expect(handler.getCurrentTime()).toBe(96)
    expect(requests.at(-1).data.currentTime).toBe(96)
  } finally {
    handler.resetPlayer()
  }
})

for (const status of [404, 409]) {
  test(`HTTP ${status} expires progress writes, permits one-click close and can reopen on play`, async () => {
    const error = { response: { status } }
    const first = playerFixture(error)
    const second = playerFixture(error)
    try {
      expect(await first.handler.closePlayer()).toBe(true)
      expect(first.handler.player).toBeNull()
      expect(first.notifications).toEqual(['Save failed'])

      expect(await second.handler.sendProgressSync(20)).toBe(false)
      expect(second.handler.sessionExpired).toBe(true)
      const reopened = []
      second.handler.prepare = () => reopened.push('authorized play')
      second.handler.play()
      expect(reopened).toEqual(['authorized play'])
    } finally {
      first.handler.resetPlayer()
      second.handler.resetPlayer()
    }
  })
}

test('a network save failure retains the player and remains visibly unsaved', async () => {
  const { handler, notifications } = playerFixture(new Error('Network'))
  try {
    expect(await handler.closePlayer()).toBe(false)
    expect(handler.player).not.toBeNull()
    expect(handler.sessionExpired).toBe(false)
    expect(notifications).toEqual(['Save failed'])
  } finally {
    handler.resetPlayer()
  }
})
