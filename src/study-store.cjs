const { Database, constants: sqlite } = require('bun:sqlite')
const { constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, rmdirSync } = require('node:fs')
const { randomBytes, randomUUID } = require('node:crypto')
const { join } = require('node:path')
const {
  StudyError, INIT_LOCK, acquireLock, openCheckedFile, openGenerationFile, openPrivateDirectory,
  publishNoReplace, syncDirectory
} = require('./study-platform.cjs')
const { validSchedule } = require('./study-schedule.cjs')
const { validReviewSource, validReview, advanceReview } = require('./study-review.cjs')

const DATABASE = 'study.sqlite'
const MAIN = 'absdatabase.sqlite'
const STAGING = '.study-init'
const BASE_VERSION = 1
const SCHEDULE_VERSION = 2
const REVIEW_VERSION = 3
const SCHEDULE_BYTES = 65536
const PAGE_SIZE = 4096
const PAGE_LIMIT = 65536
const DB_LIMIT = PAGE_SIZE * PAGE_LIMIT
const PER_ITEM = 200
const PER_USER = 2000
const TOTAL = 10000
const SUFFIXES = ['-wal', '-shm', '-journal']
const ID = /^[A-Za-z0-9_-]{1,128}$/
const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const HEX = /^[0-9a-f]{32}$/

const meta = `CREATE TABLE study_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  generation BLOB NOT NULL CHECK(length(generation) = 16),
  paired_at_ms INTEGER NOT NULL CHECK(paired_at_ms BETWEEN 0 AND 9007199254740991)
) STRICT`
const cards = `CREATE TABLE study_cards (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id) = 36),
  user_id TEXT NOT NULL CHECK(length(user_id) BETWEEN 1 AND 128),
  user_created_at_ms INTEGER NOT NULL CHECK(user_created_at_ms BETWEEN 0 AND 9007199254740991),
  item_id TEXT NOT NULL CHECK(length(item_id) BETWEEN 1 AND 128),
  item_created_at_ms INTEGER NOT NULL CHECK(item_created_at_ms BETWEEN 0 AND 9007199254740991),
  position REAL NOT NULL CHECK(position >= 0 AND position <= 1.7976931348623157e308),
  question TEXT NOT NULL CHECK(length(question) BETWEEN 1 AND 500 AND length(CAST(question AS BLOB)) <= 2000 AND instr(question,char(0)) = 0),
  answer TEXT NOT NULL CHECK(length(answer) BETWEEN 1 AND 2000 AND length(CAST(answer AS BLOB)) <= 8000 AND instr(answer,char(0)) = 0),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms BETWEEN 0 AND 9007199254740991)
) WITHOUT ROWID, STRICT`
const index = 'CREATE INDEX study_cards_scope ON study_cards (user_id, user_created_at_ms, item_id, item_created_at_ms, id)'
const SCHEMA_ENTRIES = [
  ['study_cards', 'table', 'study_cards', cards],
  ['study_cards_scope', 'index', 'study_cards', index],
  ['study_meta', 'table', 'study_meta', meta]
]

const schedule = `CREATE TABLE study_schedules (
  user_id TEXT NOT NULL CHECK(length(user_id) BETWEEN 1 AND 128),
  user_created_at_ms INTEGER NOT NULL CHECK(user_created_at_ms BETWEEN 0 AND 9007199254740991),
  item_id TEXT NOT NULL CHECK(length(item_id) BETWEEN 1 AND 128),
  item_created_at_ms INTEGER NOT NULL CHECK(item_created_at_ms BETWEEN 0 AND 9007199254740991),
  plan TEXT NOT NULL CHECK(length(CAST(plan AS BLOB)) BETWEEN 2 AND ${SCHEDULE_BYTES} AND instr(plan,char(0)) = 0),
  PRIMARY KEY (user_id, user_created_at_ms, item_id, item_created_at_ms)
) WITHOUT ROWID, STRICT`
const SCHEDULE_ENTRIES = [...SCHEMA_ENTRIES, ['study_schedules', 'table', 'study_schedules', schedule]]

