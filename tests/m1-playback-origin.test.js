import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
// Use the served module order for the upstream Auth and Database cycle.
require('../.dopame-build/server/server/Server.js')
const PlaybackSessionManager = require('../.dopame-build/server/server/managers/PlaybackSessionManager.js')
const HlsRouter = require('../.dopame-build/server/server/routers/HlsRouter.js')
const PlaybackLease = require('../src/playback-lease.cjs')

test('playback lifecycle operations keep their order after a storage failure', async () => {
  const previousMetadataPath = global.MetadataPath
  global.MetadataPath = tmpdir()
  let manager
  try {
    manager = new PlaybackSessionManager()
  } finally {
    global.MetadataPath = previousMetadataPath
  }
  const steps = []
  let release
  let began
  const held = new Promise(resolve => { release = resolve })
  const entered = new Promise(resolve => { began = resolve })
  const revoked = manager.withPlaybackLifecycle(async () => {
    steps.push('revocation began')
    began()
    await held
    steps.push('revocation rolled back')
    throw new Error('synthetic store failure')
  })
  const opening = manager.withPlaybackLifecycle(() => {
    steps.push('new playback admitted')
  })

  await entered
  expect(steps).toEqual(['revocation began'])
  const failure = revoked.catch(error => error)
  release()
  expect((await failure).message).toBe('synthetic store failure')
  await opening
  expect(steps).toEqual(['revocation began', 'revocation rolled back', 'new playback admitted'])
})

test('the HLS route serves an authorized playlist and stops before inspecting an inactive session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'abs-hls-'))
  const socketPath = join(root, 'h.sock')
  const playlist = '#EXTM3U\n#EXT-X-ENDLIST\n'
  const session = { id: 'test-stream', lease: new PlaybackLease(() => {}) }
  mkdirSync(join(root, session.id))
  writeFileSync(join(root, session.id, 'output.m3u8'), playlist)
  let mayRead = true
  let mediaRequests = 0
  session.stream = { checkSegmentNumberRequest: async () => { mediaRequests++; return false } }
  const manager = {
    StreamsPath: root,
    getSession: id => id === session.id && session.lease.active ? session : null,
    getStream: () => session.stream,
    isAuthorizedMediaSession: async () => mayRead,
    removeSession: async () => session.lease.revoke()
  }
  const server = new HlsRouter({}, manager).router.listen(socketPath)
  const read = path => new Promise((resolve, reject) => {
    get({ socketPath, path }, response => {
      response.setEncoding('utf8')
      let body = ''
      response.on('data', text => { body += text })
      response.on('end', () => resolve({ status: response.statusCode, cache: response.headers['cache-control'], body }))
      response.on('error', reject)
    }).on('error', reject)
  })
  try {
    expect(await read('/test-stream/output.m3u8')).toEqual({ status: 200, cache: 'no-store', body: playlist })
    mayRead = false
    expect((await read('/test-stream/output-1.ts')).status).toBe(404)
    expect(mediaRequests).toBe(0)
    expect(session.lease.active).toBe(false)
  } finally {
    session.lease.revoke()
    await new Promise(resolve => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
})
