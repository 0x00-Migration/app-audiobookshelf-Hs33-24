const { requestIdentity, withStudyBook, fail, respondStudyException } = require('./study-card-routes.cjs')
const { validReviewSource, bookmarkSource, bookmarkTitle, newReview, reviewStatus } = require('./study-review.cjs')

const reviewPath = '/items/:id/study-review'
const PAGE_SIZE = 50

function parseOffset(query) {
  if (Object.keys(query).some(key => key !== 'offset')) fail('INVALID_INPUT')
  const { offset } = query
  if (offset === undefined) return 0
  if (typeof offset !== 'string' || !/^(?:0|[1-9]\d{0,6})$/.test(offset)) fail('INVALID_INPUT')
  return Number(offset)
}

function parseAction(body, now) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('INVALID_INPUT')
  const { action, time, createdAt, timeZone } = body
  if (!['enqueue', 'relisten', 'mastered', 'position'].includes(action) || !validReviewSource({ time, createdAt })) fail('INVALID_INPUT')
  const keys = Object.keys(body)
  if (keys.length !== (action === 'enqueue' ? 4 : 3) ||
      keys.some(key => !['action', 'time', 'createdAt', ...(action === 'enqueue' ? ['timeZone'] : [])].includes(key))) fail('INVALID_INPUT')
  const initial = action === 'enqueue' ? newReview(timeZone, now) : null
  if (action === 'enqueue' && !initial) fail('INVALID_INPUT')
  return { action, source: { time, createdAt }, initial }
}

function key(source) {
  return `${source.time}:${source.createdAt}`
}

function localBookmarks(user, item) {
  if (!item.media.hasAudioTracks || !Number.isFinite(item.media.duration) || item.media.duration <= 0) fail('POSITION_UNAVAILABLE')
  const marks = new Map()
  for (const bookmark of Array.isArray(user.bookmarks) ? user.bookmarks : []) {
    if (bookmark?.libraryItemId !== item.id) continue
    const source = bookmarkSource(bookmark)
    if (source && source.time < item.media.duration) marks.set(key(source), { ...source, title: bookmarkTitle(bookmark.title) })
  }
  return marks
}

function getPage(marks, store, scope, offset, now) {
  const reviews = new Map(store.listReviews(scope).map(({ time, createdAt, ...record }) =>
    [key({ time, createdAt }), reviewStatus(record, now)]))
  const ordered = Array.from(marks, ([source, mark]) => ({ ...mark, review: reviews.get(source) ?? null }))
  const priority = ({ review }) => review?.isDue ? 0 : review ? 1 : 2
  ordered.sort((a, b) => priority(a) - priority(b) || a.time - b.time || a.createdAt - b.createdAt)
  return {
    timeZone: ordered.find(mark => mark.review)?.review.timeZone ?? null,
    bookmarks: ordered.slice(offset, offset + PAGE_SIZE),
    nextOffset: offset + PAGE_SIZE < ordered.length ? offset + PAGE_SIZE : null
  }
}

function registerStudyReviewRoutes(router, database) {
  const handler = (write) => async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const identity = requestIdentity(req)
      const now = Date.now()
      const offset = parseOffset(req.query)
      if (write && Object.keys(req.query).length) fail('INVALID_INPUT')
      const input = write ? parseAction(req.body, now) : null
      const result = await withStudyBook(database, identity, false, ({ item, user, scope, store }) => {
        const marks = localBookmarks(user, item)
        if (!input) return getPage(marks, store, scope, offset, now)
        const { action, source, initial } = input
        if (!marks.has(key(source))) fail('NOT_FOUND')
        if (action === 'enqueue') return { review: reviewStatus(store.enqueueReview(scope, source, initial), now) }
        if (action === 'position') {
          if (!store.findReview(scope, source)) fail('NOT_FOUND')
          return { position: source.time }
        }
        const review = store.advanceReview(scope, source, action, now)
        if (!review) fail('NOT_FOUND')
        return { review: reviewStatus(review, now) }
      })
      return res.json(result)
    } catch (error) {
      return respondStudyException(res, error)
    }
  }
  router.get(reviewPath, handler(false))
  router.post(reviewPath, handler(true))
}

module.exports = registerStudyReviewRoutes
