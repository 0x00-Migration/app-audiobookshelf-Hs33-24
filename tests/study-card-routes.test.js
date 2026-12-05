import { afterEach, expect, test } from 'bun:test'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import registerStudyCardRoutes from '../src/study-card-routes.cjs'
import registerStudyScheduleRoutes from '../src/study-schedule-routes.cjs'
import registerStudyReviewRoutes from '../src/study-review-routes.cjs'
import reviewLogic from '../src/study-review.cjs'

const bookPath = '/items/:id/study-cards'
const cardPath = bookPath + '/:cardId'
const cardId = 'a9fe2994-3198-42bc-b672-64f7e971b311'
const createdAt = new Date('2026-12-04T00:00:00Z')

function fixture() {
  const hooks = new Map()
  const router = {
    get: (path, handler) => hooks.set('GET ' + path, handler),
    post: (path, handler) => hooks.set('POST ' + path, handler)
  }
  const tx = {}
  const fetched = []
  const writes = []
  const user = {
    id: 'user-1', createdAt, isActive: true, isLocked: false, type: 'user',
    canAccess: true,
    checkCanAccessLibraryItem(item) {
      expect(item.media.id).toBe('media-1')
      return this.canAccess
    }
  }
  const media = { id: 'media-1', duration: 25, hasAudioTracks: true }
  const item = {
    id: 'book-1', createdAt, isBook: true, isMissing: false, isInvalid: false,
    getMedia: async ({ transaction }) => {
      expect(transaction).toBe(tx)
      fetched.push('media')
      return media
    }
  }
  let open = false
  const progress = { currentTime: 17.5, isFinished: false }
  const database = {
    sequelize: {
      async transaction(run) {
        open = true
        try {
          return await run(tx)
        } finally {
          open = false
        }
      }
    },
    userModel: {
      async findByPk(id, { transaction }) {
        expect(transaction).toBe(tx)
        fetched.push('user')
        return id === user.id ? user : null
      }
    },
    libraryItemModel: {
      async findByPk(id, { transaction }) {
        expect(transaction).toBe(tx)
        fetched.push('item')
        return id === item.id ? item : null
      }
    },
    mediaProgressModel: {
      async findOne({ transaction, where, order }) {
        expect(transaction).toBe(tx)
        expect(where).toEqual({ userId: user.id, mediaItemType: 'book', mediaItemId: media.id })
        expect(order).toEqual([['updatedAt', 'DESC'], ['id', 'ASC']])
        fetched.push('progress')
        return progress
      }
    }
  }
  const card = { id: cardId, question: 'Existing question', answer: 'Private answer', position: 17.5, createdAt: createdAt.getTime() }
  const expectedScope = { userId: user.id, userCreatedAt: createdAt.getTime(), itemId: item.id, itemCreatedAt: createdAt.getTime() }
  const sameCardOwner = (scope) => Object.entries(expectedScope).every(([key, value]) => scope[key] === value)
  const store = {
    list(scope, limit, cursor) {
      expect(open).toBe(true)
      expect(sameCardOwner(scope)).toBe(true)
      expect([20, 50]).toContain(limit)
      expect([null, cardId]).toContain(cursor)
      return { cards: [card], nextCursor: null }
    },
    create(scope, data) {
      expect(open).toBe(true)
      expect(sameCardOwner(scope)).toBe(true)
      writes.push(data)
      return { ...card, ...data }
    },
    find(scope, id) {
      expect(open).toBe(true)
      return sameCardOwner(scope) && id === card.id ? card : null
    }
  }
  globalThis.DopameStudyStore = store
  registerStudyCardRoutes(router, database)

  const call = async (route, options = {}) => {
    const req = { user: { id: 'user-1' }, params: { id: 'book-1' }, query: {}, ...options }
    const reply = { headers: {} }
    const res = {
      set(key, value) { reply.headers[key] = value; return res },
      status(value) { reply.status = value; return res },
      json(body) { reply.body = body; return res }
    }
    await hooks.get(route)(req, res)
    expect(reply.headers['Cache-Control']).toBe('no-store')
    return reply
  }
  return { user, item, media, progress, fetched, writes, call, card, store, database }
}

afterEach(() => { delete globalThis.DopameStudyStore })

