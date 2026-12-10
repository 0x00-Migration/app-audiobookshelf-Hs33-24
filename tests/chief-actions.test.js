import { afterAll, beforeAll, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createContext, Script } from 'node:vm'
import { clientPatches, renderChiefBootstrap } from '../scripts/build-client.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
let temp
let actions
let playback
let axiosPlugin
let createChiefReadiness

beforeAll(async () => {
  temp = mkdtempSync(join(tmpdir(), 'abs-chief-tests-'))
  cpSync(join(root, 'upstream/client'), temp, { recursive: true })
  for (const name of clientPatches) {
    const staged = spawnSync('patch', ['-p1', '--batch', '--forward', '--fuzz=0', '-i', join(root, 'patches', name)], { cwd: temp })
    if (staged.status !== 0) throw new Error(`Patch failed: ${name}`)
  }
  actions = await import(pathToFileURL(join(temp, 'utils/chiefActions.js')).href)
  playback = await import(pathToFileURL(join(temp, 'players/chiefPlayback.js')).href)
  const readiness = await import(pathToFileURL(join(temp, 'utils/chiefReadiness.js')).href)
  createChiefReadiness = readiness.createChiefReadiness
  axiosPlugin = (await import(pathToFileURL(join(temp, 'plugins/axios.js')).href)).default
})

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true })
})

const book = (id, title = 'Book', libraryId = 'library-one', names = ['First']) => ({
  id, libraryId, mediaType: 'book',
  media: { numTracks: 1, metadata: { title, authors: names.map((name) => ({ name })) } }
})

function fixture(resolve, beforeDispatch) {
  const state = { user: { user: { id: 'reader' } } }
  const listeners = new Set()
  const store = {
    state,
    getters: { get 'user/getToken'() { return Boolean(state.user.user) } },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) }
  }
  const calls = []
  const replaceSession = (id) => {
    state.user.user = id === null ? null : { id }
    listeners.forEach((listener) => listener())
  }
  const send = async (method, path, data, options) => {
    beforeDispatch?.(path, method)
    options.chiefDispatch()
    calls.push({ method, path, data, params: options.params, signal: options.signal })
    return resolve(method, path, data, options)
  }
  const axios = {
    $get: (path, options) => send('GET', path, undefined, options),
    $patch: (path, data, options) => send('PATCH', path, data, options),
    $post: (path, data, options) => send('POST', path, data, options)
  }
  const bus = new EventEmitter()
  const eventBus = { $emit: bus.emit.bind(bus) }
  const handlers = actions.makeChiefHandlers(axios, store, eventBus)
  return { handlers, calls, replaceSession, bus, listeners, axios, store, eventBus }
}

const run = (setup, action, input, controller = new AbortController()) => setup.handlers[action](input, { signal: controller.signal })

test('invalid IDs and extra fields are rejected before guarded HTTP', async () => {
  const setup = fixture(() => { throw new Error('unexpected request') })
  for (const itemId of ['../book', 'one/two', 'item%2Fone', 'item?query', 'item#frag', 'item\n', 'x'.repeat(65)]) {
    expect((await run(setup, 'resume_book', { itemId })).error.code).toBe('INVALID_ARGUMENT')
  }
  expect((await run(setup, 'update_book_metadata', { itemId: 'item', title: 'name', authors: ['   '] })).error.code).toBe('INVALID_ARGUMENT')
  expect((await run(setup, 'find_books', { query: 'book', userId: 'elsewhere' })).error.code).toBe('INVALID_ARGUMENT')
  expect((await run(setup, 'create_collection_with_books', { libraryId: 'lib', name: 'name', itemIds: Array(51).fill('item') })).error.code).toBe('INVALID_ARGUMENT')
  expect(setup.calls).toEqual([])
})

test('visible same-name libraries yield bounded plain-text candidates and serialize the query', async () => {
  const libraries = [
    { id: 'library-one', mediaType: 'book', name: 'Same' },
    { id: 'library-two', mediaType: 'book', name: 'Same' },
    { id: 'podcast', mediaType: 'podcast', name: 'Same' }
  ]
  const title = '<img src=x onerror=alert(1)> ' + '界'.repeat(200)
  const setup = fixture((method, path) => {
    if (path === '/api/libraries') return { libraries }
    const [, , , libraryId] = path.split('/')
    return { book: [
      { libraryItem: book(libraryId.replace('library', 'item'), title, libraryId) },
      { libraryItem: { ...book('ignored', 'Podcast', libraryId), mediaType: 'podcast' } }
    ] }
  })
  const result = await run(setup, 'find_books', { query: '  a&b?c  ', libraryName: 'Same' })
  expect(result.ok).toBe(true)
  expect(result.output.books.map(({ libraryId }) => libraryId)).toEqual(['library-one', 'library-two'])
  expect([...result.output.books[0].title]).toHaveLength(160)
  expect(result.output.books[0].title.startsWith('<img')).toBe(true)
  expect(setup.calls.map(({ path, params }) => [path, params])).toEqual([
    ['/api/libraries', undefined],
    ['/api/libraries/library-one/search', { q: 'a&b?c', limit: 21 }],
    ['/api/libraries/library-two/search', { q: 'a&b?c', limit: 21 }]
  ])
  expect(setup.listeners.size).toBe(0)
})

