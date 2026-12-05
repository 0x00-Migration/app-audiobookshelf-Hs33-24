const { DAY_MS, calendarDate, dateNumber, localDateNumber, timeZoneFormatter } = require('./study-schedule.cjs')

const intervals = [1, 3, 7]
const MAX_STAGE = intervals.length

function validReviewSource(source) {
  return !!source && Number.isFinite(source.time) && source.time >= 0 &&
    Number.isSafeInteger(source.createdAt) && source.createdAt >= 0
}

function bookmarkSource(bookmark) {
  // Older versions could save a numeric string through the upstream API.
  const raw = bookmark?.time
  const time = typeof raw === 'string' && raw.trim() ? Number(raw) : raw
  const source = { time, createdAt: bookmark?.createdAt }
  return validReviewSource(source) ? source : null
}

function bookmarkTitle(value) {
  if (typeof value !== 'string') return ''
  let title = ''
  let count = 0
  for (const point of value) {
    if (count++ === 160) break
    title += /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(point) ? ' ' : point
  }
  return title.trim()
}

function validReview(record) {
  return Number.isInteger(record.stage) && record.stage >= 0 && record.stage <= MAX_STAGE &&
    !!timeZoneFormatter(record.timeZone) && Number.isFinite(dateNumber(record.nextReviewDate))
}

function reviewToday(timeZone, now) {
  const formatter = timeZoneFormatter(timeZone)
  return formatter ? localDateNumber(formatter, now) : NaN
}

function newReview(timeZone, now) {
  const today = reviewToday(timeZone, now)
  return Number.isFinite(today) ? { stage: 0, timeZone, nextReviewDate: calendarDate(today) } : null
}

function reviewStatus(record, now) {
  const today = reviewToday(record.timeZone, now)
  return { ...record, isDue: dateNumber(record.nextReviewDate) <= today }
}

function advanceReview(record, action, now) {
  const today = reviewToday(record.timeZone, now)
  if (dateNumber(record.nextReviewDate) > today) return null
  if (action === 'relisten') return { ...record, nextReviewDate: calendarDate(today) }
  if (action !== 'mastered') return null
  const after = today + intervals[Math.min(record.stage, MAX_STAGE - 1)] * DAY_MS
  const nextReviewDate = calendarDate(after)
  if (!Number.isFinite(dateNumber(nextReviewDate))) return null
  return { ...record, stage: Math.min(record.stage + 1, MAX_STAGE), nextReviewDate }
}

module.exports = { validReviewSource, bookmarkSource, bookmarkTitle, validReview, newReview, reviewStatus, advanceReview }
