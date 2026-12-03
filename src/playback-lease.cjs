'use strict'

const { performance } = require('node:perf_hooks')

const leaseMs = 90_000

class PlaybackLease {
  constructor(onExpire, clock = performance) {
    this.onExpire = onExpire
    this.clock = clock
    this.responses = new Set()
    this.renew()
  }

  get active() {
    return !this.revoked && this.clock.now() < this.deadline
  }

  renew() {
    if (this.revoked) return
    clearTimeout(this.timeout)
    this.deadline = this.clock.now() + leaseMs
    this.scheduleExpiry()
  }

  scheduleExpiry() {
    this.timeout = setTimeout(() => {
      if (this.active) return this.scheduleExpiry()
      this.revoke()
      this.onExpire()
    }, Math.max(1, Math.ceil(this.deadline - this.clock.now())))
    this.timeout.unref()
  }

  track(response) {
    if (!this.active) return false
    this.responses.add(response)
    response.once('close', () => this.responses.delete(response))
    return true
  }

  revoke() {
    this.revoked = true
    clearTimeout(this.timeout)
    for (const response of this.responses) response.destroy()
    this.responses.clear()
  }
}

module.exports = PlaybackLease
