import { expect, test } from 'bun:test'
import planner from '../src/study-schedule.cjs'

const { planSchedule, validSchedule } = planner
const now = Date.parse('2026-12-04T23:30:00Z')
const input = { startDate: '2026-12-05', endDate: '2026-12-08', minutesPerDay: 1, timeZone: 'Asia/Shanghai' }
const day = (date, start, end) => ({ date, startMs: start * 1000, endMs: end * 1000 })

test('starts at the saved playback position, defers a whole chapter, and divides the over-budget chapter', () => {
  const media = {
    duration: 220,
    progress: { currentTime: 10 },
    chapters: [{ start: 0, end: 50 }, { start: 50, end: 100 }, { start: 100, end: 220 }]
  }
  const { schedule } = planSchedule(input, media, now)
  expect(schedule.days).toEqual([
    day('2026-12-05', 10, 50),
    day('2026-12-06', 50, 110),
    day('2026-12-07', 110, 170),
    day('2026-12-08', 170, 220)
  ])
  expect(schedule.remainingMs).toBe(210000)
  expect(schedule.shortfallMs).toBe(0)
  expect(validSchedule(schedule)).toBe(true)
})

test('includes the deadline, divides unchaptered audio, and reports the exact unscheduled amount', () => {
  const { schedule } = planSchedule({ ...input, endDate: '2026-12-06' }, { duration: 150.3759, progress: { currentTime: 6.1271 } }, now)
  expect(schedule.days).toEqual([day('2026-12-05', 6.127, 66.127), day('2026-12-06', 66.127, 126.127)])
  expect(schedule.shortfallMs).toBe(24249)
  expect(validSchedule(schedule)).toBe(true)
})

test('counts gaps without inventing chapter breaks and handles malformed chapter records', () => {
  const { schedule } = planSchedule(input, { duration: 106, chapters: [
    null, { start: 70, end: 85 }, { start: 30, end: 40 }, { start: 15, end: 40 },
    { start: 100, end: 105 }, { start: 12, end: 0 }
  ] }, now)
  expect(schedule.days).toEqual([day('2026-12-05', 0, 60), day('2026-12-06', 60, 106)])
})

test('finished books produce a real empty schedule and inaccessible media produces an error', () => {
  const { schedule } = planSchedule(input, { duration: 46, progress: { currentTime: 43, isFinished: true } }, now)
  expect(schedule).toMatchObject({ remainingMs: 0, shortfallMs: 0, progressMs: 46000, days: [] })
  expect(validSchedule(schedule)).toBe(true)
  expect(planSchedule(input, { duration: 0 }, now)).toEqual({ error: 'POSITION_UNAVAILABLE' })
})

test('checks IANA timezone, real Gregorian dates, local today, and the 366-day and budget limits', () => {
  const media = { duration: 76 }
  const invalid = { error: 'INVALID_INPUT' }
  for (const changes of [
    { timeZone: '+08:00' }, { timeZone: 'Bad/Timezone' },
    { startDate: '2026-12-04' }, { startDate: '2026-02-29' }, { endDate: '2026-12-32' },
    { endDate: '2026-12-04' }, { endDate: '2027-12-06' }, { minutesPerDay: 0 }, { minutesPerDay: 1441 },
    { minutesPerDay: '1' }, { userId: 'extra-input' }
  ]) expect(planSchedule({ ...input, ...changes }, media, now)).toEqual(invalid)
  expect(planSchedule({ ...input, startDate: '2026-12-04', timeZone: 'America/Los_Angeles' }, media, now).schedule).toBeDefined()
  expect(planSchedule({ ...input, endDate: '2027-12-05', minutesPerDay: 1440 }, media, now).schedule).toBeDefined()
  const lap = planSchedule({ ...input, startDate: '2028-02-28', endDate: '2028-03-01' }, { duration: 180 }, Date.UTC(2028, 1, 28))
  expect(lap.schedule.days.map(({ date }) => date)).toEqual(['2028-02-28', '2028-02-29', '2028-03-01'])
  const dst = planSchedule({
    ...input, startDate: '2027-03-13', endDate: '2027-03-15', timeZone: 'America/New_York'
  }, { duration: 180 }, Date.parse('2027-03-14T04:30:00Z'))
  expect(dst.schedule.days.map(({ date }) => date)).toEqual(['2027-03-13', '2027-03-14', '2027-03-15'])
})

test('stored plan validates strict contiguous audio coverage and per-day capacity', () => {
  const { schedule } = planSchedule(input, { duration: 120 }, now)
  expect(validSchedule(schedule)).toBe(true)
  expect(validSchedule({ ...schedule, shortfallMs: 1 })).toBe(false)
  expect(validSchedule({ ...schedule, days: [day('2026-12-05', 0, 61), day('2026-12-06', 61, 120)] })).toBe(false)
  expect(validSchedule({ ...schedule, days: [day('2026-12-05', 0, 59), day('2026-12-06', 60, 120)] })).toBe(false)
  expect(validSchedule({ ...schedule, days: [day('2026-12-05', 0, 60), day('2026-12-05', 60, 120)] })).toBe(false)
})