const reviews = `CREATE TABLE study_reviews (
  user_id TEXT NOT NULL CHECK(length(user_id) BETWEEN 1 AND 128),
  user_created_at_ms INTEGER NOT NULL CHECK(user_created_at_ms BETWEEN 0 AND 9007199254740991),
  item_id TEXT NOT NULL CHECK(length(item_id) BETWEEN 1 AND 128),
  item_created_at_ms INTEGER NOT NULL CHECK(item_created_at_ms BETWEEN 0 AND 9007199254740991),
  bookmark_time REAL NOT NULL CHECK(bookmark_time BETWEEN 0 AND 1.7976931348623157e308),
  bookmark_created_at_ms INTEGER NOT NULL CHECK(bookmark_created_at_ms BETWEEN 0 AND 9007199254740991),
  time_zone TEXT NOT NULL CHECK(length(CAST(time_zone AS BLOB)) BETWEEN 1 AND 100 AND instr(time_zone,char(0)) = 0),
  stage INTEGER NOT NULL CHECK(stage BETWEEN 0 AND 3),
  next_review_date TEXT NOT NULL CHECK(length(next_review_date) = 10 AND instr(next_review_date,char(0)) = 0),
  PRIMARY KEY (user_id, user_created_at_ms, item_id, item_created_at_ms, bookmark_time, bookmark_created_at_ms)
) WITHOUT ROWID, STRICT`
const SCHEMAS = {
  [BASE_VERSION]: SCHEMA_ENTRIES,
  [SCHEDULE_VERSION]: SCHEDULE_ENTRIES,
  [REVIEW_VERSION]: [...SCHEMA_ENTRIES, ['study_reviews', 'table', 'study_reviews', reviews], SCHEDULE_ENTRIES.at(-1)]
}


// Keep a bounded public error code for live calls while letting offline
// restore distinguish an invalid payload from filesystem/runtime failures.
class InvalidStudyData extends StudyError {
  constructor() {
    super('STUDY_UNAVAILABLE')
  }
}

function unavailable() {
  return new StudyError('STUDY_UNAVAILABLE')
}

function invalid() {
  return new StudyError('INVALID_PARAMETERS')
}

function wrapStore(work) {
  try {
    return work()
  } catch (error) {
    if (error instanceof StudyError) throw error
    if (/^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(error?.code ?? '')) throw new StudyError('STUDY_BUSY')
    if (/^SQLITE_(?:CORRUPT|NOTADB)(?:_|$)/.test(error?.code ?? '')) throw new InvalidStudyData()
    throw unavailable()
  }
}

function epoch(ms) {
  return Number.isSafeInteger(ms) && ms >= 0
}

function checkScope(scope) {
  if (!scope || typeof scope.userId !== 'string' || !ID.test(scope.userId) ||
      typeof scope.itemId !== 'string' || !ID.test(scope.itemId) ||
      !epoch(scope.userCreatedAt) || !epoch(scope.itemCreatedAt)) throw invalid()
  return [scope.userId, scope.userCreatedAt, scope.itemId, scope.itemCreatedAt]
}

function text(value, maxPoints, maxBytes) {
  if (typeof value !== 'string' || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) throw invalid()
  const trimmed = value.trim()
  if (!trimmed || Buffer.byteLength(trimmed) > maxBytes || Array.from(trimmed).length > maxPoints) throw invalid()
  return trimmed
}

function isPosition(value) {
  return Number.isFinite(value) && value >= 0
}

function passMeta(db, expectedGeneration) {
  const { user_version: version } = db.query('PRAGMA user_version').get()
  const schema = SCHEMAS[version]
  if (!schema ||
      db.query('PRAGMA page_size').get().page_size !== PAGE_SIZE ||
      db.query('PRAGMA page_count').get().page_count > PAGE_LIMIT) throw new InvalidStudyData()

  const rows = db.query('SELECT name,type,tbl_name,sql FROM sqlite_schema ORDER BY name COLLATE BINARY LIMIT 6').all()
  if (rows.length !== schema.length ||
      rows.some((row, n) => [row.name, row.type, row.tbl_name, row.sql].some((value, col) => value !== schema[n][col]))) {
    throw new InvalidStudyData()
  }
  const metadata = db.query('SELECT singleton,generation,paired_at_ms FROM study_meta LIMIT 2').all()
  if (metadata.length !== 1) throw new InvalidStudyData()
  const { singleton, generation, paired_at_ms: pairedAt } = metadata[0]
  if (singleton !== 1 || !(generation instanceof Uint8Array) || generation.byteLength !== 16 || !epoch(pairedAt)) throw new InvalidStudyData()
  const hex = Buffer.from(generation).toString('hex')
  if (expectedGeneration !== undefined && expectedGeneration !== hex) throw new InvalidStudyData()
  return { generation: hex, version }
}

