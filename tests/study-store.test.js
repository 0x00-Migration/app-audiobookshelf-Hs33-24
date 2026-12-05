import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import store from '../src/study-store.cjs'
import platform from '../src/study-platform.cjs'
import planner from '../src/study-schedule.cjs'

const generation = '0123456789abcdef0123456789abcdef'
const scope = { userId: randomUUID(), userCreatedAt: 1, itemId: randomUUID(), itemCreatedAt: 2 }

function withMemory(fn) {
  const db = new Database(':memory:')
  try {
    store.initializeStudySchema(db, generation)
    fn(db)
  } finally { db.close() }
}

test('private study schema validates its generation and accepts a historic orphan independent of the live library', () => {
  withMemory((db) => {
    db.run('INSERT INTO study_cards VALUES (?,?,?,?,?,?,?,?,?)', randomUUID(), 'past-user', 1, 'deleted-item', 2, 18.25, 'Q', 'A', 3)
    expect(store.inspectStudyDatabase(db, { expectedGeneration: generation, checkRows: true })).toEqual({ generation, version: 1 })
    expect(() => store.inspectStudyDatabase(db, { expectedGeneration: '0'.repeat(32) })).toThrow('STUDY_UNAVAILABLE')
  })
})

test('archive schema rejects extra SQLite views and unsupported future versions', () => {
  withMemory((db) => {
    db.exec('CREATE VIEW bad_view AS SELECT answer FROM study_cards')
    expect(() => store.inspectStudyDatabase(db, { checkRows: true })).toThrow(store.InvalidStudyData)
    db.exec('DROP VIEW bad_view; PRAGMA user_version=71;')
    expect(() => store.inspectStudyDatabase(db)).toThrow('STUDY_UNAVAILABLE')
    expect(db.query('PRAGMA user_version').get().user_version).toBe(71)
  })
})

test('archive schema rejects malformed and noncanonical records even if the SQLite table shape is unchanged', () => {
  withMemory((db) => {
    db.run('INSERT INTO study_cards VALUES (?,?,?,?,?,?,?,?,?)', 'x'.repeat(36), scope.userId, 1, scope.itemId, 2, 12, ' Q ', 'A', 3)
    expect(() => store.inspectStudyDatabase(db, { checkRows: true })).toThrow('STUDY_UNAVAILABLE')
  })
})

test('archive validation counts history against the per-user book quota', () => {
  withMemory((db) => {
    const statement = db.query('INSERT INTO study_cards VALUES (?,?,?,?,?,?,?,?,?)')
    db.transaction(() => {
      for (let i = 0; i <= 200; i++) statement.run(randomUUID(), scope.userId, 1, scope.itemId, 2, 0, 'Q', 'A', 3)
    }).immediate()
    expect(() => store.inspectStudyDatabase(db, { checkRows: true })).toThrow('STUDY_UNAVAILABLE')
  })
})