test('lists questions and creates cards at the fresh saved clock without disclosing answers', async () => {
  const f = fixture()
  const list = await f.call('GET ' + bookPath, { query: { limit: '50', cursor: cardId } })
  expect(list.status).toBe(200)
  expect(list.body).toEqual({ cards: [{ id: cardId, question: f.card.question, position: 17.5, createdAt: createdAt.getTime() }], nextCursor: null })
  expect(f.fetched).toEqual(['user', 'item', 'media'])

  const { status, body } = await f.call('POST ' + bookPath, { body: { question: '  <b>题</b>  ', answer: ' 🍎 '.repeat(300) } })
  expect(status).toBe(201)
  expect(f.writes).toEqual([{ question: '<b>题</b>', answer: ' 🍎 '.repeat(300).trim(), position: 17.5 }])
  expect(f.fetched.slice(-4)).toEqual(['user', 'item', 'media', 'progress'])
  expect(body).toEqual({ card: { id: cardId, question: '<b>题</b>', position: 17.5, createdAt: createdAt.getTime() } })
})

test('denies stale identity, policy revocation, missing books and card ownership mismatch', async () => {
  const f = fixture()
  const answer = 'GET ' + cardPath + '/answer'
  const opts = { params: { id: 'book-1', cardId } }
  expect((await f.call(answer, { ...opts, user: undefined })).status).toBe(401)
  f.user.isLocked = true
  expect((await f.call(answer, opts)).status).toBe(403)
  f.user.isLocked = false
  for (const type of ['guest', 'owner', 'USER', '', undefined, null]) {
    f.user.type = type
    expect((await f.call(answer, opts)).body).toEqual({ error: { code: 'FORBIDDEN' } })
  }
  expect(f.fetched.every((entry) => entry === 'user')).toBe(true)
  for (const type of ['root', 'admin', 'user']) {
    f.user.type = type
    expect((await f.call(answer, opts)).body).toEqual({ answer: 'Private answer' })
  }
  f.user.isActive = false
  expect((await f.call(answer, opts)).status).toBe(403)
  f.user.isActive = true
  f.user.canAccess = false
  expect((await f.call(answer, opts)).status).toBe(404)
  f.user.canAccess = true
  f.item.isMissing = true
  expect((await f.call(answer, opts)).status).toBe(404)
  f.item.isMissing = false
  f.item.isInvalid = true
  expect((await f.call(answer, opts)).status).toBe(404)
  f.item.isInvalid = false
  f.item.isBook = false
  expect((await f.call(answer, opts)).status).toBe(404)
  f.item.isBook = true
  expect((await f.call(answer, opts)).body).toEqual({ answer: 'Private answer' })
  // Simulate an accidentally reused primary key. The new creation timestamp
  // cannot resolve the former identity's cards.
  f.user.createdAt = new Date(createdAt.getTime() + 1)
  expect((await f.call(answer, opts)).body).toEqual({ error: { code: 'NOT_FOUND' } })
})

test('refuses invalid position on saved creation and on fresh media shortening', async () => {
  const f = fixture()
  const body = { question: 'Q', answer: 'A' }
  for (const position of [null, -1, 25, Infinity, NaN]) {
    f.progress.currentTime = position
    expect((await f.call('POST ' + bookPath, { body })).body).toEqual({ error: { code: 'POSITION_UNAVAILABLE' } })
  }
  f.progress.currentTime = 0
  f.progress.isFinished = true
  expect((await f.call('POST ' + bookPath, { body })).status).toBe(409)
  f.progress.isFinished = false
  f.media.hasAudioTracks = false
  expect((await f.call('POST ' + bookPath, { body })).status).toBe(409)
  f.media.hasAudioTracks = true
  expect((await f.call('POST ' + bookPath, { body })).body.card.position).toBe(0)
  const position = 'GET ' + cardPath + '/position'
  const opts = { params: { id: 'book-1', cardId } }
  expect((await f.call(position, opts)).body).toEqual({ position: 17.5 })
  f.media.duration = 17.5
  expect((await f.call(position, opts)).body).toEqual({ error: { code: 'POSITION_UNAVAILABLE' } })
})