function decodeSchedule(json) {
  if (typeof json !== 'string' || Buffer.byteLength(json) > SCHEDULE_BYTES) throw new InvalidStudyData()
  let value
  try { value = JSON.parse(json) } catch { throw new InvalidStudyData() }
  if (!validSchedule(value)) throw new InvalidStudyData()
  return value
}

function checkScheduleRows(db) {
  const total = db.query('SELECT count(*) AS size FROM study_schedules').get().size
  if (total > TOTAL || db.query('SELECT 1 FROM study_schedules GROUP BY user_id HAVING count(*) > ? LIMIT 1').get(PER_USER) ||
      db.query('SELECT 1 FROM study_schedules WHERE length(CAST(plan AS BLOB)) > ? LIMIT 1').get(SCHEDULE_BYTES)) throw new InvalidStudyData()
  for (const row of db.query('SELECT user_id,user_created_at_ms,item_id,item_created_at_ms,plan FROM study_schedules').iterate()) {
    if (!ID.test(row.user_id) || !ID.test(row.item_id) || !epoch(row.user_created_at_ms) || !epoch(row.item_created_at_ms)) throw new InvalidStudyData()
    decodeSchedule(row.plan)
  }
}

function decodeReview(row) {
  const source = { time: row.bookmark_time, createdAt: row.bookmark_created_at_ms }
  const record = { timeZone: row.time_zone, stage: row.stage, nextReviewDate: row.next_review_date }
  if (!validReviewSource(source) || !validReview(record)) throw new InvalidStudyData()
  return { ...source, ...record }
}

function checkReviewRows(db) {
  if (db.query('SELECT count(*) AS size FROM study_reviews').get().size > TOTAL ||
      db.query('SELECT 1 FROM study_reviews GROUP BY user_id HAVING count(*) > ? LIMIT 1').get(PER_USER) ||
      db.query('SELECT 1 FROM study_reviews GROUP BY user_id,item_id HAVING count(*) > ? LIMIT 1').get(PER_ITEM)) throw new InvalidStudyData()
  for (const row of db.query('SELECT * FROM study_reviews').iterate()) {
    if (!ID.test(row.user_id) || !ID.test(row.item_id) || !epoch(row.user_created_at_ms) || !epoch(row.item_created_at_ms)) throw new InvalidStudyData()
    decodeReview(row)
  }
}

function checkRestoredRows(db, version) {
  const integrity = db.query('PRAGMA integrity_check(1)').get()
  if (integrity?.integrity_check !== 'ok') throw new InvalidStudyData()
  const total = db.query('SELECT count(*) AS size FROM study_cards').get().size
  if (total > TOTAL ||
      db.query('SELECT 1 FROM study_cards GROUP BY user_id HAVING count(*) > ? LIMIT 1').get(PER_USER) ||
      db.query('SELECT 1 FROM study_cards GROUP BY user_id,item_id HAVING count(*) > ? LIMIT 1').get(PER_ITEM) ||
      db.query('SELECT 1 FROM study_cards WHERE length(CAST(question AS BLOB)) > 2000 OR length(CAST(answer AS BLOB)) > 8000 LIMIT 1').get()) {
    throw new InvalidStudyData()
  }
  // Historical users/items may have been deleted. A safe archive preserves
  // those rows; the live scope identities alone decide which cards are visible.
  for (const row of db.query('SELECT id,user_id,user_created_at_ms,item_id,item_created_at_ms,position,question,answer,created_at_ms FROM study_cards').iterate()) {
    try {
      if (!CARD_ID.test(row.id) || !ID.test(row.user_id) || !ID.test(row.item_id) ||
          !epoch(row.user_created_at_ms) || !epoch(row.item_created_at_ms) || !epoch(row.created_at_ms) ||
          !isPosition(row.position) || text(row.question, 500, 2000) !== row.question ||
          text(row.answer, 2000, 8000) !== row.answer) throw new InvalidStudyData()
    } catch { throw new InvalidStudyData() }
  }
  if (version >= SCHEDULE_VERSION) checkScheduleRows(db)
  if (version === REVIEW_VERSION) checkReviewRows(db)
}

function initializeStudySchema(db, generation) {
  if (typeof generation !== 'string' || !HEX.test(generation)) throw invalid()
  db.exec(`PRAGMA page_size=${PAGE_SIZE}; PRAGMA trusted_schema=OFF;`)
  db.transaction(() => {
    db.exec(`${meta};${cards};${index}; PRAGMA user_version=${BASE_VERSION};`)
    db.run('INSERT INTO study_meta VALUES (1,?,?)', Buffer.from(generation, 'hex'), Date.now())
  }).immediate()
}

