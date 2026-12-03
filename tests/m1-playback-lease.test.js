import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import PlaybackLease from '../src/playback-lease.cjs'

function response() {
  const stream = new EventEmitter()
  stream.destroyed = false
  stream.destroy = () => {
    stream.destroyed = true
    stream.emit('close')
  }
  return stream
}

test('a live Range response never renews the 90 second lease', () => {
  let uptime = 1_000
  const clock = { now: () => uptime }
  const lease = new PlaybackLease(() => {}, clock)
  const open = response()
  try {
    uptime += 89_000
    expect(lease.track(open)).toBe(true)
    uptime += 2_000
    expect(lease.track(response())).toBe(false)
    expect(lease.active).toBe(false)
  } finally {
    lease.revoke()
  }
  expect(open.destroyed).toBe(true)
})

test('expiry destroys unfinished reads and removes the session', async () => {
  let uptime = 1_000
  let lease
  const expired = new Promise((resolve) => {
    lease = new PlaybackLease(resolve, { now: () => uptime })
  })
  const unfinished = response()
  const finished = response()
  try {
    expect(lease.track(unfinished)).toBe(true)
    expect(lease.track(finished)).toBe(true)
    finished.emit('close')
    uptime += 91_000
    clearTimeout(lease.timeout)
    lease.scheduleExpiry()
    await expired
    expect(unfinished.destroyed).toBe(true)
    expect(finished.destroyed).toBe(false)
    expect(lease.active).toBe(false)
  } finally {
    lease.revoke()
  }
})

test('renewal moves the deadline while revoked sessions stay closed', () => {
  let uptime = 1_000
  const lease = new PlaybackLease(() => {}, { now: () => uptime })
  try {
    uptime += 30_000
    lease.renew()
    uptime += 61_000
    expect(lease.active).toBe(true)
    uptime += 30_000
    expect(lease.active).toBe(false)
    lease.revoke()
    lease.renew()
    expect(lease.track(response())).toBe(false)
  } finally {
    lease.revoke()
  }
})