test('rejects ambiguous input and returns bounded error codes instead of exceptions', async () => {
  const f = fixture()
  for (const query of [{ limit: ['1', '2'] }, { limit: '51' }, { cursor: ['x'] }, { extra: 'x' }]) {
    expect((await f.call('GET ' + bookPath, { query })).status).toBe(400)
  }
  for (const body of [
    { question: 'Q', answer: 'A', position: 0 },
    { question: ' ', answer: 'A' },
    { question: '\uD800', answer: 'A' },
    { question: 'Q', answer: 'te\0st' },
    { question: '🥝'.repeat(501), answer: 'A' },
    { question: 'Q', answer: '🥝'.repeat(2001) }
  ]) {
    expect((await f.call('POST ' + bookPath, { body })).status).toBe(400)
  }
  expect(f.fetched).toEqual([])
  expect((await f.call('POST ' + bookPath, { body: { question: '🥝'.repeat(500), answer: '🥝'.repeat(2000) } })).status).toBe(201)

  f.store.create = () => { throw Object.assign(new Error('private path'), { code: 'CARD_LIMIT' }) }
  expect((await f.call('POST ' + bookPath, { body: { question: 'Q', answer: 'A' } })).body).toEqual({ error: { code: 'CARD_LIMIT' } })
  f.store.create = () => { throw Object.assign(new Error('private input'), { code: 'INVALID_PARAMETERS' }) }
  const invalid = await f.call('POST ' + bookPath, { body: { question: 'Q', answer: 'A' } })
  expect(invalid.status).toBe(400)
  expect(invalid.body).toEqual({ error: { code: 'INVALID_INPUT' } })
  f.store.list = () => { throw new Error('private path') }
  expect((await f.call('GET ' + bookPath)).body).toEqual({ error: { code: 'STUDY_UNAVAILABLE' } })
})

test('Express card request pipeline blocks malformed, oversized, non-JSON and compressed bodies before auth and controller', async () => {
  const f = fixture()
  const app = express()
  const authenticatedApi = express()
  let authCalls = 0
  app.use('/api' + bookPath, registerStudyCardRoutes.prepareRequest)
  app.use(express.urlencoded({ extended: true, limit: '5mb' }))
  app.use(express.json({ limit: '10mb' }))
  app.use('/api', (req, res, next) => {
    authCalls++
    req.user = { id: f.user.id }
    next()
  }, authenticatedApi)
  registerStudyCardRoutes(authenticatedApi, f.database)

  const directory = mkdtempSync(join(tmpdir(), 'abs-card-http-'))
  const socketPath = join(directory, 'http')
  const server = createServer(app)
  const send = (body, contentType, contentEncoding) => new Promise((resolve, reject) => {
    const headers = { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) }
    if (contentEncoding) headers['Content-Encoding'] = contentEncoding
    const req = request({ socketPath, method: 'POST', path: '/api/items/book-1/study-cards', headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.once('error', reject)
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.setTimeout(3000, () => req.destroy(new Error('Study card request timed out')))
    req.once('error', reject)
    req.end(body)
  })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    const valid = JSON.stringify({ question: 'Q', answer: 'A' })
    const rejected = [
      ['{"question":"private-malformed","answer":', 'application/json'],
      [JSON.stringify({ question: 'Q', answer: 'x'.repeat(32 * 1024) }), 'application/json'],
      [valid, 'text/plain'],
      [gzipSync(valid), 'application/json', 'gzip']
    ]
    for (const args of rejected) {
      const { status, headers, text } = await send(...args)
      expect(status).toBe(400)
      expect(headers['cache-control']).toBe('no-store')
      expect(headers['content-type']).toMatch(/^application\/json\b/)
      expect(text).toBe('{"error":{"code":"INVALID_INPUT"}}')
      expect(authCalls).toBe(0)
      expect(f.fetched).toEqual([])
      expect(f.writes).toEqual([])
    }
    const ok = await send(valid, 'application/json')
    expect(ok.status).toBe(201)
    expect(ok.headers['cache-control']).toBe('no-store')
    expect(authCalls).toBe(1)
    expect(f.writes).toEqual([{ question: 'Q', answer: 'A', position: 17.5 }])
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    rmSync(directory, { recursive: true, force: true })
  }
})