test('discovery stops at twenty and reports truncation without invalid blank labels', async () => {
  const setup = fixture((_method, path) => path === '/api/libraries'
    ? { libraries: [{ id: 'library-one', mediaType: 'book', name: 'Books' }] }
    : { book: Array.from({ length: 21 }, (_, n) => ({ libraryItem: book(`book-${n}`, n ? 'Book' : '   ') })) })
  const response = await run(setup, 'find_books', { query: 'Book' })
  expect(response.output.truncated).toBe(true)
  expect(response.output.books).toHaveLength(20)
  expect(response.output.books[0].itemId).toBe('book-1')
})

test('status separates an anonymous ready client from a starting server', async () => {
  const ready = fixture(() => ({ isInit: true }))
  const booting = fixture(() => { throw { response: { status: 503, data: 'private diagnostic' } } })
  ready.replaceSession(null)
  booting.replaceSession(null)
  expect((await run(ready, 'find_books', { query: 'book' })).error.code).toBe('NOT_AUTHENTICATED')
  const response = await run(booting, 'find_books', { query: 'book' })
  expect(response.error.code).toBe('NOT_READY')
  expect(response.error.message).not.toContain('private')
})

test('metadata posts normalized fields once and verifies with an independent read after cancellation', async () => {
  let read = 0
  const controller = new AbortController()
  const setup = fixture((method) => {
    if (method === 'PATCH') {
      controller.abort()
      return { updated: true }
    }
    return read++ ? book('item', 'New', 'library-one', ['SECOND', 'First']) : book('item')
  })
  expect(await run(setup, 'update_book_metadata', { itemId: 'item', title: ' New ', authors: [' First ', 'first', ' Second '] }, controller)).toEqual({
    ok: true, output: { itemId: 'item', title: 'New', authors: ['First', 'SECOND'] }
  })
  expect(setup.calls.map(({ method, path, data }) => [method, path, data])).toEqual([
    ['GET', '/api/items/item', undefined],
    ['PATCH', '/api/items/item/media', { metadata: { title: 'New', authors: [{ name: 'First' }, { name: 'Second' }] } }],
    ['GET', '/api/items/item', undefined]
  ])
  expect(setup.calls[2].signal).toBeUndefined()
})

test('session switch at dispatch prevents a write, including logout and re-login to the same ID', async () => {
  let setup
  setup = fixture(() => book('item'), (_path, method) => {
    if (method !== 'PATCH') return
    setup.replaceSession(null)
    setup.replaceSession('reader')
  })
  expect((await run(setup, 'update_book_metadata', { itemId: 'item', title: 'New', authors: ['First'] })).error.code).toBe('NOT_AUTHENTICATED')
  expect(setup.calls.map(({ method }) => method)).toEqual(['GET'])
})

test('identity change after dispatch returns uncertainty and suppresses readback', async () => {
  let setup
  setup = fixture((method) => {
    if (method === 'PATCH') setup.replaceSession('new-reader')
    return book('item')
  })
  expect((await run(setup, 'update_book_metadata', { itemId: 'item', title: 'New', authors: ['First'] })).error.code).toBe('OUTCOME_UNCERTAIN')
  expect(setup.calls.map(({ method }) => method)).toEqual(['GET', 'PATCH'])
})

test('collection validates all members before write and verifies members and returned identity', async () => {
  const args = { libraryId: 'library-one', name: 'New', itemIds: ['two', 'one', 'two'] }
  const unsafe = fixture((_method, path) => path.endsWith('/two') ? book('two') : book('one', 'Book', 'library-other'))
  expect((await run(unsafe, 'create_collection_with_books', args)).error.code).toBe('FORBIDDEN_OR_NOT_FOUND')
  expect(unsafe.calls.every(({ method }) => method === 'GET')).toBe(true)
  const setup = fixture((method, path) => {
    if (method === 'POST') return { id: 'new-collection', name: 'New' }
    if (path.startsWith('/api/items/')) return book(path.split('/').at(-1))
    return { id: 'new-collection', libraryId: 'library-one', name: 'New', books: [book('two'), book('one')] }
  })
  expect(await run(setup, 'create_collection_with_books', args)).toEqual({
    ok: true, output: { collectionId: 'new-collection', libraryId: 'library-one', name: 'New', itemIds: ['two', 'one'] }
  })
  expect(setup.calls.map(({ method, path }) => [method, path])).toEqual([
    ['GET', '/api/items/two'], ['GET', '/api/items/one'], ['POST', '/api/collections'], ['GET', '/api/collections/new-collection']
  ])
  expect(setup.calls[2].data).toEqual({ libraryId: 'library-one', name: 'New', books: ['two', 'one'] })
})

test('uncertain collection network failure and missing created ID never retry or guess', async () => {
  const input = { libraryId: 'library-one', name: 'Existing name', itemIds: ['one'] }
  for (const fail of [true, false]) {
    const setup = fixture((method) => {
      if (method === 'GET') return book('one')
      if (fail) throw new Error('private error bytes')
      return { name: 'Existing name' }
    })
    const result = await run(setup, 'create_collection_with_books', input)
    expect(result.error.code).toBe('OUTCOME_UNCERTAIN')
    expect(result.error.message).not.toContain('private')
    expect(setup.calls.map(({ method }) => method)).toEqual(['GET', 'POST'])
  }
})

