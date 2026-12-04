import { afterAll, beforeAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
let temp
let plugin
let userStore
let accountScript

beforeAll(async () => {
  temp = mkdtempSync(join(tmpdir(), 'abs-client-error-'))
  cpSync(join(root, 'upstream/client'), temp, { recursive: true })
  for (const name of ['client-folders.patch', 'client-request-errors.patch', 'client-playback-progress.patch']) {
    const staged = spawnSync('patch', ['-p1', '--batch', '--forward', '--fuzz=0', '-i', join(root, 'patches', name)], { cwd: temp })
    if (staged.status !== 0) throw new Error(`Patch failed: ${name}`)
  }
  plugin = (await import(pathToFileURL(join(temp, 'plugins/axios.js')).href)).default
  userStore = await import(pathToFileURL(join(temp, 'store/user.js')).href)
  accountScript = readFileSync(join(temp, 'pages/account.vue'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]
})

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true })
})

function setup(refresh) {
  let onError
  let onRequest
  let onResponse
  const requests = []
  const versionRequests = []
  const $axios = async (config) => {
    requests.push(onRequest(config))
    return { status: 200 }
  }
  $axios.$get = async route => {
    versionRequests.push(route)
    throw new Error('The mutation must not fetch a new progress revision')
  }
  $axios.onRequest = fn => { onRequest = fn }
  $axios.onResponse = fn => { onResponse = fn }
  $axios.onError = fn => { onError = fn }
  const state = userStore.state()
  const store = {
    commit(type, payload) {
      if (type === 'user/setAccessToken') state.accessToken = payload
      else userStore.mutations[type.split('/').at(-1)](state, payload)
    },
    getters: {
      'user/getObservedProgressRevision': (target) => userStore.getters.getObservedProgressRevision(state)(target),
      get 'user/getToken'() { return state.accessToken }
    },
    dispatch: refresh
  }
  plugin({ $axios, store, app: { router: { push() {} } } })
  return { onError, onRequest, onResponse, requests, versionRequests, state, store }
}

function logoutFixture(post) {
  const simulatedWindow = { location: { href: 'https://app.example.invalid/account' } }
  const account = new Function('window', accountScript.replace('export default', 'return'))(simulatedWindow)
  const calls = []
  const effects = []
  const toast = []
  const ctx = {
    loggingOut: false,
    $axios: { $post(url) { calls.push(url); return post() } },
    $root: { socket: {
      removeAllListeners() { effects.push('remove listeners') },
      disconnect() { effects.push('disconnect') }
    } },
    $store: { commit(type, value) { effects.push([type, value]) } },
    $router: { push(route) { effects.push(route) } },
    $strings: { ToastUnknownError: 'Localized request failed' },
    $toast: { error(message) { toast.push(message) } }
  }
  return { ctx, calls, effects, toast, simulatedWindow, logout: account.methods.logout.bind(ctx) }
}

test('failed desktop logout leaves local state intact and accepts a retry', async () => {
  const first = Promise.withResolvers()
  let response = first.promise
  const { ctx, calls, effects, toast, logout } = logoutFixture(() => response)

  const pending = logout(false)
  await logout(false)
  expect(ctx.loggingOut).toBe(true)
  expect(calls).toEqual(['/logout'])
  expect(effects).toEqual([])

  first.reject(new Error('Synthetic logout failure'))
  await pending
  expect(ctx.loggingOut).toBe(false)
  expect(toast).toEqual(['Localized request failed'])
  expect(effects).toEqual([])

  response = Promise.resolve({ redirect_url: null })
  await logout(false)
  expect(calls).toEqual(['/logout', '/logout'])
  expect(ctx.loggingOut).toBe(false)
  expect(effects).toEqual([
    'remove listeners',
    'disconnect',
    ['user/setAccessToken', null],
    ['libraries/setUserPlaylists', []],
    ['libraries/setCollections', []],
    '/login'
  ])
})

test('confirmed all-device logout preserves the OpenID redirect', async () => {
  const redirect = 'https://idp.example.invalid/sign-out'
  const { ctx, calls, effects, simulatedWindow, logout } = logoutFixture(async () => ({ redirect_url: redirect }))
  await logout(true)
  expect(calls).toEqual(['/logout?allDevices=1'])
  expect(ctx.loggingOut).toBe(false)
  expect(effects).toContainEqual(['user/setAccessToken', null])
  expect(effects).not.toContain('/login')
  expect(simulatedWindow.location.href).toBe(redirect)
})