function inspectStudyDatabase(db, { expectedGeneration, checkRows = false } = {}) {
  return wrapStore(() => {
    const facts = passMeta(db, expectedGeneration)
    if (checkRows) checkRestoredRows(db, facts.version)
    return facts
  })
}

function assertSqliteCurrent(db, file) {
  const status = new Int32Array(2)
  if (db.fileControl(sqlite.SQLITE_FCNTL_HAS_MOVED, status) !== 0 || status[0]) throw unavailable()
  if (Number(file.assertCurrent().size) > DB_LIMIT) throw unavailable()
}

function safeSidecars(file) {
  const owner = file.assertCurrent().uid
  for (const suffix of SUFFIXES) {
    const st = lstatSync(file.anchoredPath + suffix, { bigint: true, throwIfNoEntry: false })
    if (st && (!st.isFile() || st.uid !== owner || st.nlink !== 1n || (Number(st.mode) & 0o7777) !== 0o600 ||
        Number(st.size) > DB_LIMIT)) throw unavailable()
  }
}

function withStudyFile(path, write, work) {
  const file = openCheckedFile(path, { write })
  let db
  try {
    safeSidecars(file)
    const flags = (write ? sqlite.SQLITE_OPEN_READWRITE : sqlite.SQLITE_OPEN_READONLY) | sqlite.SQLITE_OPEN_NOFOLLOW
    // Use the canonical path with SQLite NOFOLLOW, since its unix VFS resolves
    // /proc/self/fd/N as a symbolic link before opening even a safe child.
    db = new Database(file.path, flags)
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=300;')
    if (!write) db.exec('PRAGMA query_only=ON;')
    assertSqliteCurrent(db, file)
    safeSidecars(file)
    return work(db, () => assertSqliteCurrent(db, file))
  } finally {
    db?.close()
    file.close()
  }
}

function checkStudyDatabase(path, { expectedGeneration } = {}) {
  return wrapStore(() => withStudyFile(path, false, (db, current) => {
    const facts = inspectStudyDatabase(db, { expectedGeneration, checkRows: true })
    current()
    return facts
  }))
}

function pairState(handle, mainFile) {
  handle.assertCurrent()
  const gen = mainFile.read()
  const dc = handle.configDir
  const present = Boolean(lstatSync(dc.child(DATABASE), { throwIfNoEntry: false }))
  const staging = Boolean(lstatSync(dc.child(STAGING), { throwIfNoEntry: false }))
  const residual = !present && SUFFIXES.some((suffix) => lstatSync(dc.child(DATABASE + suffix), { throwIfNoEntry: false }))
  if (residual || staging || Boolean(gen) !== present) throw unavailable()
  return gen
}

function createPair(handle, mainFile) {
  const lock = acquireLock(handle, true, INIT_LOCK)
  try {
    const existing = pairState(handle, mainFile)
    if (existing) return
    const stagedDir = join(handle.config, STAGING)
    const staged = join(stagedDir, DATABASE)
    const newGeneration = randomBytes(16).toString('hex')
    mkdirSync(handle.configDir.child(STAGING), { mode: 0o700 })
    // Reserve a fresh regular file at mode 0600, without relying on the caller's umask.
    const dir = openPrivateDirectory(stagedDir)
    try {
      const fd = openSync(dir.child(DATABASE), constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_RDWR, 0o600)
      closeSync(fd)
    } finally { dir.close() }
    withStudyFile(staged, true, (db, current) => {
      initializeStudySchema(db, newGeneration)
      inspectStudyDatabase(db, { expectedGeneration: newGeneration, checkRows: true })
      current()
    })
    const stageFile = openCheckedFile(staged)
    try { fsyncSync(stageFile.fd) } finally { stageFile.close() }
    syncDirectory(stagedDir)
    mainFile.bind(newGeneration)
    publishNoReplace(staged, join(handle.config, DATABASE))
    mainFile.assertCurrent()
    rmdirSync(handle.configDir.child(STAGING))
    syncDirectory(handle.config)
  } finally {
    lock.close()
  }
}

const SCOPE = 'user_id=? AND user_created_at_ms=? AND item_id=? AND item_created_at_ms=?'
const REVIEW_SCOPE = SCOPE + ' AND bookmark_time=? AND bookmark_created_at_ms=?'