test('the actual Axios plug-in does not refresh or retransmit an action after 401', async () => {
  let interceptRequest
  let interceptFailure
  let retries = 0
  const axios = () => { retries++ }
  axios.onRequest = (handler) => { interceptRequest = handler }
  axios.onResponse = () => {}
  axios.onError = (handler) => { interceptFailure = handler }
  axiosPlugin({
    $axios: axios,
    store: { getters: {}, dispatch() { retries++ } },
    app: { router: { push() {} } }
  })
  const opts = { method: 'patch', url: '/api/items/one/media', headers: { common: {} }, chiefDispatch() { throw new Error('stale session') } }
  expect(() => interceptRequest(opts)).toThrow('stale session')
  try {
    await interceptFailure({ config: opts, response: { status: 401, data: 'private bytes' } })
    throw Error('Should reject')
  } catch (error) {
    expect(error.response.status).toBe(401)
    expect(error.message).not.toContain('private')
  }
  expect(retries).toBe(0)
})

test('each Axios startup chain shares one deadline with a refresh and a manual retry starts a fresh deadline', async () => {
  const source = readFileSync(join(temp, 'plugins/axios.js'), 'utf8')
    .replace('export default function', 'return function')
  let now = 1000
  const delays = []
  const observed = []
  let onRequest
  let onError
  let authorizes = 0
  let resume = false
  const axios = async (initial) => {
    const config = { ...initial, headers: { ...initial.headers, common: {} } }
    onRequest(config)
    observed.push({ url: config.url, deadline: config.startupRetryUntil })
    if (config.url === '/api/authorize') {
      authorizes++
      if (resume && authorizes === 4) return { user: { id: 'reader' } }
      if (!resume && authorizes === 2) return onError({ config, response: { status: 401 } })
    }
    return onError({
      config,
      response: { status: 503, data: { ready: false, detail: 'discarded-body' }, headers: { 'retry-after': '5' } }
    })
  }
  axios.onRequest = (interceptor) => { onRequest = interceptor }
  axios.onResponse = () => {}
  axios.onError = (interceptor) => { onError = interceptor }
  new Function('Date', 'setTimeout', 'console', source)(
    { now: () => now },
    (resolve, delay) => { delays.push(delay); now += delay; queueMicrotask(resolve) },
    { error() {} }
  )({
    $axios: axios, app: { router: { push() {} } },
    store: {
      getters: {},
      dispatch(name, deadline) {
        expect(name).toBe('user/refreshToken')
        return axios({ method: 'post', url: '/auth/refresh', startupRetryUntil: deadline })
      }
    }
  })
  const authorize = () => axios({ method: 'post', url: '/api/authorize' })
  await expect(authorize()).rejects.toMatchObject({
    response: { status: 503, data: 'The local server is not ready yet.' }, serverStarting: true
  })
  expect(delays).toEqual([5000, 5000, 5000, 5000, 5000, 5000])
  expect(new Set(observed.map(({ deadline }) => deadline))).toEqual(new Set([31000]))
  expect(observed.some(({ url }) => url === '/auth/refresh')).toBe(true)

  resume = true
  expect(await authorize()).toEqual({ user: { id: 'reader' } })
  expect(delays).toHaveLength(7)
  expect(observed.slice(-2).map(({ deadline }) => deadline)).toEqual([61000, 61000])

  await expect(axios({ method: 'get', url: '/status', chiefDispatch() {} })).rejects.toMatchObject({
    response: { status: 503 }, serverStarting: true
  })
  expect(delays).toHaveLength(7)
  expect(observed.at(-1).deadline).toBeUndefined()
})

function startupFixture() {
  // Exercise the complete startup contract even when the release declares no chief actions.
  const names = ['find_books', 'resume_book', 'update_book_metadata', 'create_collection_with_books']
  const window = new EventTarget()
  const document = {}
  const callbacks = new Map()
  const traces = []
  const registered = Promise.withResolvers()
  const loading = Promise.withResolvers()
  const title = readFileSync(join(temp, 'static/chief-actions.js'), 'utf8')
  const script = new Script(renderChiefBootstrap(title, names, actions.chiefError), {
    importModuleDynamically(specifier) {
      expect(specifier).toBe('acde:actions')
      return loading.promise
    }
  })
  const context = createContext({
    document, window, Symbol,
    console: { info: (...args) => traces.push(args), warn: (...args) => traces.push(args) }
  })
  let routeCallback
  let onReady
  window.onNuxtReady = (callback) => { onReady = callback }
  const nuxt = window.$nuxt = {
    $route: { name: 'login' }, layoutName: 'blank', nuxt: { err: null },
    $watch(read, changed, { immediate }) {
      routeCallback = () => changed(read())
      if (immediate) routeCallback()
      return () => { routeCallback = undefined }
    }
  }
  return {
    names, callbacks, traces, registered: registered.promise,
    start() { script.runInContext(context) },
    attach() { return document[Symbol.for('audiobookshelf.chiefActions')] },
    watchingRoute() { return Boolean(routeCallback) },
    useRoute(name, layoutName, err = null) {
      Object.assign(nuxt, { $route: { name }, layoutName, nuxt: { err } })
      routeCallback?.()
    },
    mountRoot() { onReady?.() },
    loadHost() {
      loading.resolve({ actions: {
        handle(name, handler) {
          if (callbacks.has(name)) throw Error('duplicate handler')
          callbacks.set(name, handler)
          if (callbacks.size === names.length) registered.resolve()
          return () => callbacks.delete(name)
        }
      } })
    },
    failHost() { loading.reject(Error('private host import details')) },
    startNuxt(client) {
      const source = readFileSync(join(temp, 'plugins/chief-actions.client.js'), 'utf8')
        .replace(/^import .*$/gm, '')
        .replace('export default function', 'return function')
      const injected = {}
      const plugin = new Function('document', 'window', 'makeChiefHandlers', 'createChiefReadiness', source)
      plugin(document, window, actions.makeChiefHandlers, createChiefReadiness)(
        { app: { $eventBus: client.eventBus }, store: client.store, $axios: client.axios },
        (name, method) => { injected['$' + name] = method }
      )
      return injected
    },
    hide(persisted) { window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted })) },
    run(name, input, controller = new AbortController()) { return callbacks.get(name)(input, { signal: controller.signal }) }
  }
}