const viewer = { id: 'viewer', mediaProgress: [
  { id: 'row', userId: 'viewer', libraryItemId: 'book', currentTime: 20, progressRevision: 7 },
  { id: 'episode-row', userId: 'viewer', libraryItemId: 'podcast', episodeId: 'episode', progressRevision: 3 }
], progressTombstones: [{ libraryItemId: 'deleted', progressRevision: 5 }] }
const request = (method, url, data) => ({ method, url, data, headers: { common: {} } })

test('progress PATCH, DELETE, and batch use only the read snapshot, including queries and tombstones', () => {
  const { onRequest, store, versionRequests } = setup()
  store.commit('user/setUser', viewer)

  const startup = request('get', '/status')
  expect(onRequest(startup)).toBe(startup)
  const reset = request('patch', '/api/me/progress/book?reason=manual', { currentTime: 0 })
  expect(onRequest(reset)).toBe(reset)
  expect(reset.data).toEqual({ currentTime: 0, progressRevision: 7 })

  const remove = request('delete', '/api/me/progress/row?source=reset', ' ')
  expect(onRequest(remove).data).toEqual({ progressRevision: 7 })
  const confirmedEarlier = request('delete', '/api/me/progress/row', JSON.stringify({ progressRevision: 6 }))
  expect(onRequest(confirmedEarlier).data).toBe(JSON.stringify({ progressRevision: 6 }))
  const batch = request('patch', '/api/me/progress/batch/update?source=list', JSON.stringify([
    { libraryItemId: 'book', progressRevision: 6, isFinished: true },
    { libraryItemId: 'podcast', episodeId: 'episode', isFinished: false },
    { libraryItemId: 'deleted', isFinished: true },
    { libraryItemId: 'untouched', isFinished: true }
  ]))
  expect(onRequest(batch).data.map(({ progressRevision }) => progressRevision)).toEqual([6, 3, 5, 0])
  expect(onRequest(request('patch', '/api/me/progress/book', 'invalid-json')).data).toBe('invalid-json')
  expect(onRequest(request('patch', '/api/me/progress/%E0%A4%A', null)).data).toBeNull()
  expect(versionRequests).toEqual([])
})

test('a missing observation fails closed and a newer tombstone prevents stale readings from restoring progress', () => {
  const { onRequest, onResponse, store, state } = setup()
  store.commit('user/setUser', { id: 'viewer' })
  expect(onRequest(request('patch', '/api/me/progress/book', { currentTime: 0 })).data.progressRevision).toBeUndefined()
  store.commit('user/setUser', viewer)

  onResponse({
    config: request('delete', '/api/me/progress/row'),
    data: { progressSnapshot: { userId: 'viewer', mediaProgress: [], progressTombstones: [
      { libraryItemId: 'book', progressRevision: 8 }
    ] } }
  })
  store.commit('user/updateMediaProgress', { id: 'row', data: viewer.mediaProgress[0] })
  expect(state.user.mediaProgress.map(({ id }) => id)).not.toContain('row')
  expect(onRequest(request('patch', '/api/me/progress/book', { currentTime: 0 })).data.progressRevision).toBe(8)
})

test('a progress snapshot read with query parameters supplies the next mutation version', () => {
  const { onRequest, onResponse, store } = setup()
  store.commit('user/setUser', viewer)
  const data = {
    userId: 'viewer',
    mediaProgress: [{ ...viewer.mediaProgress[0], progressRevision: 8 }],
    progressTombstones: []
  }
  const response = { config: request('get', '/api/me/progress?source=details'), data }
  expect(onResponse(response)).toBe(response)

  onResponse({
    config: request('get', '/api/me/progress/unrelated?source=details'),
    data: { ...data, mediaProgress: [{ ...data.mediaProgress[0], progressRevision: 9 }] }
  })
  expect(onRequest(request('patch', '/api/me/progress/book', { currentTime: 0 })).data.progressRevision).toBe(8)
})