function studyReview(db, identity, source) {
  const row = db.query(`SELECT * FROM study_reviews WHERE ${REVIEW_SCOPE}`).get(...identity, source.time, source.createdAt)
  if (!row) return null
  const { timeZone, stage, nextReviewDate } = decodeReview(row)
  return { timeZone, stage, nextReviewDate }
}


function listCards(db, scope, limit, cursor) {
  const query = `SELECT id,question,position,created_at_ms AS createdAt FROM study_cards
    WHERE ${SCOPE} AND id > ? COLLATE BINARY ORDER BY id COLLATE BINARY LIMIT ?`
  const result = db.query(query).all(...scope, cursor ?? '', limit + 1)
  const cards = result.slice(0, limit)
  return { cards, nextCursor: result.length > limit ? cards.at(-1).id : null }
}

function insertCard(db, scope, { question, answer, position }) {
  return db.transaction(() => {
    const sql = 'SELECT count(*) AS size FROM study_cards'
    if (db.query(sql).get().size >= TOTAL ||
        db.query(sql + ' WHERE user_id=?').get(scope[0]).size >= PER_USER ||
        db.query(sql + ' WHERE user_id=? AND item_id=?').get(scope[0], scope[2]).size >= PER_ITEM) {
      throw new StudyError('CARD_LIMIT')
    }
    const card = { id: randomUUID(), question, answer, position, createdAt: Date.now() }
    db.run(`INSERT INTO study_cards (id,user_id,user_created_at_ms,item_id,item_created_at_ms,question,answer,position,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?)`, card.id, ...scope, question, answer, position, card.createdAt)
    return card
  }).immediate()
}