function stagedHook(file, name, scope = {}) {
  const source = readFileSync(join(temp, file), 'utf8')
  const method = new RegExp('^  ((?:async )?' + name + '\\(\\) \\{[\\s\\S]*?^  \\})', 'm').exec(source)
  if (!method) throw new Error('Missing staged Vue hook ' + name + ' in ' + file)
  return new Function(...Object.keys(scope), 'return ({' + method[1] + '}).' + name)(...Object.values(scope))
}

function mountLogin(injected, authorize, token = null, setUser = () => {}, getStatus = async () => ({ isInit: true })) {
  const page = 'pages/login.vue'
  const localStorage = { getItem() { return token } }
  const diagnostics = []
  const requests = []
  const login = {
    ...stagedHook(page, 'data')(), ...injected, $route: { query: {} }, setUser,
    $store: { commit() {} },
    $axios: {
      $post(path) { requests.push(path); return authorize() },
      $get(path) { requests.push(path); return getStatus() }
    },
    $setServerLanguageCode() {},
    restoreSavedSession: stagedVueMethod(page, 'restoreSavedSession', { localStorage }),
    checkAuth: stagedVueMethod(page, 'checkAuth', {
      localStorage, console: { error: (...args) => diagnostics.push(args) }
    }),
    checkStatus: stagedVueMethod(page, 'checkStatus', { console: { error: (...args) => diagnostics.push(args) } }),
    updateLoginVisibility: stagedVueMethod(page, 'updateLoginVisibility')
  }
  return { login, requests, diagnostics, finished: stagedHook(page, 'mounted', { localStorage }).call(login) }
}

function mountPlayer(injected, client, onPlayback) {
  const path = 'components/app/MediaPlayerContainer.vue'
  const player = {
    ...injected, playerHandler: {}, resumeFromChief: onPlayback,
    $eventBus: {
      $on(name, listener) { if (listener) client.bus.on(name, listener) },
      $off(name, listener) { if (listener) client.bus.off(name, listener) }
    }
  }
  stagedHook(path, 'mounted').call(player)
  return () => stagedHook(path, 'beforeDestroy').call(player)
}

test('cold concurrent actions wait for saved login; only resume waits until the player listener is mounted', async () => {
  const startup = startupFixture()
  startup.start()
  startup.start()
  startup.loadHost()
  await startup.registered
  expect([...startup.callbacks.keys()]).toEqual(startup.names)
  const resume = startup.run('resume_book', { itemId: 'book' })
  const second = startup.run('resume_book', { itemId: 'book' })
  const find = startup.run('find_books', { query: 'book' })
  const metadata = startup.run('update_book_metadata', { itemId: 'book', title: 'Revised', authors: ['Author'] })
  const collection = startup.run('create_collection_with_books', { libraryId: 'library-one', name: 'Collection', itemIds: ['book'] })
  let edited = false
  const savedCollection = { id: 'collection', libraryId: 'library-one', name: 'Collection', books: [book('book')] }
  const client = fixture((method, path) => {
    switch (path) {
      case '/api/libraries': return { libraries: [] }
      case '/api/items/book': return edited ? book('book', 'Revised', 'library-one', ['Author']) : book('book')
      case '/api/items/book/media':
        expect(method).toBe('PATCH')
        edited = true
        return {}
      case '/api/collections':
      case '/api/collections/collection': return savedCollection
      default: throw Error('unexpected action request')
    }
  })
  client.replaceSession(null)
  const attach = startup.attach()
  const injected = startup.startNuxt(client)
  expect(startup.attach()).toBeUndefined()
  attach({ handlers: client.handlers, dispose() {} })
  startup.start()
  startup.mountRoot()

  const authorization = Promise.withResolvers()
  const { finished } = mountLogin(injected, () => authorization.promise, 'test-token',
    () => client.replaceSession('reader'))
  await Promise.resolve()
  expect(client.calls).toEqual([])
  authorization.resolve({ user: { id: 'reader' } })
  await finished
  expect(await find).toMatchObject({ ok: true })
  expect(await metadata).toMatchObject({ ok: true, output: { title: 'Revised', authors: ['Author'] } })
  expect(await collection).toMatchObject({ ok: true, output: { collectionId: 'collection', itemIds: ['book'] } })
  expect(client.calls.some((call) => call.params?.include === 'progress')).toBe(false)
  let plays = 0
  mountPlayer(injected, client, (_request, respond) => {
    plays++
    respond(Promise.resolve(20.5))
  })
  await new Promise((resolve) => setImmediate(resolve))
  expect(plays).toBe(0)
  startup.useRoute('library-library', 'default')
  expect(await resume).toEqual({ ok: true, output: { itemId: 'book', currentTime: 20.5 } })
  expect(await second).toEqual({ ok: true, output: { itemId: 'book', currentTime: 20.5 } })
  expect(plays).toBe(2)
  expect(client.calls.filter((call) => call.params?.include === 'progress')).toHaveLength(2)
  expect(startup.traces.filter(([line]) => line === '[abs-chief] host-registered')).toHaveLength(1)
  expect(startup.traces.filter(([line]) => line === '[abs-chief] invoked')).toHaveLength(5)
  expect(startup.traces.every((args) => args.length === 1 && /^\[abs-chief\] [a-z-]+$/.test(args[0]))).toBe(true)
})