test('Express schedule requests enforce JSON, current authorization, account isolation, media access and quota errors', async () => {
  const f = fixture()
  const app = express()
  const authenticatedApi = express()
  const path = '/api/items/book-1/study-schedule'
  const plans = new Map()
  const member = { ...f.user, id: 'member-2', type: 'user' }
  let quota = false
  let authCalls = 0
  const originalFind = f.database.userModel.findByPk
  f.database.userModel.findByPk = (id, options) => id === member.id ? Promise.resolve(member) : originalFind(id, options)
  const originalProgress = f.database.mediaProgressModel.findOne
  f.database.mediaProgressModel.findOne = (options) => {
    if (options.where.userId !== member.id) return originalProgress(options)
    expect(options.where).toEqual({ userId: member.id, mediaItemType: 'book', mediaItemId: f.media.id })
    return Promise.resolve(f.progress)
  }
  f.store.getSchedule = (scope) => plans.get(JSON.stringify(scope)) ?? null
  f.store.replaceSchedule = (scope, plan) => {
    if (quota) throw Object.assign(new Error('private-fixture-path'), { code: 'SCHEDULE_LIMIT' })
    plans.set(JSON.stringify(scope), plan)
    return plan
  }
  app.use('/api/items/:id/study-schedule', registerStudyCardRoutes.prepareRequest)
  app.use(express.urlencoded({ extended: true, limit: '5mb' }))
  app.use(express.json({ limit: '10mb' }))
  app.use('/api', (req, res, next) => {
    authCalls++
    const id = req.get('x-study-fixture-user')
    if (id) req.user = { id }
    next()
  }, authenticatedApi)
  registerStudyScheduleRoutes(authenticatedApi, f.database)

  const directory = mkdtempSync(join(tmpdir(), 'abs-schedule-http-'))
  const socketPath = join(directory, 'http')
  const server = createServer(app)
  const send = ({ method = 'GET', user = f.user.id, body, type = 'application/json', encoding, query = '' } = {}) =>
    new Promise((resolve, reject) => {
      const headers = {}
      if (user) headers['x-study-fixture-user'] = user
      if (body !== undefined) {
        headers['Content-Type'] = type
        headers['Content-Length'] = Buffer.byteLength(body)
      }
      if (encoding) headers['Content-Encoding'] = encoding
      const req = request({ socketPath, method, path: path + query, headers }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.once('error', reject)
        res.once('end', () => {
          try {
            expect(res.headers['cache-control']).toBe('no-store')
            expect(res.headers['content-type']).toMatch(/^application\/json\b/)
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          } catch (error) { reject(error) }
        })
      })
      req.setTimeout(3000, () => req.destroy(new Error('Study schedule request timed out')))
      req.once('error', reject)
      req.end(body)
    })
  const error = (status, code) => ({ status, body: { error: { code } } })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    const day = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
    const body = JSON.stringify({ startDate: day, endDate: day, timeZone: 'UTC', minutesPerDay: 1 })
    for (const invalid of [
      { body: '{"startDate":"private-fixture-text",', type: 'application/json' },
      { body: JSON.stringify({ extra: 'private-fixture-text'.repeat(2000) }), type: 'application/json' },
      { body, type: 'text/plain' },
      { body: gzipSync(body), encoding: 'gzip' }
    ]) {
      expect(await send({ method: 'POST', ...invalid })).toEqual(error(400, 'INVALID_INPUT'))
      expect(authCalls).toBe(0)
      expect(f.fetched).toEqual([])
    }
    expect(await send({ user: null })).toEqual(error(401, 'UNAUTHENTICATED'))
    expect(await send({ method: 'POST', user: null, body })).toEqual(error(401, 'UNAUTHENTICATED'))
    expect(await send({ query: '?unexpected=1' })).toEqual(error(400, 'INVALID_INPUT'))
    expect(await send({ method: 'POST', query: '?unexpected=1', body })).toEqual(error(400, 'INVALID_INPUT'))

    const first = await send({ method: 'POST', body })
    expect(first).toMatchObject({ status: 200, body: { schedule: { progressMs: 17500 } } })
    expect(await send()).toEqual(first)
    expect(await send({ user: member.id })).toEqual({ status: 200, body: { schedule: null } })
    f.progress.currentTime = 10
    const other = await send({ method: 'POST', user: member.id, body })
    expect(other).toMatchObject({ status: 200, body: { schedule: { progressMs: 10000 } } })
    expect(await send()).toEqual(first)
    expect(await send({ user: member.id })).toEqual(other)
    member.type = 'unexpected-role'
    expect(await send({ user: member.id })).toEqual(error(403, 'FORBIDDEN'))
    member.type = 'user'
    member.canAccess = false
    expect(await send({ user: member.id })).toEqual(error(404, 'NOT_FOUND'))
    expect(await send({ method: 'POST', user: member.id, body })).toEqual(error(404, 'NOT_FOUND'))
    f.media.hasAudioTracks = false
    expect(await send()).toEqual(error(409, 'POSITION_UNAVAILABLE'))
    expect(await send({ method: 'POST', body })).toEqual(error(409, 'POSITION_UNAVAILABLE'))
    f.media.hasAudioTracks = true
    quota = true
    expect(await send({ method: 'POST', body })).toEqual(error(409, 'SCHEDULE_LIMIT'))
    expect(await send()).toEqual(first)
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    rmSync(directory, { recursive: true, force: true })
  }
})

