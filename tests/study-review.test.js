import { expect, test } from 'bun:test'
import review from '../src/study-review.cjs'

const { advanceReview, newReview, reviewStatus, validReview, bookmarkSource, bookmarkTitle } = review

test('bookmark review uses the saved IANA calendar across midnight, spring DST and leap day', () => {
  const moment = Date.parse('2028-02-29T01:00:00Z')
  const east = newReview('Asia/Shanghai', moment)
  const west = newReview('America/Los_Angeles', moment)
  expect(east.nextReviewDate).toBe('2028-02-29')
  expect(west.nextReviewDate).toBe('2028-02-28')
  expect(advanceReview(west, 'mastered', moment).nextReviewDate).toBe('2028-02-29')

  const spring = Date.parse('2027-03-14T04:30:00Z')
  const entry = newReview('America/New_York', spring)
  const tomorrow = advanceReview(entry, 'mastered', spring)
  expect(entry.nextReviewDate).toBe('2027-03-13')
  expect(tomorrow.nextReviewDate).toBe('2027-03-14')
  expect(reviewStatus(tomorrow, Date.parse('2027-03-14T04:45:00Z')).isDue).toBe(false)
  expect(reviewStatus(tomorrow, Date.parse('2027-03-14T05:15:00Z')).isDue).toBe(true)
  for (const timeZone of ['+08:00', 'Bogus/Place', '', null]) expect(newReview(timeZone, moment)).toBeNull()
  expect(validReview({ ...east, nextReviewDate: '2027-02-29' })).toBe(false)
})

test('relisten stays due without losing progress and mastered grows by 1, 3, 7, then 7 calendar days', () => {
  const base = Date.UTC(2027, 11, 29)
  let record = newReview('UTC', base)
  expect(reviewStatus(record,base).isDue).toBe(true)
  expect(advanceReview(record, 'relisten', base)).toEqual(record)
  for (const [today, next, stage] of [
    ['2027-12-29','2027-12-30',1],
    ['2027-12-30','2028-01-02',2],
    ['2028-01-02','2028-01-09',3],
    ['2028-01-09','2028-01-16',3]
  ]) {
    const instant = Date.parse(today + 'T12:00:00Z')
    expect(advanceReview(record, 'relisten', instant)).toEqual({ ...record, nextReviewDate:today })
    record = advanceReview(record, 'mastered', instant)
    expect(record).toEqual({ stage, timeZone:'UTC', nextReviewDate:next })
    expect(advanceReview(record, 'mastered', instant)).toBeNull()
    expect(advanceReview(record, 'relisten', instant)).toBeNull()
  }
})

test('canonicalizes legacy numeric bookmarks without rounding and bounds title by Unicode code points', () => {
  const createdAt = 1796428800010
  expect(bookmarkSource({ time:'17.123456789', createdAt })).toEqual({ time:17.123456789, createdAt })
  for (const time of [null,'',' ',Infinity,-1,'invalid']) expect(bookmarkSource({ time, createdAt })).toBeNull()
  expect(bookmarkSource({ time:0, createdAt:'2029-04-30' })).toBeNull()
  expect(bookmarkTitle('<img onerror=alert(1)>')).toBe('<img onerror=alert(1)>')
  expect(bookmarkTitle('a\u0000b\udfff')).toBe('a b')
  expect(bookmarkTitle('好'+ '😀'.repeat(170))).toBe('好'+ '😀'.repeat(159))
})