test('unresolved saved login waits for the host abort or the actual final 401 result', async () => {
  const startup = startupFixture()
  startup.start()
  startup.loadHost()
  await startup.registered
  const client = fixture(() => ({ isInit: true }))
  client.replaceSession(null)
  const injected = startup.startNuxt(client)
  startup.mountRoot()
  const cancellation = new AbortController()
  const cancelled = startup.run('resume_book', { itemId: 'book' }, cancellation)
  const firstResume = startup.run('resume_book', { itemId: 'book' })
  const auth = Promise.withResolvers()
  const attempt = mountLogin(injected, () => auth.promise, 'test-token')
  expect(client.calls).toEqual([])
  cancellation.abort()
  expect((await cancelled).error.code).toBe('ABORTED_BEFORE_COMMIT')
  auth.reject({ response: { status: 401 } })
  await attempt.finished
  expect((await firstResume).error.code).toBe('NOT_AUTHENTICATED')
  expect(client.calls.map(({ path }) => path)).toEqual(['/status'])
  expect(attempt.requests).toEqual(['/api/authorize', '/status'])
  expect(attempt.login.criticalError).toBeNull()
})

for (const [label, error, ui, diagnostic] of [
  ['tagged 503', { response: { status: 503, data: 'safe-public-message' }, serverStarting: true }, 'starting', 503],
  ['untagged 503', { response: { status: 503, data: 'safe-public-message' }, serverStarting: false }, 'unreachable', 503],
  ['500', { response: { status: 500, data: 'test-private-response' } }, 'unreachable', 500],
  ['unexpected 403', { response: { status: 403 } }, 'unreachable', 403],
  ['network failure', { code: 'NETWORK_ERROR' }, 'unreachable', 'transport'],
  ['timeout', { code: 'ECONNABORTED' }, 'unreachable', 'transport']
]) {
  test('actual saved authorization treats ' + label + ' as unavailable even when status would recover', async () => {
    const startup = startupFixture()
    startup.start()
    startup.loadHost()
    await startup.registered
    const client = fixture(() => ({ isInit: true }))
    client.replaceSession(null)
    const injected = startup.startNuxt(client)
    startup.mountRoot()
    const resume = startup.run('resume_book', { itemId: 'book' })
    const attempt = mountLogin(injected, () => Promise.reject(error), 'test-token',
      () => { throw Error('failed authorization must not set a user') })
    await attempt.finished
    expect((await resume).error.code).toBe('NOT_READY')
    expect(attempt.login.criticalError).toBe(ui)
    expect(attempt.login.processing).toBe(false)
    expect(attempt.requests).toEqual(['/api/authorize'])
    expect(attempt.diagnostics).toEqual([['Authorize error', diagnostic]])
    expect(client.calls).toEqual([])
  })
}

test('manual retry after a tagged 503 restores the saved session without replaying the failed action', async () => {
  const startup = startupFixture()
  startup.start()
  startup.loadHost()
  await startup.registered
  const client = fixture(() => ({ libraries: [] }))
  client.replaceSession(null)
  const injected = startup.startNuxt(client)
  startup.mountRoot()
  const first = startup.run('resume_book', { itemId: 'book' })
  const recovery = Promise.withResolvers()
  let authCalls = 0
  const attempt = mountLogin(injected, () => {
    authCalls++
    if (authCalls === 1) return Promise.reject({ response: { status: 503, data: 'safe-public-message' }, serverStarting: true })
    return recovery.promise
  }, 'test-token', () => client.replaceSession('reader'))
  await attempt.finished
  expect((await first).error.code).toBe('NOT_READY')
  expect(attempt.login.criticalError).toBe('starting')
  expect(attempt.login.processing).toBe(false)

  const retry = attempt.login.restoreSavedSession()
  await attempt.login.restoreSavedSession()
  expect(attempt.login.processing).toBe(true)
  expect(attempt.login.criticalError).toBe('starting')
  expect(attempt.requests).toEqual(['/api/authorize', '/api/authorize'])
  recovery.resolve({ user: { id: 'reader' } })
  await retry
  expect(attempt.login.criticalError).toBeNull()
  expect(attempt.login.processing).toBe(false)
  expect(client.calls).toEqual([])
  expect(await startup.run('find_books', { query: 'book' })).toMatchObject({ ok: true })
  expect(client.calls.map(({ path }) => path)).toEqual(['/api/libraries'])
})