test('Express review checks current bookmark identity, account scope, malformed bodies, playback targets and due state', async () => {
  const f = fixture()
  const router = express.Router()
  const app = express()
  const base = '/api/items/book-1/study-review'
  const mark = { libraryItemId: f.item.id, time: 17.125, createdAt: 1796428800010, title: 'Original title' }
  f.user.bookmarks = [mark, { ...mark, libraryItemId: 'another-book' }]
  const member = { ...f.user, id: 'member-2', bookmarks: [{ ...mark }] }
  const originalFind = f.database.userModel.findByPk
  f.database.userModel.findByPk = (id, options) => id === member.id ? Promise.resolve(member) : originalFind(id, options)

  const data = new Map()
  const rowsFor = (scope) => data.get(JSON.stringify(scope)) ?? new Map()
  const sourceKey = ({ time, createdAt }) => time + ':' + createdAt
  let full = false
  f.store.listReviews = (scope) => Array.from(rowsFor(scope).values())
  f.store.findReview = (scope, source) => rowsFor(scope).get(sourceKey(source)) ?? null
  f.store.enqueueReview = (scope, source, initial) => {
    const rows = rowsFor(scope)
    const old = rows.get(sourceKey(source))
    if (old) return record(old)
    if (full) throw Object.assign(new Error('private-review-fixture'), { code: 'REVIEW_LIMIT' })
    rows.set(sourceKey(source), { ...source, ...initial })
    data.set(JSON.stringify(scope), rows)
    return initial
  }
  const record = ({ stage, nextReviewDate, timeZone }) => ({ stage, nextReviewDate, timeZone })
  f.store.advanceReview = (scope, source, action, now) => {
    const rows = rowsFor(scope)
    const prior = rows.get(sourceKey(source))
    if (!prior) return null
    const next = reviewLogic.advanceReview(record(prior), action, now)
    if (!next) throw Object.assign(new Error('private-review-fixture'), { code: 'REVIEW_NOT_DUE' })
    rows.set(sourceKey(source), { ...source, ...next })
    return next
  }
  let authCalls = 0
  app.use('/api/items/:id/study-review', registerStudyCardRoutes.prepareRequest)
  app.use(express.urlencoded({ extended: true, limit: '5mb' }))
  app.use(express.json({ limit: '10mb' }))
  app.use('/api', (req, res, next) => {
    authCalls++
    const id = req.get('x-study-fixture-user')
    if (id) req.user = { id }
    next()
  }, router)
  registerStudyReviewRoutes(router, f.database)

  const directory = mkdtempSync(join(tmpdir(), 'abs-review-http-'))
  const socketPath = join(directory, 'http')
  const server = createServer(app)
  const send = ({ method = 'GET', user = f.user.id, body, type = 'application/json', encoding, query = '' } = {}) =>
    new Promise((resolve, reject) => {
      const headers = {}
      if (user) headers['x-study-fixture-user'] = user
      if (body !== undefined) {
        headers['Content-Type'] = type
        headers['Content-Length'] = Buffer.byteLength(body)
      }
      if (encoding) headers['Content-Encoding'] = encoding
      const req = request({ socketPath, method, path: base + query, headers }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.once('error', reject)
        res.once('end', () => {
          try {
            expect(res.headers['cache-control']).toBe('no-store')
            expect(res.headers['content-type']).toMatch(/^application\/json\b/)
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          } catch (error) { reject(error) }
        })
      })
      req.setTimeout(3000, () => req.destroy(new Error('Study review request timed out')))
      req.once('error', reject)
      req.end(body)
    })
  const bad = (status, code) => ({ status, body: { error: { code } } })
  const input = (action, additional = {}) => ({
    action, time: mark.time, createdAt: mark.createdAt, ...(action === 'enqueue' ? { timeZone: 'UTC' } : {}), ...additional
  })
  const post = (action, additional, options = {}) => send({ method: 'POST', body: JSON.stringify(input(action, additional)), ...options })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    const valid = JSON.stringify(input('enqueue'))
    for (const invalid of [
      { body: '{"action":"private-fixture-text",', type: 'application/json' },
      { body: JSON.stringify({ extra: 'private-fixture-text'.repeat(2000) }), type: 'application/json' },
      { body: valid, type: 'text/plain' },
      { body: gzipSync(valid), encoding: 'gzip' }
    ]) expect(await send({ method: 'POST', ...invalid })).toEqual(bad(400, 'INVALID_INPUT'))
    expect(authCalls).toBe(0)
    expect(f.fetched).toEqual([])
    expect(await send({ user: null })).toEqual(bad(401, 'UNAUTHENTICATED'))
    expect(await post('enqueue', {}, { user: null })).toEqual(bad(401, 'UNAUTHENTICATED'))
    for (const query of ['?unexpected=1', '?offset=-1', '?offset[]=1', '?offset=10000000']) {
      expect(await send({ query })).toEqual(bad(400, 'INVALID_INPUT'))
    }
    expect(await post('enqueue', {}, { query: '?offset=0' })).toEqual(bad(400, 'INVALID_INPUT'))
    expect(await post('enqueue', { timeZone: '+08:00' })).toEqual(bad(400, 'INVALID_INPUT'))
    expect(await post('enqueue', { userId: member.id })).toEqual(bad(400, 'INVALID_INPUT'))
    expect(await post('enqueue', { time: '17.125' })).toEqual(bad(400, 'INVALID_INPUT'))
    expect(await post('enqueue', { time:17.126 })).toEqual(bad(404, 'NOT_FOUND'))
    expect(await post('position')).toEqual(bad(404, 'NOT_FOUND'))
    expect(await send()).toEqual({ status: 200, body: { timeZone:null, bookmarks:[
      { time:mark.time, createdAt:mark.createdAt, title:mark.title, review:null }
    ], nextOffset:null } })
    expect(await post('enqueue')).toMatchObject({ status:200, body:{ review:{ stage:0, isDue:true, timeZone:'UTC' } } })
    expect(await post('position')).toEqual({ status:200, body:{position:mark.time} })
    expect(await post('relisten')).toMatchObject({ body:{ review:{ stage:0, isDue:true } } })
    const mastered = await post('mastered')
    expect(mastered).toMatchObject({ status:200, body:{ review:{ stage:1, isDue:false } } })
    expect(await post('mastered')).toEqual(bad(409, 'REVIEW_NOT_DUE'))
    expect(await post('relisten')).toEqual(bad(409, 'REVIEW_NOT_DUE'))
    expect(await post('enqueue', {timeZone:'Asia/Shanghai'})).toEqual(mastered)

    mark.title = '<img src=x onerror=alert(1)>'
    expect((await send()).body.bookmarks[0]).toMatchObject({ title:mark.title, review:mastered.body.review })
    expect((await send({ user:member.id })).body.bookmarks[0].review).toBeNull()
    expect(await post('position', {}, { user:member.id })).toEqual(bad(404, 'NOT_FOUND'))
    member.type = 'historic-invalid-role'
    expect(await send({ user:member.id })).toEqual(bad(403, 'FORBIDDEN'))
    member.type = 'user'
    member.canAccess = false
    expect(await post('enqueue', {}, { user:member.id })).toEqual(bad(404, 'NOT_FOUND'))
    f.media.hasAudioTracks = false
    expect(await post('position')).toEqual(bad(409, 'POSITION_UNAVAILABLE'))
    f.media.hasAudioTracks = true

    f.user.bookmarks.shift()
    expect((await send()).body.bookmarks).toEqual([])
    expect(await post('position')).toEqual(bad(404, 'NOT_FOUND'))
    const recreated = { ...mark, createdAt:mark.createdAt+1, title:'Recreated' }
    f.user.bookmarks.push(recreated)
    expect((await send()).body.bookmarks[0].review).toBeNull()
    full = true
    expect(await post('enqueue', { createdAt:recreated.createdAt })).toEqual(bad(409, 'REVIEW_LIMIT'))
    full = false
    expect(await post('enqueue', { createdAt:recreated.createdAt })).toMatchObject({ body:{review:{stage:0,isDue:true}} })
    for (let i=1;i<=51;i++) f.user.bookmarks.push({ ...recreated, time:i/4 })
    const first = (await send()).body
    expect(first.bookmarks).toHaveLength(50)
    expect(first.bookmarks[0]).toMatchObject({ createdAt:recreated.createdAt, review:{isDue:true} })
    expect(first.nextOffset).toBe(50)
    expect((await send({ query:'?offset=50' })).body).toMatchObject({ nextOffset:null, bookmarks:[{},{}] })
    expect(Array.from(data.values())[0].size).toBe(2)
    expect(f.fetched).not.toContain('progress')
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    rmSync(directory, { recursive: true, force: true })
  }
})
