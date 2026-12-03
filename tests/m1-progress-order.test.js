import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QueryTypes, Sequelize } from 'sequelize'
import driver from '../src/sqlite-compat.cjs'
import order from '../src/progress-order.cjs'

const key = { userId: 'reader', itemId: 'book' }
let temp, db
async function connect() {
  db = new Sequelize({ dialect: 'sqlite', dialectModule: driver, storage: join(temp, 'state.sqlite'), logging: false })
  await order.initializeProgressOrder(db)
  await db.query('CREATE TABLE IF NOT EXISTS sampleProgress (id TEXT PRIMARY KEY, position REAL)')
}
beforeEach(async () => { temp = mkdtempSync(join(tmpdir(), 'abs-progress-order-')); await connect() })
afterEach(async () => { await db.close(); rmSync(temp, { recursive: true, force: true }) })
const open = sessionId => order.withProgressOrder(db, key, { kind: 'open', sessionId })
const put = (transaction, position) => db.query(
  "INSERT INTO sampleProgress VALUES ('book', :position) ON CONFLICT (id) DO UPDATE SET position = excluded.position",
  { transaction, replacements: { position } }
)
const position = async (transaction) => (await db.query(
  "SELECT position FROM sampleProgress WHERE id = 'book'", { transaction, type: QueryTypes.SELECT }
))[0]?.position
const event = (kind, epoch, seq, sessionId = 'session') => ({ kind, epoch, seq, sessionId })
const apply = (input, value) => order.withProgressOrder(db, key, input, tx => put(tx, value))

test('an intentional rewind wins over earlier writes and survives closing SQLite', async () => {
  const { epoch } = await open('session')
  expect((await apply(event('sync', epoch, 1), 60)).applied).toBe(true)
  expect((await apply(event('sync', epoch, 3), 20)).applied).toBe(true)
  expect((await apply(event('sync', epoch, 2), 64)).applied).toBe(false)
  expect((await apply(event('sync', epoch, 3), 80)).reason).toBe('duplicate')
  await db.close()
  await connect()
  expect(await position()).toBe(20)
  expect((await apply(event('sync', epoch, 2), 64)).applied).toBe(false)
})

test('a new session rejects the old close and deletion retains its revision', async () => {
  const old = await open('session')
  const fresh = await open('fresh')
  expect(fresh.epoch).toBeGreaterThan(old.epoch)
  expect((await apply(event('close', old.epoch, 1), 76)).applied).toBe(false)
  await apply(event('sync', fresh.epoch, 1, 'fresh'), 30)
  const deleted = await order.withProgressOrder(db, key, { kind: 'delete', revision: 1 },
    tx => db.query("DELETE FROM sampleProgress WHERE id = 'book'", { transaction: tx }))
  expect(deleted.applied).toBe(true)
  expect(await position()).toBeUndefined()
  expect((await apply({ kind: 'import', revision: 1 }, 20)).applied).toBe(false)
  expect((await apply(event('sync', fresh.epoch, 3, 'fresh'), 72)).applied).toBe(false)
  expect((await apply({ kind: 'import', revision: deleted.revision }, 10)).applied).toBe(true)
})

test('legacy imports cannot overwrite preexisting progress without ordering metadata', async () => {
  await put(undefined, 60)
  const result = await order.withProgressOrder(db, key, { kind: 'import' }, tx => put(tx, 12),
    async tx => await position(tx) !== undefined)
  expect(result.applied).toBe(false)
  expect(await position()).toBe(60)
})

test('a failed progress write rolls back both position and the ordering version', async () => {
  const { epoch } = await open('session')
  await apply(event('sync', epoch, 1), 20)
  await expect(order.withProgressOrder(db, key, event('sync', epoch, 2), async tx => {
    await put(tx, 60)
    throw new Error('test rollback')
  })).rejects.toThrow('test rollback')
  expect(await position()).toBe(20)
  expect((await apply(event('sync', epoch, 2), 30)).applied).toBe(true)
  expect(await position()).toBe(30)
})

test('forced revocation retires only the matching session and preserves the confirmed position', async () => {
  const active = await open('active')
  const keyEvent = { kind: 'revoke', sessionId: 'active', epoch: active.epoch }
  await apply(event('sync', active.epoch, 1, 'active'), 20)
  const revoked = await order.withProgressOrder(db, key, keyEvent)
  expect(revoked.applied).toBe(true)
  expect(revoked.revision).toBe(1)
  expect((await apply(event('sync', active.epoch, 2, 'active'), 60)).applied).toBe(false)
  expect(await position()).toBe(20)
  await open('fresh')
  expect((await order.withProgressOrder(db, key, keyEvent)).applied).toBe(false)
})

test('a revoked lease cannot write inside the progress transaction while durable revocation waits', async () => {
  const active = await open('active')
  await apply(event('sync', active.epoch, 1, 'active'), 20)
  const revoked = await order.withProgressOrder(db, key, event('sync', active.epoch, 2, 'active'),
    async (transaction) => put(transaction, 60), undefined, () => 'expired')
  expect(revoked.reason).toBe('expired')
  expect(revoked.revision).toBe(1)
  expect(await position()).toBe(20)
})

test('a close must use a newer sequence and cannot replay a sync as a successful close', async () => {
  const session = await open('active')
  await apply(event('sync', session.epoch, 1, 'active'), 20)
  const collision = await apply(event('close', session.epoch, 1, 'active'), 60)
  expect(collision.reason).toBe('stale-or-invalid')
  expect(await position()).toBe(20)
  expect((await order.readProgressOrder(db, key)).sessionId).toBe('active')
  expect((await apply(event('close', session.epoch, 2, 'active'), 25)).applied).toBe(true)
  expect(await position()).toBe(25)
  expect((await order.readProgressOrder(db, key)).sessionId).toBeNull()
})