test('a retry that receives 401 settles the action as anonymous and keeps its prior banner until status succeeds', async () => {
  const startup = startupFixture()
  startup.start()
  startup.loadHost()
  await startup.registered
  const client = fixture(() => ({ isInit: true }))
  client.replaceSession(null)
  const injected = startup.startNuxt(client)
  startup.mountRoot()
  const first = startup.run('resume_book', { itemId: 'book' })
  const statusStarted = Promise.withResolvers()
  const status = Promise.withResolvers()
  let authCalls = 0
  const attempt = mountLogin(injected, async () => {
    authCalls++
    if (authCalls === 1) throw { code: 'NETWORK_ERROR' }
    throw { response: { status: 401 } }
  }, 'test-token', () => { throw Error('anonymous authorization must not set a user') }, () => {
    statusStarted.resolve()
    return status.promise
  })
  await attempt.finished
  expect((await first).error.code).toBe('NOT_READY')
  const retry = attempt.login.restoreSavedSession()
  const duringStatus = startup.run('resume_book', { itemId: 'book' })
  await statusStarted.promise
  expect((await duringStatus).error.code).toBe('NOT_AUTHENTICATED')
  expect(attempt.login.processing).toBe(true)
  expect(attempt.login.criticalError).toBe('unreachable')
  expect(attempt.login.isInit).toBe(false)
  await attempt.login.restoreSavedSession()
  expect(attempt.requests).toEqual(['/api/authorize', '/api/authorize', '/status'])

  status.resolve({ isInit: true, authMethods: ['openid'] })
  await retry
  expect(attempt.login.processing).toBe(false)
  expect(attempt.login.criticalError).toBeNull()
  expect(attempt.login.isInit).toBe(true)
  expect(attempt.login.login_local).toBe(false)
  expect(attempt.login.login_openid).toBe(true)
  expect(client.calls.map(({ path }) => path)).toEqual(['/status'])
})

test('anonymous status failure keeps the starting banner through retry and reveals setup only after success', async () => {
  const statusStarted = Promise.withResolvers()
  const status = Promise.withResolvers()
  let reads = 0
  const attempt = mountLogin({}, () => { throw Error('no token must not authorize') }, null, () => {}, async () => {
    reads++
    if (reads === 1) throw { response: { status: 503, data: 'safe-public-message' }, serverStarting: true }
    statusStarted.resolve()
    return status.promise
  })
  await attempt.finished
  expect(attempt.login.criticalError).toBe('starting')
  expect(attempt.login.showInitScreen).toBe(false)
  const retry = attempt.login.restoreSavedSession()
  await statusStarted.promise
  await attempt.login.restoreSavedSession()
  expect(attempt.requests).toEqual(['/status', '/status'])
  expect(attempt.login.criticalError).toBe('starting')
  expect(attempt.login.processing).toBe(true)
  expect(attempt.login.showInitScreen).toBe(false)

  status.resolve({ isInit: false })
  await retry
  expect(attempt.login.showInitScreen).toBe(true)
  expect(attempt.login.criticalError).toBeNull()
  expect(attempt.login.processing).toBe(false)
  expect(attempt.diagnostics).toEqual([['Status check failed', 503]])
})

test('a saved legacy token still asks for login and preserves the existing help flags', async () => {
  const startup = startupFixture()
  startup.start()
  startup.loadHost()
  await startup.registered
  const client = fixture(() => ({ isInit: true }))
  client.replaceSession(null)
  const injected = startup.startNuxt(client)
  startup.mountRoot()
  const resume = startup.run('resume_book', { itemId: 'book' })
  const attempt = mountLogin(injected, () => Promise.resolve({ user: { isOldToken: true, username: 'reader', type: 'root' } }),
    'test-token', () => { throw Error('a legacy token must not set a user') })
  await attempt.finished
  expect((await resume).error.code).toBe('NOT_AUTHENTICATED')
  expect(attempt.login.criticalError).toBeNull()
  expect(attempt.login.showNewAuthSystemMessage).toBe(true)
  expect(attempt.login.showNewAuthSystemAdminMessage).toBe(true)
  expect(attempt.requests).toEqual(['/api/authorize', '/status'])
})

test('server setup, public share, and error shells resolve with their applicable readiness outcome', async () => {
  const startup = startupFixture()
  startup.start()
  startup.loadHost()
  await startup.registered
  const client = fixture(() => ({ isInit: false }))
  client.replaceSession(null)
  const injected = startup.startNuxt(client)
  startup.mountRoot()
  const initialSetup = startup.run('resume_book', { itemId: 'book' })
  const attempt = mountLogin(injected, () => { throw Error('the setup screen has no token') })
  await attempt.finished
  expect((await initialSetup).error.code).toBe('NOT_AUTHENTICATED')
  expect(attempt.requests).toEqual(['/status'])
  startup.useRoute('share-slug', 'blank')
  expect((await startup.run('resume_book', { itemId: 'book' })).error.code).toBe('NOT_AUTHENTICATED')
  client.replaceSession('reader')
  expect((await startup.run('resume_book', { itemId: 'book' })).error.code).toBe('NOT_READY')
  startup.useRoute(null, 'blank', { statusCode: 404 })
  expect((await startup.run('find_books', { query: 'book' })).error.code).toBe('NOT_READY')
  expect(client.calls.map(({ path }) => path)).toEqual(['/status', '/status'])
})

