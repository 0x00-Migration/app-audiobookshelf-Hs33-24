import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
// Use the served module order for the upstream Auth and Database cycle.
require('../.dopame-build/server/server/Server.js')
const Auth = require('../.dopame-build/server/server/Auth.js')
const TokenManager = require('../.dopame-build/server/server/auth/TokenManager.js')
const database = require('../.dopame-build/server/server/Database.js')

const now = new Date('2030-01-01T00:00:00.000Z')

function activeSession() {
  return {
    refreshToken: 'current-fixture',
    lastRefreshToken: 'previous-fixture',
    lastRefreshTokenExpiresAt: new Date(now.getTime() + 60_000),
    expiresAt: new Date(now.getTime() + 120_000)
  }
}

test('the browser follows its authenticated session across credential rotation', () => {
  const manager = new TokenManager()
  const session = activeSession()

  expect(manager.shouldKeepBrowserSession(session, session.refreshToken, session.lastRefreshToken, now)).toBe(false)
  expect(manager.shouldKeepBrowserSession(session, session.lastRefreshToken, session.refreshToken, now)).toBe(false)
  expect(manager.shouldKeepBrowserSession(session, session.refreshToken, session.refreshToken, now)).toBe(false)
  expect(manager.shouldKeepBrowserSession(session, session.refreshToken, undefined, now)).toBe(false)
})

test('an unrelated or unresolved browser session keeps its own state', () => {
  const manager = new TokenManager()
  const session = activeSession()

  expect(manager.shouldKeepBrowserSession(session, session.refreshToken, 'other-login-fixture', now)).toBe(true)
  expect(manager.shouldKeepBrowserSession(null, session.refreshToken, 'other-login-fixture', now)).toBe(true)
  expect(manager.shouldKeepBrowserSession(session, 'other-login-fixture', session.refreshToken, now)).toBe(true)

  expect(manager.shouldKeepBrowserSession(session, session.refreshToken, session.lastRefreshToken,
      session.lastRefreshTokenExpiresAt)).toBe(true)
  expect(manager.shouldKeepBrowserSession(session, session.lastRefreshToken, session.refreshToken,
      session.expiresAt)).toBe(true)
})

test('normal browser renewal persists the rotated credential on the original login row', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'abs-browser-session-'))
  const previous = { ConfigPath: global.ConfigPath, MetadataPath: global.MetadataPath, appRoot: global.appRoot }
  const previousSecret = TokenManager.TokenSecret
  global.ConfigPath = join(directory, 'config')
  global.MetadataPath = join(directory, 'metadata')
  global.appRoot = fileURLToPath(new URL('../.dopame-build/server/', import.meta.url))
  mkdirSync(global.ConfigPath)
  mkdirSync(global.MetadataPath)
  try {
    await database.init()
    const manager = new TokenManager()
    TokenManager.TokenSecret = randomBytes(32).toString('hex')
    const user = await database.userModel.create({
      username: 'browser-renewal-fixture',
      type: 'root',
      isActive: true
    })
    const request = { headers: {}, cookies: {}, socket: { remoteAddress: '127.0.0.1' }, get: () => undefined }
    const login = await manager.createTokensAndSession(user, request)
    const sibling = await manager.createTokensAndSession(user, request)
    let browserCookie
    const response = { cookie: (name, value) => {
      if (name === 'refresh_token') browserCookie = value
    } }

    const renewal = await manager.handleRefreshToken(login.refreshToken,
      { ...request, cookies: { refresh_token: login.refreshToken } }, response)

    const row = await database.sessionModel.findByPk(login.session.id)
    const other = await database.sessionModel.findByPk(sibling.session.id)
    expect(Boolean(renewal.accessToken && browserCookie && browserCookie === row.refreshToken)).toBe(true)
    expect(manager.shouldKeepBrowserSession(row, row.refreshToken, row.lastRefreshToken)).toBe(false)
    expect(Boolean(other && other.refreshToken === sibling.refreshToken)).toBe(true)
    expect(TokenManager.validateAccessToken(login.accessToken)?.absLoginSessionId).toBe(row.id)
    const renewalClaims = TokenManager.validateAccessToken(renewal.accessToken)
    const authInfo = await new Promise((resolve, reject) => {
      manager.jwtAuthCheck(renewalClaims, (error, authenticated, info) => {
        if (error) return reject(error)
        if (!authenticated) return reject(new Error('The renewed login could not authenticate'))
        resolve(info)
      }).catch(reject)
    })
    expect(authInfo?.loginSessionId).toBe(row.id)
  } finally {
    try {
      await database.disconnect()
    } finally {
      TokenManager.TokenSecret = previousSecret
      Object.assign(global, previous)
      rmSync(directory, { recursive: true, force: true })
    }
  }
})

async function signOutWithStorageFault({
  failRevocation = false,
  failBrowserStore = false,
  failProviderRedirect = false
} = {}) {
  const auth = Object.create(Auth.prototype)
  let handler
  let revoked = false
  auth.tokenManager = { async revokeLogin() {
    if (failRevocation) throw new Error('local revocation storage failure')
    revoked = true
    return { keepBrowserSession: false }
  } }
  auth.oidcAuthStrategy = { getEndSessionUrl() { throw new Error('local provider redirect failure') } }
  await auth.initAuthRoutes({
    get() {},
    post(path, callback) {
      if (path === '/logout') handler = callback
    }
  })
  const cookies = []
  const removed = []
  const req = {
    headers: {},
    cookies: { auth_method: failProviderRedirect ? 'openid' : 'local', refresh_token: 'synthetic-browser-session' },
    query: {},
    session: {},
    sessionID: 'original-session',
    sessionStore: { destroy(id, callback) {
      removed.push(id)
      callback(failBrowserStore ? new Error('local browser storage failure') : undefined)
    } },
    logout(callback) {
      if (failProviderRedirect) return callback()
      this.sessionID = 'replacement-session'
      callback(new Error('local Passport cleanup failure'))
    }
  }
  const res = {
    status: 200,
    clearCookie(name) { cookies.push(name) },
    send(body) { this.body = body },
    sendStatus(status) { this.status = status }
  }
  await handler(req, res)
  return { status: res.status, body: res.body, revoked, cookies, removed, session: req.session }
}

test('a failed revocation retains the browser session and its retry cookies', async () => {
  const result = await signOutWithStorageFault({ failRevocation: true })
  expect(result.status).toBe(500)
  expect(result.revoked).toBe(false)
  expect(result.cookies).toEqual([])
  expect(result.removed).toEqual([])
})

test('a committed revocation clears browser cookies and reports any remaining cleanup failure', async () => {
  for (const failBrowserStore of [false, true]) {
    const result = await signOutWithStorageFault({ failBrowserStore })
    expect(result.status).toBe(200)
    expect(result.revoked).toBe(true)
    expect(result.removed).toEqual(['original-session'])
    expect(result.session).toBeUndefined()
    expect(result.cookies).toEqual(['connect.sid', 'refresh_token', 'auth_method'])
    expect(result.body).toEqual(failBrowserStore
      ? { redirect_url: null, browser_cleanup_incomplete: true }
      : { redirect_url: null })
  }
})

test('an unavailable provider redirect leaves local revocation successful and clears OIDC cookies', async () => {
  const result = await signOutWithStorageFault({ failProviderRedirect: true })
  expect(result.revoked).toBe(true)
  expect(result.status).toBe(200)
  expect(result.cookies).toEqual(['refresh_token', 'auth_method', 'openid_id_token'])
  expect(result.body).toEqual({ redirect_url: null, browser_cleanup_incomplete: true })
})