// Native fd, flock, xattr and SQLite path checks exercise the Linux backend;
// the portable schema checks above are also part of the normal macOS suite.
describe.if(process.platform === 'linux')('Linux study storage', () => {
  function fixture(fn) {
    const parent = mkdtempSync('/tmp/abs-study-store-')
    const app = join(parent, 'audiobookshelf')
    mkdirSync(app, { mode: 0o700 })
    const config = join(app, 'config')
    mkdirSync(config, { mode: 0o700 })
    mkdirSync(join(app, 'backups'), { mode: 0o700 })
    const main = join(config, 'absdatabase.sqlite')
    const dbPath = join(config, 'study.sqlite')
    closeSync(openSync(main, 'wx', 0o600))
    const mainDb = new Database(main)
    mainDb.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY)')
    mainDb.close()
    const handle = platform.openDataRoot(app)
    const db = store.openStudyStore(handle)
    try {
      expect(handle.rootDir.assertCurrent().ino).toBe(statSync(app, { bigint: true }).ino)
      fn({ parent, app, config, main, dbPath, handle, db })
    } finally {
      db.close()
      handle.close()
      rmSync(parent, { recursive: true, force: true })
    }
  }

  test('creates the first valid pair, keeps answers out of lists, and binds cards to both identity epochs across reopen', () => {
    fixture(({ db, main, dbPath, config, app }) => {
      expect(db.list(scope)).toEqual({ cards: [], nextCursor: null })
      expect(platform.readGeneration(main)).toBeNull()
      expect(existsSync(dbPath)).toBe(false)
      expect(() => db.create(scope, { question: 'x'.repeat(501), answer: 'ok', position: 1 })).toThrow('INVALID_PARAMETERS')
      expect(platform.readGeneration(main)).toBeNull()
      expect(() => db.create(scope, { question: 'go\ud800', answer: 'ok', position: 1 })).toThrow('INVALID_PARAMETERS')
      const value = db.create(scope, { question: ' 问？ ', answer: ' answer ', position: 6.75 })
      expect(db.list(scope).cards).toEqual([{ id: value.id, question: '问？', position: 6.75, createdAt: value.createdAt }])
      expect(db.find(scope, value.id).answer).toBe('answer')
      expect(db.find({ ...scope, userId: randomUUID() }, value.id)).toBeNull()
      expect(db.find({ ...scope, userCreatedAt: 100 }, value.id)).toBeNull()
      expect(db.find({ ...scope, itemCreatedAt: 100 }, value.id)).toBeNull()
      expect(store.checkStudyDatabase(dbPath, { expectedGeneration: platform.readGeneration(main) }).version).toBe(1)
      expect(statSync(dbPath).mode & 0o777).toBe(0o600)
      expect(existsSync(join(config, '.study-init'))).toBe(false)
      db.close()
      const again = platform.openDataRoot(app)
      const restarted = store.openStudyStore(again)
      try { expect(restarted.find(scope, value.id)).toEqual(value) } finally { restarted.close(); again.close() }
    })
  })

  test('migrates a populated v1 card store only on first schedule write and atomically replaces the scoped plan', () => {
    fixture(({ db, main, dbPath, app }) => {
      const card = db.create(scope, { question: 'Existing v1 question', answer: 'Existing v1 answer', position: 10 })
      const version = () => store.checkStudyDatabase(dbPath, { expectedGeneration: platform.readGeneration(main) }).version
      expect(version()).toBe(1)
      expect(db.getSchedule(scope)).toBeNull()
      expect(version()).toBe(1)
      const input = { startDate: '2028-02-28', endDate: '2028-03-01', minutesPerDay: 1, timeZone: 'UTC' }
      const now = Date.UTC(2028, 1, 28)
      const { schedule } = planner.planSchedule(input, { duration: 155, progress: { currentTime: 10 } }, now)
      expect(db.replaceSchedule(scope, schedule)).toEqual(schedule)
      expect(version()).toBe(2)
      expect(db.find(scope, card.id)).toEqual(card)
      const replacement = planner.planSchedule(input, { duration: 155, progress: { currentTime: 50 } }, now + 1000).schedule
      expect(db.replaceSchedule(scope, replacement)).toEqual(replacement)
      expect(() => db.replaceSchedule(scope, { ...replacement, shortfallMs: -1 })).toThrow('INVALID_PARAMETERS')
      expect(db.getSchedule(scope)).toEqual(replacement)
      expect(db.getSchedule({ ...scope, userId: randomUUID() })).toBeNull()
      expect(db.getSchedule({ ...scope, itemCreatedAt: 10 })).toBeNull()
      db.close()

      const again = platform.openDataRoot(app)
      const reopened = store.openStudyStore(again)
      try {
        expect(reopened.getSchedule(scope)).toEqual(replacement)
        expect(reopened.find(scope, card.id)).toEqual(card)
      } finally { reopened.close(); again.close() }

      const tampered = new Database(dbPath)
      try { tampered.run('UPDATE study_schedules SET plan=?', '{{') } finally { tampered.close() }
      const brokenHandle = platform.openDataRoot(app)
      const broken = store.openStudyStore(brokenHandle)
      try {
        try {
          broken.getSchedule(scope)
          throw new Error('Expected malformed schedule rejection')
        } catch (error) {
          expect(error).toBeInstanceOf(store.InvalidStudyData)
          expect(error.code).toBe('STUDY_UNAVAILABLE')
        }
        expect(broken.find(scope, card.id)).toEqual(card)
        expect(() => version()).toThrow('STUDY_UNAVAILABLE')
      } finally {
        broken.close()
        brokenHandle.close()
      }
    })
  })

  test('a full real schedule quota permits replacement and rejects a new scope without altering saved plans', () => {
    fixture(({ db, dbPath }) => {
      const input = { startDate: '2028-02-28', endDate: '2028-03-01', minutesPerDay: 1, timeZone: 'UTC' }
      const now = Date.UTC(2028, 1, 28)
      const { schedule } = planner.planSchedule(input, { duration: 155 }, now)
      db.replaceSchedule(scope, schedule)
      const seed = new Database(dbPath)
      try {
        seed.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1999)
          INSERT INTO study_schedules
          SELECT user_id, user_created_at_ms, 'fixture-schedule-' || i, item_created_at_ms, plan
          FROM study_schedules CROSS JOIN n WHERE item_id = ?`, scope.itemId)
        expect(seed.query('SELECT count(*) AS size FROM study_schedules').get().size).toBe(2000)
      } finally { seed.close() }
      const replacement = planner.planSchedule(input, { duration: 155, progress: { currentTime: 50 } }, now).schedule
      expect(db.replaceSchedule(scope, replacement)).toEqual(replacement)
      const newScope = { ...scope, itemId: randomUUID() }
      expect(() => db.replaceSchedule(newScope, schedule)).toThrow('SCHEDULE_LIMIT')
      expect(db.getSchedule(scope)).toEqual(replacement)
      expect(db.getSchedule(newScope)).toBeNull()
      expect(store.checkStudyDatabase(dbPath).version).toBe(2)
    })
  })

  test('upgrades v1 and v2 review stores without altering card or schedule, preserves bookmark identity and rejects duplicate reviews', () => {
    for (const startingVersion of [1, 2]) fixture(({ db, dbPath, app }) => {
      const { newReview } = require('../src/study-review.cjs')
      const card = db.create(scope, { question: 'v1 question', answer: 'answer', position: 13 })
      const now = Date.UTC(2028, 1, 28)
      const { schedule } = planner.planSchedule(
        { startDate: '2028-02-28', endDate: '2028-02-29', minutesPerDay: 1, timeZone: 'UTC' },
        { duration: 80 }, now
      )
      if (startingVersion === 2) db.replaceSchedule(scope, schedule)
      const source = { time:17.123456789, createdAt:now }
      const initial = newReview('UTC', now)
      expect(db.listReviews(scope)).toEqual([])
      expect(db.findReview(scope, source)).toBeNull()
      expect(db.advanceReview(scope, source, 'mastered', now)).toBeNull()
      expect(store.checkStudyDatabase(dbPath).version).toBe(startingVersion)
      expect(db.enqueueReview(scope, source, initial)).toEqual(initial)
      expect(store.checkStudyDatabase(dbPath).version).toBe(3)
      const staged = db.advanceReview(scope, source, 'mastered', now)
      expect(staged).toEqual({ ...initial, stage:1, nextReviewDate:'2028-02-29' })
      expect(db.enqueueReview(scope, source, newReview('Asia/Shanghai', now))).toEqual(staged)
      expect(() => db.advanceReview(scope, source, 'mastered', now)).toThrow('REVIEW_NOT_DUE')
      expect(() => db.advanceReview(scope, source, 'relisten', now)).toThrow('REVIEW_NOT_DUE')
      expect(db.findReview({ ...scope, userCreatedAt: scope.userCreatedAt + 1 }, source)).toBeNull()
      expect(db.findReview({ ...scope, itemCreatedAt: scope.itemCreatedAt + 1 }, source)).toBeNull()
      expect(db.findReview(scope, { ...source, time:17.12345679 })).toBeNull()
      expect(db.findReview(scope, { ...source, createdAt: now + 1 })).toBeNull()
      expect(db.enqueueReview(scope, { ...source, createdAt: now + 1 }, initial)).toEqual(initial)
      expect(db.listReviews(scope)).toHaveLength(2)
      expect(db.find(scope, card.id)).toEqual(card)
      expect(db.getSchedule(scope)).toEqual(startingVersion === 2 ? schedule : null)
      db.replaceSchedule(scope, schedule)
      expect(store.checkStudyDatabase(dbPath).version).toBe(3)
      expect(db.findReview(scope, source)).toEqual(staged)
      db.close()

      const next = platform.openDataRoot(app)
      const reopened = store.openStudyStore(next)
      try {
        expect(reopened.findReview(scope, source)).toEqual(staged)
        expect(reopened.getSchedule(scope)).toEqual(schedule)
      } finally {
        reopened.close()
        next.close()
      }
    })
  })

  test('real review item quota retains history and permits duplicate enrollment', () => {
    fixture(({ db, dbPath }) => {
      const { newReview } = require('../src/study-review.cjs')
      const now = Date.UTC(2028, 1, 28)
      const source = { time:17.25, createdAt:now }
      const initial = newReview('UTC', now)
      db.enqueueReview(scope, source, initial)
      const seed = new Database(dbPath)
      try {
        seed.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<199)
          INSERT INTO study_reviews SELECT user_id,user_created_at_ms,item_id,item_created_at_ms,
            bookmark_time,bookmark_created_at_ms+i,time_zone,stage,next_review_date FROM study_reviews CROSS JOIN n`)
        expect(seed.query('SELECT count(*) AS size FROM study_reviews').get().size).toBe(200)
      } finally { seed.close() }
      expect(db.enqueueReview(scope, source, newReview('Asia/Shanghai', now))).toEqual(initial)
      expect(() => db.enqueueReview(scope, { ...source, time:50 }, initial)).toThrow('REVIEW_LIMIT')
      expect(db.listReviews(scope)).toHaveLength(200)
      expect(store.checkStudyDatabase(dbPath).version).toBe(3)
    })
  })

  test('uses stable bounded cursor and refuses invalid request scopes', () => {
    fixture(({ db }) => {
      const list = [1, 2, 3].map((n) => db.create(scope, { question: String(n), answer: 'A', position: n }).id).sort()
      const page1 = db.list(scope, 2)
      const page2 = db.list(scope, 2, page1.nextCursor)
      expect(page1.cards.map((c) => c.id)).toEqual(list.slice(0, 2))
      expect(page2.cards.map((c) => c.id)).toEqual(list.slice(2))
      expect(page2.nextCursor).toBeNull()
      expect(() => db.list(scope, 0)).toThrow('INVALID_PARAMETERS')
      expect(() => db.list(scope, 51)).toThrow('INVALID_PARAMETERS')
      expect(() => db.list(scope, 2, '../bad')).toThrow('INVALID_PARAMETERS')
      expect(() => db.find({ ...scope, userCreatedAt: Infinity }, list[0])).toThrow('INVALID_PARAMETERS')
    })
  })

  test('keeps known files intact on orphan marker, unmarked study file, and produced initialization residues', () => {
    fixture(({ db, main, dbPath }) => {
      platform.bindGeneration(main, generation)
      expect(() => db.list(scope)).toThrow('STUDY_UNAVAILABLE')
      expect(() => db.create(scope, { question: 'Q', answer: 'A', position: 1 })).toThrow('STUDY_UNAVAILABLE')
      expect(existsSync(dbPath)).toBe(false)
      expect(platform.readGeneration(main)).toBe(generation)
    })
    fixture(({ db, main, dbPath }) => {
      writeFileSync(dbPath, 'evidence', { mode: 0o600 })
      expect(() => db.list(scope)).toThrow('STUDY_UNAVAILABLE')
      expect(platform.readGeneration(main)).toBeNull()
      expect(readFileSync(dbPath, 'utf8')).toBe('evidence')
    })
    for (const name of ['.study-init', 'study.sqlite-wal', 'study.sqlite-shm', 'study.sqlite-journal']) {
      fixture(({ db, main, dbPath, config }) => {
        if (name === '.study-init') mkdirSync(join(config, name), { mode: 0o700 })
        else writeFileSync(join(config, name), 'evidence', { mode: 0o600 })
        expect(() => db.create(scope, { question: 'Q', answer: 'A', position: 1 })).toThrow('STUDY_UNAVAILABLE')
        expect(platform.readGeneration(main)).toBeNull()
        expect(existsSync(dbPath)).toBe(false)
        expect(existsSync(join(config, name))).toBe(true)
      })
    }
  })

  test('live store fails closed after filesystem replacement clears its paired main identity', () => {
    fixture(({ db, main, config }) => {
      const value = db.create(scope, { question: 'Q', answer: 'A', position: 1 })
      renameSync(main, join(config, 'old.sqlite'))
      closeSync(openSync(main, 'wx', 0o600))
      expect(() => db.find(scope, value.id)).toThrow('STUDY_UNAVAILABLE')
      expect(platform.readGeneration(main)).toBeNull()
    })
  })

  test('locks conflict, hard links are rejected, and no-replace leaves existing data intact', () => {
    fixture(({ parent, handle, config }) => {
      const shared = platform.acquireLock(handle)
      expect(() => platform.acquireLock(handle, true)).toThrow('STUDY_BUSY')
      shared.close()
      const exclusive = platform.acquireLock(handle, true)
      expect(() => platform.acquireLock(handle)).toThrow('STUDY_BUSY')
      exclusive.close()
      linkSync(join(config, '.study-maintenance.lock'), join(config, 'unsafe-lock-copy'))
      expect(() => platform.acquireLock(handle)).toThrow('STUDY_UNAVAILABLE')
      const from = join(parent, 'new-pair'), to = join(parent, 'reserved-pair')
      writeFileSync(from, 'old', { mode: 0o600 })
      mkdirSync(to, { mode: 0o700 })
      expect(() => platform.publishNoReplace(from, to)).toThrow('STUDY_UNAVAILABLE')
      expect(statSync(to).isDirectory()).toBe(true)
      expect(readFileSync(from, 'utf8')).toBe('old')
      platform.publishNoReplace(from, join(parent, 'published-pair'))
      expect(readFileSync(join(parent, 'published-pair'), 'utf8')).toBe('old')
    })
  })

  test('rejects symbolic parents during root and file walks', () => {
    fixture(({ parent, app }) => {
      const alias = join(parent, 'alias')
      symlinkSync(app, alias)
      expect(() => platform.openDataRoot(alias)).toThrow('STUDY_UNAVAILABLE')
      expect(() => platform.readGeneration(join(alias, 'config', 'absdatabase.sqlite'))).toThrow('STUDY_UNAVAILABLE')
    })
  })

  test('legacy read-only mode bits require a private ancestor and do not permit unrelated publish paths', () => {
    fixture(({ parent, app, config, handle }) => {
      chmodSync(config, 0o755)
      const reopened = platform.openDataRoot(app)
      try { reopened.assertCurrent() } finally { reopened.close() }
      chmodSync(config, 0o775)
      expect(() => platform.openDataRoot(app)).toThrow('STUDY_UNAVAILABLE')
      chmodSync(config, 0o700)
      handle.assertCurrent()
      const apps = join(parent, 'apps')
      mkdirSync(apps, { mode: 0o755 })
      const staging = join(apps, '.study-staging-ABC123')
      mkdirSync(staging, { mode: 0o700 })
      expect(() => platform.publishNoReplace(staging, join(apps, 'other'))).toThrow('STUDY_UNAVAILABLE')
      const target = join(apps, '.study-restore-lab')
      platform.publishNoReplace(staging, target)
      expect(statSync(target).isDirectory()).toBe(true)
    })
  })
})