function openStudyStore(handle) {
  let closed = false
  let mainFile
  const mainPath = join(handle.config, MAIN)
  const studyPath = join(handle.config, DATABASE)
  function invoke(write, run) {
    return wrapStore(() => {
      if (closed) throw unavailable()
      // Closing a separate fd to the main database can release this process's
      // POSIX SQLite locks. Keep one checked main fd for the backend lifetime.
      mainFile ??= openGenerationFile(mainPath, { write: true })
      if (write && !pairState(handle, mainFile)) createPair(handle, mainFile)
      const expectedGeneration = pairState(handle, mainFile)
      if (expectedGeneration === null) return run(null)
      return withStudyFile(studyPath, write, (db, current) => {
        const { version } = passMeta(db, expectedGeneration)
        if (write) {
          db.exec(`PRAGMA max_page_count=${PAGE_LIMIT};`)
          if (db.query('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') throw unavailable()
        }
        current()
        if (mainFile.read() !== expectedGeneration) throw unavailable()
        const result = run(db, version, expectedGeneration)
        current()
        mainFile.assertCurrent()
        return result
      })
    })
  }

  return {
    list(scope, limit = 20, cursor = null) {
      const identity = checkScope(scope)
      if (!Number.isInteger(limit) || limit < 1 || limit > 50 || (cursor !== null && (typeof cursor !== 'string' || !CARD_ID.test(cursor)))) {
        throw invalid()
      }
      return invoke(false, (db) => db ? listCards(db, identity, limit, cursor) : { cards: [], nextCursor: null })
    },
    create(scope, body) {
      const identity = checkScope(scope)
      if (!body || !isPosition(body.position)) throw invalid()
      const data = { question: text(body.question, 500, 2000), answer: text(body.answer, 2000, 8000), position: body.position }
      return invoke(true, (db) => {
        if (!db) throw unavailable()
        return insertCard(db, identity, data)
      })
    },
    find(scope, cardId) {
      const identity = checkScope(scope)
      if (typeof cardId !== 'string' || !CARD_ID.test(cardId)) throw invalid()
      const query = `SELECT id,question,answer,position,created_at_ms AS createdAt FROM study_cards WHERE ${SCOPE} AND id=?`
      return invoke(false, (db) => db ? (db.query(query).get(...identity, cardId) ?? null) : null)
    },
    getSchedule(scope) {
      const identity = checkScope(scope)
      return invoke(false, (db, version) => {
        if (!db || version === BASE_VERSION) return null
        const row = db.query(`SELECT plan FROM study_schedules WHERE ${SCOPE}`).get(...identity)
        return row ? decodeSchedule(row.plan) : null
      })
    },
    replaceSchedule(scope, plan) {
      const identity = checkScope(scope)
      if (!validSchedule(plan)) throw invalid()
      const json = JSON.stringify(plan)
      if (Buffer.byteLength(json) > SCHEDULE_BYTES) throw invalid()
      return invoke(true, (db, _version, generation) => {
        if (!db) throw unavailable()
        return db.transaction(() => {
          // The schema change and first schedule are committed together. Read
          // the version under the write transaction before DDL.
          if (passMeta(db, generation).version === BASE_VERSION) {
            db.exec(`${schedule}; PRAGMA user_version=${SCHEDULE_VERSION};`)
          }
          const exists = db.query(`SELECT 1 FROM study_schedules WHERE ${SCOPE}`).get(...identity)
          if (!exists && (db.query('SELECT count(*) AS size FROM study_schedules').get().size >= TOTAL ||
              db.query('SELECT count(*) AS size FROM study_schedules WHERE user_id=?').get(identity[0]).size >= PER_USER)) {
            throw new StudyError('SCHEDULE_LIMIT')
          }
          db.run(`INSERT INTO study_schedules VALUES (?,?,?,?,?)
            ON CONFLICT(user_id,user_created_at_ms,item_id,item_created_at_ms) DO UPDATE SET plan=excluded.plan`, ...identity, json)
          return plan
        }).immediate()
      })
    },
    listReviews(scope) {
      const identity = checkScope(scope)
      return invoke(false, (db, version) => {
        if (!db || version !== REVIEW_VERSION) return []
        const rows = db.query(`SELECT * FROM study_reviews WHERE ${SCOPE} LIMIT ?`).all(...identity, PER_ITEM + 1)
        if (rows.length > PER_ITEM) throw new InvalidStudyData()
        return rows.map(decodeReview)
      })
    },
    findReview(scope, source) {
      const identity = checkScope(scope)
      if (!validReviewSource(source)) throw invalid()
      return invoke(false, (db, version) => db && version === REVIEW_VERSION ? studyReview(db, identity, source) : null)
    },
    enqueueReview(scope, source, initial) {
      const identity = checkScope(scope)
      if (!validReviewSource(source) || !initial || initial.stage !== 0 || !validReview(initial)) throw invalid()
      return invoke(true, (db, _version, generation) => {
        if (!db) throw unavailable()
        return db.transaction(() => {
          // Add only missing tables under the same write lock as first insert.
          const { version } = passMeta(db, generation)
          if (version === BASE_VERSION) db.exec(schedule)
          if (version < REVIEW_VERSION) db.exec(`${reviews}; PRAGMA user_version=${REVIEW_VERSION};`)
          const existing = studyReview(db, identity, source)
          if (existing) return existing
          const count = 'SELECT count(*) AS size FROM study_reviews'
          if (db.query(count).get().size >= TOTAL ||
              db.query(count + ' WHERE user_id=?').get(identity[0]).size >= PER_USER ||
              db.query(count + ' WHERE user_id=? AND item_id=?').get(identity[0], identity[2]).size >= PER_ITEM) {
            throw new StudyError('REVIEW_LIMIT')
          }
          db.run('INSERT INTO study_reviews VALUES (?,?,?,?,?,?,?,?,?)',
            ...identity, source.time, source.createdAt, initial.timeZone, initial.stage, initial.nextReviewDate)
          return initial
        }).immediate()
      })
    },
    advanceReview(scope, source, action, now) {
      const identity = checkScope(scope)
      if (!validReviewSource(source) || !['mastered', 'relisten'].includes(action) || !epoch(now)) throw invalid()
      // In an unpaired root a request for a missing row must not initialize storage.
      if (!this.findReview(scope, source)) return null
      return invoke(true, (db, _version, generation) => {
        if (!db) return null
        return db.transaction(() => {
          if (passMeta(db, generation).version !== REVIEW_VERSION) return null
          const record = studyReview(db, identity, source)
          if (!record) return null
          const next = advanceReview(record, action, now)
          if (!next) throw new StudyError('REVIEW_NOT_DUE')
          db.run(`UPDATE study_reviews SET stage=?,next_review_date=? WHERE ${REVIEW_SCOPE}`,
            next.stage, next.nextReviewDate, ...identity, source.time, source.createdAt)
          return next
        }).immediate()
      })
    },
    // Call only after the main database is shut down (normally at process exit).
    close() {
      closed = true
      mainFile?.close()
    }
  }
}

module.exports = { openStudyStore, checkStudyDatabase, initializeStudySchema, inspectStudyDatabase, InvalidStudyData }