test('unmount deactivates the player and a pending resume cannot run after logout and re-login', async () => {
  const startup = startupFixture()
  startup.start()
  startup.loadHost()
  await startup.registered
  const client = fixture(() => book('book'))
  const injected = startup.startNuxt(client)
  startup.useRoute('library-library', 'default')
  startup.mountRoot()
  let plays = 0
  const onPlayback = (_request, respond) => { plays++; respond(Promise.resolve(20.5)) }
  const unmount = mountPlayer(injected, client, onPlayback)
  expect(await startup.run('resume_book', { itemId: 'book' })).toMatchObject({ ok: true })
  unmount()
  const pending = startup.run('resume_book', { itemId: 'book' })
  await Promise.resolve()
  expect(plays).toBe(1)
  client.replaceSession(null)
  client.replaceSession('reader')
  const finish = mountPlayer(injected, client, onPlayback)
  expect((await pending).error.code).toBe('NOT_AUTHENTICATED')
  startup.hide(true)
  expect(await startup.run('resume_book', { itemId: 'book' })).toMatchObject({ ok: true })
  expect(plays).toBe(2)
  finish()
  const unloading = startup.run('resume_book', { itemId: 'book' })
  startup.hide(false)
  expect(startup.watchingRoute()).toBe(false)
  startup.useRoute('login', 'blank')
  expect((await unloading).error.code).toBe('NOT_READY')
  expect(startup.callbacks.size).toBe(0)
  expect(startup.attach()).toBeUndefined()
  expect(client.listeners.size).toBe(0)
})

test('host cancellation, malformed signals, registration failure, and unload never dispatch through the head script', async () => {
  const startup = startupFixture()
  startup.start()
  startup.loadHost()
  await startup.registered
  const aborted = new AbortController()
  aborted.abort()
  expect((await startup.run('resume_book', { itemId: 'book' }, aborted)).error.code).toBe('ABORTED_BEFORE_COMMIT')
  const invoke = startup.callbacks.get('resume_book')
  expect((await invoke({ itemId: 'book' }, {})).error.code).toBe('OPERATION_FAILED')
  const pending = startup.run('resume_book', { itemId: 'book' })
  startup.hide(false)
  expect((await pending).error.code).toBe('NOT_READY')
  expect(startup.attach()).toBeUndefined()
  expect(startup.callbacks.size).toBe(0)

  const rejected = startupFixture()
  rejected.start()
  rejected.failHost()
  await new Promise((resolve) => setImmediate(resolve))
  expect(rejected.attach()).toBeUndefined()
  expect(rejected.callbacks.size).toBe(0)
  expect(rejected.traces).toEqual([['[abs-chief] registration-unavailable']])

  const late = startupFixture()
  late.start()
  late.hide(false)
  late.loadHost()
  await new Promise((resolve) => setImmediate(resolve))
  expect(late.callbacks.size).toBe(0)
})

function playbackFixture({ earlyDenial = false, pendingOpen = null } = {}) {
  const audio = Object.assign(new EventTarget(), { paused: false, seeking: false, ended: false })
  const observing = Promise.withResolvers()
  const listen = audio.addEventListener.bind(audio)
  audio.addEventListener = (name, callback, options) => {
    listen(name, callback, options)
    if (name === 'timeupdate') observing.resolve()
  }
  const player = new EventEmitter()
  let time = 20
  player.player = audio
  player.getCurrentTime = () => time
  const controller = new AbortController()
  const opened = { id: 'own-session', currentTime: 20, progressEpoch: 3 }
  const loaded = Promise.withResolvers()
  const events = []
  const handler = {
    mediaReady: true, player, currentSessionId: null, progressSequence: 0, listeningTimeSinceSync: 0,
    getCurrentTime: player.getCurrentTime,
    studySafeProgress: (time) => time,
    stopPlayInterval() {},
    cancelStudyLoop() {},
    clearPendingSeek() {},
    resetPlayer() { this.currentSessionId = null; events.push('reset') },
    async load(_book, _episode, _play, _rate, _start, attempt) {
      if (pendingOpen) await pendingOpen
      this.currentSessionId = opened.id
      attempt.opened = opened
      attempt.show()
      attempt.gestureDenied = earlyDenial
      loaded.resolve()
      return opened
    }
  }
  player.pause = () => events.push('pause')
  const request = {
    book: book('item'), playbackTimeout: 1000, signal: controller.signal,
    session: { beforeDispatch() { if (controller.signal.aborted) throw new actions.ChiefActionError('ABORTED_BEFORE_COMMIT') } },
    close: async (id) => { events.push(id) }
  }
  return {
    handler, request, loaded: loaded.promise, observing: observing.promise, controller, events, audio,
    run: () => playback.runChiefPlayback(handler, request, 1, () => events.push('shown'), () => events.push('hidden')),
    tick(value) { time = value; audio.dispatchEvent(new Event('timeupdate')) }
  }
}

test('resume confirms advancing audio and does not treat saved or seek values as playback', async () => {
  const setup = playbackFixture()
  const pending = setup.run()
  await setup.observing
  setup.audio.seeking = true
  setup.tick(40)
  setup.audio.seeking = false
  setup.tick(20)
  setup.tick(20.5)
  expect(await pending).toBe(20.5)
  expect(setup.events).toEqual(['shown'])
})

test('early native gesture rejection pauses and closes only that owned playback', async () => {
  const setup = playbackFixture({ earlyDenial: true })
  await expect(setup.run()).rejects.toMatchObject({ code: 'GESTURE_REQUIRED' })
  expect(setup.events).toEqual(['shown', 'pause', 'reset', 'hidden', 'own-session'])
})

test('cancelled and superseded action playback cannot close an adopted local session', async () => {
  const first = playbackFixture()
  const pendingFirst = first.run()
  await first.observing
  first.controller.abort()
  await expect(pendingFirst).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
  expect(first.events).toEqual(['shown', 'pause', 'reset', 'hidden', 'own-session'])

  const second = playbackFixture()
  const pendingSecond = second.run()
  await second.observing
  second.handler.chiefPlayback.supersede()
  await expect(pendingSecond).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
  expect(second.events).toEqual(['shown'])
})