test('a 401 refresh uses the new Bearer token and keeps the version observed before the mutation', async () => {
  let state
  let store
  const fixture = setup(async () => {
    state.accessToken = 'refreshed-synthetic-token'
    store.commit('user/updateMediaProgress', {
      id: 'row',
      data: { ...viewer.mediaProgress[0], progressRevision: 9 }
    })
    return state.accessToken
  })
  ;({ state, store } = fixture)
  state.accessToken = 'old-synthetic-token'
  store.commit('user/setUser', viewer)
  const config = fixture.onRequest(request('delete', '/api/me/progress/row?source=reset'))
  expect(config.data.progressRevision).toBe(7)

  const replay = await fixture.onError({ config: { ...config, data: JSON.stringify(config.data) }, response: { status: 401 } })
  expect(replay.status).toBe(200)
  expect(fixture.requests[0].headers.Authorization).toBe('Bearer refreshed-synthetic-token')
  expect(fixture.requests[0].headers.common.Authorization).toBe('Bearer refreshed-synthetic-token')
  expect(JSON.parse(fixture.requests[0].data).progressRevision).toBe(7)
  expect(fixture.versionRequests).toEqual([])
})

const privateMarker = 'synthetic-private-value'
function responseError(status, url) {
  return Object.assign(new Error(privateMarker), {
    config: { url, headers: { Authorization: privateMarker } },
    response: { status, data: privateMarker, headers: { example: privateMarker } },
    request: { marker: privateMarker }
  })
}

test('an upload conflict keeps a useful message but no raw request or response data', async () => {
  const { onError } = setup()
  const result = await onError(responseError(409, '/api/upload')).catch(error => error)
  expect(result).toBeInstanceOf(Error)
  expect(result.response).toEqual({ status: 409, data: 'A book already exists at the upload destination.' })
  expect(Object.keys(result)).toEqual(['response'])
  expect(JSON.stringify([result.message, result])).not.toContain(privateMarker)
})

test('an unreadable MP3 has a specific message without exposing the request', async () => {
  const { onError } = setup()
  const result = await onError(responseError(422, '/api/upload')).catch(error => error)
  expect(result.response.status).toBe(422)
  expect(result.message).toContain('Choose a valid MP3')
  expect(JSON.stringify([result.message, result])).not.toContain(privateMarker)
})

test('handles network failures and preserves cancellation detection', async () => {
  const { onError } = setup()
  const failed = await onError(new Error(privateMarker)).catch(error => error)
  expect(failed.code).toBe('NETWORK_ERROR')
  expect(failed.message).not.toContain(privateMarker)
  const cancelled = await onError({ __CANCEL__: true, message: privateMarker }).catch(error => error)
  expect(cancelled.__CANCEL__).toBe(true)
  expect(cancelled.code).toBe('ERR_CANCELED')
  expect(cancelled.message).not.toContain(privateMarker)
})

test('one successful refresh retries both requests and marks both as retried', async () => {
  const { promise, resolve } = Promise.withResolvers()
  let calls = 0
  const { onError, requests } = setup(() => { calls++; return promise })
  const first = onError(responseError(401, '/api/items/one'))
  const second = onError(responseError(401, '/api/items/two'))
  resolve('new-test-token')
  expect(await Promise.all([first, second])).toEqual([{ status: 200 }, { status: 200 }])
  expect(calls).toBe(1)
  expect(requests).toHaveLength(2)
  expect(requests.every(config => config._retry && config.headers.Authorization === 'Bearer new-test-token')).toBe(true)
})

test('missing or failed refresh settles all queued requests without raw data', async () => {
  for (const refreshFails of [false, true]) {
    const { promise, resolve, reject } = Promise.withResolvers()
    const { onError, requests } = setup(() => promise)
    const first = onError(responseError(401, '/api/items/one'))
    const second = onError(responseError(401, '/api/items/two'))
    const settled = Promise.allSettled([first, second])
    if (refreshFails) reject(responseError(503, '/auth/refresh'))
    else resolve(null)
    const results = await settled
    expect(requests).toHaveLength(0)
    for (const result of results) {
      expect(result.status).toBe('rejected')
      expect(JSON.stringify([result.reason.message, result.reason])).not.toContain(privateMarker)
    }
  }
}, 1000)
