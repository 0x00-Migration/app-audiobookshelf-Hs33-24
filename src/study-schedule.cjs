const DAY_MS = 86400000
const MINUTE_MS = 60000
const MAX_DAYS = 366
const DATE = /^\d{4}-\d{2}-\d{2}$/
const IANA = /^[a-z][a-z0-9_+.-]*(?:\/[a-z0-9_+.-]+)*$/i
const INPUT_FIELDS = ['startDate', 'endDate', 'minutesPerDay', 'timeZone']
const RECORD_FIELDS = [...INPUT_FIELDS, 'progressMs', 'durationMs', 'remainingMs', 'shortfallMs', 'days', 'createdAt']

function hasFields(value, fields) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field))
}

function dateNumber(value) {
  if (typeof value !== 'string' || !DATE.test(value) || value.startsWith('0000')) return NaN
  const ms = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : NaN
}

function calendarDate(date) {
  return new Date(date).toISOString().slice(0, 10)
}

function timeZoneFormatter(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length > 100 || !IANA.test(timeZone)) return null
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit'
    })
  } catch {
    return null
  }
}

function validateInput(value) {
  if (!hasFields(value, INPUT_FIELDS)) return null
  const { startDate, endDate, minutesPerDay, timeZone } = value
  if (!Number.isInteger(minutesPerDay) || minutesPerDay < 1 || minutesPerDay > 1440) return null
  const start = dateNumber(startDate)
  const end = dateNumber(endDate)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || (end - start) / DAY_MS >= MAX_DAYS) return null
  const formatter = timeZoneFormatter(timeZone)
  return formatter ? { start, end, formatter } : null
}

function localDateNumber(formatter, now) {
  const parts = Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]))
  return dateNumber([parts.year.padStart(4, '0'), parts.month, parts.day].join('-'))
}

function validMillisecond(value) {
  return Number.isSafeInteger(value) && value >= 0
}

// Round to the nearest millisecond once so the planner and its persisted
// representation use identical interval boundaries.
function mediaTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return NaN
  const ms = Math.round(seconds * 1000)
  return validMillisecond(ms) ? ms : NaN
}

function* remainingSections(chapters, position, duration) {
  const ordered = Array.isArray(chapters) ? chapters
    .map((chapter) => ({ start: mediaTime(chapter?.start), end: mediaTime(chapter?.end) }))
    .filter(({ start, end }) => start < duration && end > position && end > start)
    .sort((a, b) => a.start - b.start || a.end - b.end) : []
  let cursor = position
  for (const { start, end } of ordered) {
    if (end <= cursor) continue
    if (start > cursor) yield { end: start, chapter: false }
    cursor = Math.min(end, duration)
    yield { end: cursor, chapter: true }
    if (cursor === duration) return
  }
  if (cursor < duration) yield { end: duration, chapter: false }
}

function planSchedule(input, { chapters, duration, progress }, now = Date.now()) {
  const config = validateInput(input)
  if (!config || config.start < localDateNumber(config.formatter, now)) return { error: 'INVALID_INPUT' }
  const durationMs = mediaTime(duration)
  if (!validMillisecond(durationMs) || durationMs === 0) return { error: 'POSITION_UNAVAILABLE' }
  const saved = mediaTime(progress?.currentTime)
  const progressMs = progress?.isFinished ? durationMs : Math.min(Number.isFinite(saved) ? saved : 0, durationMs)
  const days = []
  const budget = input.minutesPerDay * MINUTE_MS
  let date = config.start
  let cursor = progressMs

  for (const section of remainingSections(chapters, progressMs, durationMs)) {
    const keepTogether = section.chapter && section.end - cursor <= budget
    while (cursor < section.end && date <= config.end) {
      const dateString = calendarDate(date)
      const last = days.at(-1)
      const day = last?.date === dateString ? last : null
      const capacity = budget - (day ? day.endMs - day.startMs : 0)
      const length = section.end - cursor
      if (keepTogether && length > capacity) {
        date += DAY_MS
        continue
      }
      const endMs = cursor + Math.min(capacity, length)
      if (endMs > cursor) {
        if (day) day.endMs = endMs
        else days.push({ date: dateString, startMs: cursor, endMs })
        cursor = endMs
      }
      if (cursor < section.end || capacity === length) date += DAY_MS
    }
    if (date > config.end) break
  }

  return { schedule: { ...input, progressMs, durationMs, remainingMs: durationMs - progressMs, shortfallMs: durationMs - cursor, days, createdAt: now } }
}

// A paired restore can read schedules belonging to deleted users or books.
// It still rejects malformed or oversized rows before publishing the pair.
function validSchedule(value) {
  if (!hasFields(value, RECORD_FIELDS)) return false
  const { startDate, endDate, minutesPerDay, progressMs, durationMs, remainingMs, shortfallMs, days, createdAt } = value
  if (!validateInput({ startDate, endDate, minutesPerDay, timeZone: value.timeZone }) ||
      ![progressMs, durationMs, remainingMs, shortfallMs, createdAt].every(validMillisecond) ||
      durationMs === 0 || progressMs > durationMs || durationMs - progressMs !== remainingMs ||
      remainingMs < shortfallMs || !Array.isArray(days) || days.length > MAX_DAYS) return false
  let previousDate = ''
  let cursor = progressMs
  for (const day of days) {
    if (!hasFields(day, ['date', 'startMs', 'endMs']) || !Number.isFinite(dateNumber(day.date)) ||
        day.date < startDate || day.date > endDate || day.date <= previousDate || day.startMs !== cursor ||
        !validMillisecond(day.endMs) || day.endMs > durationMs || day.endMs <= cursor ||
        day.endMs - cursor > minutesPerDay * MINUTE_MS) return false
    previousDate = day.date
    cursor = day.endMs
  }
  return durationMs - cursor === shortfallMs
}

module.exports = { planSchedule, validSchedule, DAY_MS, calendarDate, dateNumber, localDateNumber, timeZoneFormatter }
