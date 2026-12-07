import { afterAll, beforeAll, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createContext, Script } from 'node:vm'

const root = fileURLToPath(new URL('../', import.meta.url))
let temp
let actions
let playback
let axiosPlugin

beforeAll(async () => {
  temp = mkdtempSync(join(tmpdir(), 'abs-chief-tests-'))
  cpSync(join(root, 'upstream/client'), temp, { recursive: true })
  for (const name of ['client-folders.patch', 'client-request-errors.patch', 'client-playback-progress.patch', 'client-desktop-tables.patch', 'client-desktop-layout.patch', 'client-chief-actions.patch']) {
    const staged = spawnSync('patch', ['-p1', '--batch', '--forward', '--fuzz=0', '-i', join(root, 'patches', name)], { cwd: temp })
    if (staged.status !== 0) throw new Error(`Patch failed: ${name}`)
  }
  actions = await import(pathToFileURL(join(temp, 'utils/chiefActions.js')).href)
  playback = await import(pathToFileURL(join(temp, 'players/chiefPlayback.js')).href)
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
  const handlers = actions.makeChiefHandlers(axios, store, { $emit: bus.emit.bind(bus) })
  return { handlers, calls, replaceSession, bus, listeners }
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

function startupFixture() {
  const names = JSON.parse(readFileSync(join(root, 'acde.config.jsonc'), 'utf8')).actions.map(({ name }) => name)
  const window = new EventTarget()
  const document = {}
  const callbacks = new Map()
  const activity = new Map()
  const registered = Promise.withResolvers()
  const loading = Promise.withResolvers()
  const script = new Script(readFileSync(join(temp, 'static/chief-actions.js'), 'utf8'), {
    importModuleDynamically(specifier) {
      expect(specifier).toBe('acde:actions')
      return loading.promise
    }
  })
  const context = createContext({
    document, window, Symbol, console,
    setTimeout(finish, delay) {
      expect(delay).toBe(10000)
      const timer = Symbol()
      activity.set(timer, finish)
      return timer
    },
    clearTimeout(timer) { activity.delete(timer) }
  })
  return {
    names, callbacks, activity, registered: registered.promise,
    start() { script.runInContext(context) },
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
    bind(handlers) { document[Symbol.for('audiobookshelf.chiefActions')](handlers) },
    startNuxt(handlers) {
      const source = readFileSync(join(temp, 'plugins/chief-actions.client.js'), 'utf8')
        .replace(/^import .*$/m, '')
        .replace('export default function', 'return function')
      const plugin = new Function('document', 'window', 'makeChiefHandlers', source)(document, window, () => handlers)
      const injected = {}
      let onReady
      window.onNuxtReady = (callback) => { onReady = callback }
      const app = { router: { currentRoute: { name: 'login' } } }
      plugin({ app }, (name, method) => { injected['$' + name] = method })
      onReady?.()
      return injected
    },
    hide(persisted) { window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted })) },
    run(name, input, controller = new AbortController()) { return callbacks.get(name)(input, { signal: controller.signal }) },
    expire() { for (const finish of activity.values()) finish() }
  }
}

function mountedHook(file, scope = {}) {
  const source = readFileSync(join(temp, file), 'utf8')
  const method = /^  ((?:async )?mounted\(\) \{[\s\S]*?^  \})/m.exec(source)
  if (!method) throw new Error('Missing staged Vue mounted hook in ' + file)
  return new Function(...Object.keys(scope), 'return ({' + method[1] + '}).mounted')(...Object.values(scope))
}

