const express = require('express')

const bookPath = '/items/:id/study-cards'
const cardPath = bookPath + '/:cardId'
const itemIdPattern = /^[a-zA-Z0-9_-]{1,64}$/
const cardIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const studyCardAccountTypes = new Set(['root', 'admin', 'user'])
const parseCardJson = express.json({ limit: '32kb', inflate: false })
const errorStatuses = new Map([
  ['UNAUTHENTICATED', 401],
  ['FORBIDDEN', 403],
  ['NOT_FOUND', 404],
  ['INVALID_INPUT', 400],
  ['POSITION_UNAVAILABLE', 409],
  ['CARD_LIMIT', 409],
  ['SCHEDULE_LIMIT', 409],
  ['REVIEW_LIMIT', 409],
  ['REVIEW_NOT_DUE', 409],
  ['STUDY_BUSY', 503],
  ['STUDY_UNAVAILABLE', 503]
])

class CardRequestError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function fail(code) {
  throw new CardRequestError(code)
}

function respondError(res, code) {
  const publicCode = errorStatuses.has(code) ? code : 'STUDY_UNAVAILABLE'
  return res.status(errorStatuses.get(publicCode)).json({ error: { code: publicCode } })
}

// Runs before the common request parsers so that a private answer with a
// malformed JSON envelope is never put in a framework diagnostic response.
function prepareRequest(req, res, next) {
  res.set('Cache-Control', 'no-store')
  if (req.method !== 'POST') return next()
  if (!req.is('application/json')) return respondError(res, 'INVALID_INPUT')
  return parseCardJson(req, res, (error) => (error ? respondError(res, 'INVALID_INPUT') : next()))
}

function hasUnpairedSurrogates(value) {
  for (const character of value) {
    const point = character.codePointAt(0)
    if (point >= 0xd800 && point <= 0xdfff) return true
  }
  return false
}

function cardText(value, maxPoints) {
  if (typeof value !== 'string' || value.includes('\0') || hasUnpairedSurrogates(value)) fail('INVALID_INPUT')
  const text = value.trim()
  if (!text || Buffer.byteLength(text, 'utf8') > maxPoints * 4 || Array.from(text).length > maxPoints) fail('INVALID_INPUT')
  return text
}

function parseCreate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2 ||
    !Object.hasOwn(body, 'question') || !Object.hasOwn(body, 'answer')) fail('INVALID_INPUT')
  return { question: cardText(body.question, 500), answer: cardText(body.answer, 2000) }
}

function parseList(query) {
  if (Object.keys(query).some((key) => key !== 'cursor' && key !== 'limit')) fail('INVALID_INPUT')
  const { cursor, limit } = query
  if (cursor !== undefined && (typeof cursor !== 'string' || !cardIdPattern.test(cursor))) fail('INVALID_INPUT')
  if (limit !== undefined && (typeof limit !== 'string' || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit))) fail('INVALID_INPUT')
  return { cursor: cursor ?? null, limit: limit === undefined ? 20 : Number(limit) }
}

function toScope(user, item) {
  // Sequelize represents these timestamps as Dates. Never coerce a missing
  // timestamp to epoch zero, because that would weaken the ID binding.
  const userCreatedAt = user.createdAt?.getTime?.()
  const itemCreatedAt = item.createdAt?.getTime?.()
  if (!Number.isSafeInteger(userCreatedAt) || userCreatedAt < 0 || !Number.isSafeInteger(itemCreatedAt) || itemCreatedAt < 0) fail('NOT_FOUND')
  return { userId: user.id, userCreatedAt, itemId: item.id, itemCreatedAt }
}

function inspectPosition(item, position) {
  if (!item.media.hasAudioTracks || !Number.isFinite(item.media.duration) || item.media.duration <= 0 ||
    !Number.isFinite(position) || position < 0 || position >= item.media.duration) {
    fail('POSITION_UNAVAILABLE')
  }
  return position
}

function toQuestion(card) {
  return { id: card.id, question: card.question, position: card.position, createdAt: card.createdAt }
}

function requestIdentity(req) {
  const authenticatedId = req.user?.id
  if (typeof authenticatedId !== 'string' || !itemIdPattern.test(authenticatedId)) fail('UNAUTHENTICATED')
  const { id } = req.params
  if (typeof id !== 'string' || !itemIdPattern.test(id)) fail('INVALID_INPUT')
  return { authenticatedId, id }
}

function withStudyBook(database, { authenticatedId, id }, readProgress, work) {
  return database.sequelize.transaction(async (transaction) => {
    const user = await database.userModel.findByPk(authenticatedId, { transaction })
    if (!user || !user.isActive || user.isLocked || !studyCardAccountTypes.has(user.type)) fail('FORBIDDEN')
    const item = await database.libraryItemModel.findByPk(id, { transaction })
    if (!item?.isBook || item.isMissing || item.isInvalid) fail('NOT_FOUND')
    item.media = await item.getMedia({ transaction })
    if (!item.media || !user.checkCanAccessLibraryItem(item)) fail('NOT_FOUND')
    const progress = readProgress ? await database.mediaProgressModel.findOne({
      where: { userId: user.id, mediaItemType: 'book', mediaItemId: item.media.id },
      order: [['updatedAt', 'DESC'], ['id', 'ASC']],
      transaction
    }) : null

    // The main library authorization and progress above use one read
    // snapshot. The study operation below is synchronous.
    const scope = toScope(user, item)
    if (!global.DopameStudyStore) fail('STUDY_UNAVAILABLE')
    return work({ item, user, scope, progress, store: global.DopameStudyStore })
  })
}

function respondStudyException(res, error) {
  const code = error?.code ?? error?.original?.code
  if (code === 'INVALID_PARAMETERS') return respondError(res, 'INVALID_INPUT')
  return respondError(res, /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(code ?? '') ? 'STUDY_BUSY' : code)
}

function registerStudyCardRoutes(router, database) {
  const routes = (action) => async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const identity = requestIdentity(req)
      const { cardId } = req.params
      if (cardId !== undefined && !cardIdPattern.test(cardId)) fail('INVALID_INPUT')
      const body = action === 'create' ? parseCreate(req.body) : null
      const page = action === 'list' ? parseList(req.query) : null

      const value = await withStudyBook(database, identity, action === 'create', ({ item, scope, progress, store }) => {
        if (action === 'list') {
          const { cards, nextCursor } = store.list(scope, page.limit, page.cursor)
          return { cards: cards.map(toQuestion), nextCursor }
        }
        if (action === 'create') {
          if (!progress || progress.isFinished) fail('POSITION_UNAVAILABLE')
          const position = inspectPosition(item, progress.currentTime)
          return { card: toQuestion(store.create(scope, { ...body, position })) }
        }

        const card = store.find(scope, cardId)
        if (!card) fail('NOT_FOUND')
        if (action === 'answer') return { answer: card.answer }
        return { position: inspectPosition(item, card.position) }
      })
      return res.status(action === 'create' ? 201 : 200).json(value)
    } catch (error) {
      // Never reflect storage exceptions, absolute paths, or submitted text.
      return respondStudyException(res, error)
    }
  }
  router.get(bookPath, routes('list'))
  router.post(bookPath, routes('create'))
  router.get(cardPath + '/answer', routes('answer'))
  router.get(cardPath + '/position', routes('position'))
}

module.exports = registerStudyCardRoutes
module.exports.prepareRequest = prepareRequest
module.exports.requestIdentity = requestIdentity
module.exports.withStudyBook = withStudyBook
module.exports.fail = fail
module.exports.respondStudyException = respondStudyException
