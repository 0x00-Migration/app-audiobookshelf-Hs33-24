import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const TokenManager = require('../.dopame-build/server/server/auth/TokenManager.js')

function activeSession() {
  const now = Date.now()
  return {
    refreshToken: 'current-fixture',
    lastRefreshToken: 'previous-fixture',
    lastRefreshTokenExpiresAt: new Date(now + 60_000),
    expiresAt: new Date(now + 120_000)
  }
}

test('the browser follows its authenticated session across credential rotation', () => {
  const manager = new TokenManager()
  const session = activeSession()

  expect(manager.shouldKeepBrowserSession(session, session.refreshToken, session.lastRefreshToken)).toBe(false)
  expect(manager.shouldKeepBrowserSession(session, session.lastRefreshToken, session.refreshToken)).toBe(false)
  expect(manager.shouldKeepBrowserSession(session, session.refreshToken, session.refreshToken)).toBe(false)
})

test('an unrelated or unresolved browser session keeps its own state', () => {
  const manager = new TokenManager()
  const session = activeSession()

  expect(manager.shouldKeepBrowserSession(session, session.refreshToken, 'other-login-fixture')).toBe(true)
  expect(manager.shouldKeepBrowserSession(null, session.refreshToken, 'other-login-fixture')).toBe(true)

  session.lastRefreshTokenExpiresAt = new Date(0)
  expect(manager.shouldKeepBrowserSession(session, session.refreshToken, session.lastRefreshToken)).toBe(true)
})