test('the first resume waits through Nuxt and saved login until the protected player installs its action listener', async () => {
  const setup = startupFixture()
  setup.start()
  setup.start()
  setup.hide(true)
  setup.loadHost()
  await setup.registered
  expect([...setup.callbacks.keys()]).toEqual(setup.names)
  const firstResume = setup.run('resume_book', { itemId: 'book' })
  expect(setup.activity.size).toBe(1)
  const listeners = new Set()
  let calls = 0
  const injected = setup.startNuxt({ resume_book(input, call) {
    expect(call.signal.aborted).toBe(false)
    expect(listeners.has('chief-resume-book')).toBe(true)
    calls++
    return { ok: true, output: { itemId: input.itemId, currentTime: 20.5 } }
  } })
  const auth = Promise.withResolvers()
  const mountLogin = mountedHook('pages/login.vue', { localStorage: { getItem() { return 'test-token' } } })
  const checking = mountLogin.call({
    ...injected, $route: { query: {} }, checkAuth: () => auth.promise,
    checkStatus() { throw Error('successful authorization should navigate to the protected layout') }
  })
  expect(setup.activity.size).toBe(1)
  expect(calls).toBe(0)
  auth.resolve(true)
  await checking
  expect(setup.activity.size).toBe(1)
  expect(calls).toBe(0)
  mountedHook('components/app/MediaPlayerContainer.vue').call({
    ...injected, $eventBus: { $on(name) { listeners.add(name) } }
  })
  expect(await firstResume).toEqual({ ok: true, output: { itemId: 'book', currentTime: 20.5 } })
  expect(calls).toBe(1)
  expect(setup.activity.size).toBe(0)
  setup.hide(false)
  expect(setup.callbacks.size).toBe(0)
})

test('an unsuccessful saved sign-in resolves the pending action as anonymous without waiting for interactive login', async () => {
  const setup = startupFixture()
  setup.start()
  setup.loadHost()
  await setup.registered
  const firstResume = setup.run('resume_book', { itemId: 'book' })
  const client = fixture(() => ({ isInit: true }))
  client.replaceSession(null)
  const injected = setup.startNuxt(client.handlers)
  const auth = Promise.withResolvers()
  const mountLogin = mountedHook('pages/login.vue', { localStorage: { getItem() { return 'test-token' } } })
  const checking = mountLogin.call({
    ...injected, $route: { query: {} }, $store: { state: { user: { user: null } } },
    checkAuth: () => auth.promise, checkStatus() {}
  })
  expect(client.calls).toEqual([])
  expect(setup.activity.size).toBe(1)
  auth.resolve(false)
  await checking
  expect((await firstResume).error.code).toBe('NOT_AUTHENTICATED')
  expect(client.calls.map((call) => call.path)).toEqual(['/status'])
  expect(setup.activity.size).toBe(0)
})

test('cold calls cancelled, timed out, or unloaded before client readiness never dispatch', async () => {
  const setup = startupFixture()
  setup.start()
  setup.loadHost()
  await setup.registered
  const aborted = new AbortController()
  const first = setup.run('resume_book', { itemId: 'book' }, aborted)
  aborted.abort()
  expect((await first).error.code).toBe('ABORTED_BEFORE_COMMIT')

  const second = setup.run('resume_book', { itemId: 'book' })
  setup.expire()
  expect((await second).error.code).toBe('NOT_READY')

  const third = setup.run('resume_book', { itemId: 'book' })
  setup.hide(false)
  setup.bind({ resume_book() { throw Error('an unloaded action cannot run') } })
  expect((await third).error.code).toBe('NOT_READY')
  expect(setup.activity.size).toBe(0)
  expect(setup.callbacks.size).toBe(0)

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


function stagedVueMethod(file, name) {
  const source = readFileSync(join(temp, file), 'utf8')
  const method = new RegExp(`^    ${name}\\([^)]*\\) \\{[\\s\\S]*?^    \\},`, 'm').exec(source)
  if (!method) throw new Error(`Missing staged Vue method ${name}`)
  return new Function(`return ({ ${method[0]} }).${name}`)()
}

test('closing a paused prior lease ignores its progress echo and proceeds to open the new session', async () => {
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
  let opens = 0
  handler.load = async () => {
    opens++
    throw new actions.ChiefActionError('GESTURE_REQUIRED')
  }
  const request = {
    book: book('item'), playbackTimeout: 1000, signal: new AbortController().signal,
    session: { beforeDispatch() {} },
    close: async (id, _data, beforeDispatch) => {
      beforeDispatch()
      expect(state.playbackSessionId).toBeNull()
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
    handler.clearPendingSeek()
  }
})