test('resume refuses finished books and leaves the player untouched', async () => {
  const setup = fixture(() => ({ ...book('item'), userMediaProgress: { isFinished: true, currentTime: 99 } }))
  let opened = 0
  setup.bus.on('chief-resume-book', () => { opened++ })
  expect((await run(setup, 'resume_book', { itemId: 'item' })).error.code).toBe('ALREADY_FINISHED')
  expect(opened).toBe(0)
  expect(setup.calls[0].params).toEqual({ expanded: 1, include: 'progress' })
})

test('cancellation after closing a prior lease never claims that no request was sent', async () => {
  const setup = playbackFixture()
  setup.handler.currentSessionId = 'prior-session'
  setup.handler.progressEpoch = 2
  setup.handler.setSessionId = (id) => { setup.handler.currentSessionId = id }
  setup.request.close = async (id, data, beforeDispatch) => {
    beforeDispatch()
    expect(id).toBe('prior-session')
    expect(data).toEqual({ currentTime: 20, timeListened: 0, epoch: 2, seq: 1 })
    expect(setup.handler.currentSessionId).toBeNull()
    setup.controller.abort()
  }
  const outcome = setup.run()
  await expect(outcome).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
  expect(setup.events).toEqual(['reset', 'hidden'])
})


function stagedVueMethod(file, name, scope = {}) {
  const source = readFileSync(join(temp, file), 'utf8')
  const method = new RegExp(`^    (?:async )?${name}\\([^)]*\\) \\{[\\s\\S]*?^    \\},?`, 'm').exec(source)
  if (!method) throw new Error(`Missing staged Vue method ${name}`)
  return new Function(...Object.keys(scope), `return ({ ${method[0]} }).${name}`)(...Object.values(scope))
}

test('chief resume protects saved A–B progress, stops the old loop, and ignores the closing lease echo', async () => {
  const layoutUpdate = stagedVueMethod('layouts/default.vue', 'userMediaProgressUpdate')
  const playerUpdate = stagedVueMethod('components/app/MediaPlayerContainer.vue', 'playbackTimeUpdate')
  const source = readFileSync(join(temp, 'players/PlayerHandler.js'), 'utf8')
    .replace(/^import (\w+) from '\.\/\w+'$/gm, 'const $1 = class {}')
  const { default: PlayerHandler } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const pausedTime = 8.154666667
  const state = { globals: { isCasting: false }, playbackSessionId: 'old-lease', streamIsPlaying: false }
  const observed = []
  const seeks = []
  const store = {
    state,
    getters: { getIsMediaStreaming: (item) => item === 'item' },
    commit(type, value) {
      if (type === 'setPlaybackSessionId') state.playbackSessionId = value
      if (type === 'user/updateMediaProgress') observed.push(value.sessionId)
    }
  }
  const handler = new PlayerHandler({ $store: store, setCurrentTime() {} })
  const component = { playerHandler: handler }
  const emitProgress = (sessionId, currentTime) => layoutUpdate.call({
    $store: store,
    $eventBus: { $emit(event, ...args) { if (event === 'playback-time-update') playerUpdate.call(component, ...args) } }
  }, { sessionId, data: { libraryItemId: 'item', currentTime } })
  const usePausedPlayer = () => {
    handler.mediaReady = true
    handler.playerState = 'PAUSED'
    handler.player = { getCurrentTime: () => pausedTime, seek(time) { seeks.push(time) }, destroy() {} }
  }
  handler.setSessionId('old-lease')
  handler.progressEpoch = 2
  usePausedPlayer()
  handler.studyLoop = { start: 5, end: 10, lastClock: pausedTime }
  handler.studyProgressFloor = 42
  handler.pendingSeek = { study: true, from: pausedTime }
  handler.playInterval = setInterval(() => {}, 1000)
  handler.heartbeatInterval = setInterval(() => {}, 1000)
  let opens = 0
  handler.load = async () => {
    opens++
    throw new actions.ChiefActionError('GESTURE_REQUIRED')
  }
  const request = {
    book: book('item'), playbackTimeout: 1000, signal: new AbortController().signal,
    session: { beforeDispatch() {} },
    close: async (id, data, beforeDispatch) => {
      expect(data).toEqual({ currentTime: 42, timeListened: 0, epoch: 2, seq: 1 })
      beforeDispatch()
      expect(state.playbackSessionId).toBeNull()
      expect(handler.studyLoop).toBeNull()
      expect(handler.pendingSeek).toBeNull()
      expect(handler.playInterval).toBeNull()
      emitProgress(id, pausedTime)
    }
  }
  try {
    await expect(playback.runChiefPlayback(handler, request, 1, () => {}, () => {})).rejects.toMatchObject({ code: 'GESTURE_REQUIRED' })
    expect(opens).toBe(1)
    expect(observed).toEqual(['old-lease'])
    expect(seeks).toEqual([])

    usePausedPlayer()
    handler.setSessionId('new-lease')
    emitProgress('other-lease', 20)
    expect(observed).toEqual(['old-lease', 'other-lease'])
    expect(seeks).toEqual([20])
  } finally {
    handler.stopPlayInterval()
    clearInterval(handler.heartbeatInterval)
    handler.clearPendingSeek()
  }
})
