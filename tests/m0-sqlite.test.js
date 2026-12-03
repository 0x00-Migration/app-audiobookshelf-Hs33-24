import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Database as NativeDatabase } from 'bun:sqlite'
import { prepareDatabase } from '../scripts/prepare-database.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const serverVersion = JSON.parse(readFileSync(join(root, 'upstream', 'package.json'), 'utf8')).version
const workspace = mkdtempSync(join(process.env.ABS_M0_DB_TMPDIR || tmpdir(), 'abs-m0-db-'))
const stagedUpstream = join(workspace, 'upstream')
let load
let database
let sqlite
let MigrationManager
let BackupManager

// Materialize the locked upstream fixture before running the model assertions.
beforeAll(() => {
  mkdirSync(stagedUpstream)
  cpSync(join(root, 'upstream', 'server'), join(stagedUpstream, 'server'), { recursive: true })
  cpSync(join(root, 'upstream', 'package.json'), join(stagedUpstream, 'package.json'))
  symlinkSync(join(root, 'node_modules'), join(workspace, 'node_modules'), 'dir')
  prepareDatabase({ stagedUpstream, dialectModule: join(root, 'node_modules', 'sequelize/lib/dialects/sqlite/connection-manager.js') })
  load = createRequire(join(stagedUpstream, 'package.json'))
  assert.throws(() => load.resolve('sqlite3'), { code: 'MODULE_NOT_FOUND' })
  sqlite = load('./server/sqlite-compat.cjs')
  database = load('./server/Database.js')
  MigrationManager = load('./server/managers/MigrationManager.js')
  BackupManager = load('./server/managers/BackupManager.js')
  load('./server/Logger.js').logLevel = 0
}, 15_000)

afterEach(async () => {
  await database?.disconnect()
})

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true })
})

function newConfig(label) {
  const directory = join(workspace, label)
  mkdirSync(directory)
  global.ConfigPath = join(directory, 'config')
  global.MetadataPath = join(directory, 'metadata')
  global.appRoot = stagedUpstream
  mkdirSync(global.ConfigPath)
  mkdirSync(global.MetadataPath)
  return join(global.ConfigPath, 'absdatabase.sqlite')
}

function useSqlite(path, work, options) {
  const native = new NativeDatabase(path, options)
  try {
    return work(native)
  } finally {
    native.close()
  }
}

function provider(name) {
  return { name, mediaType: 'book', url: 'https://example.invalid/provider', extraData: { language: 'zh', flags: ['retained'] } }
}

async function createBookAndReader() {
  const user = await database.userModel.create({ username: 'synthetic-reader', type: 'root', isActive: true, permissions: { accessExplicitContent: true, accessAllTags: true } })
  const book = await database.bookModel.create({ title: '旧书名', titleIgnorePrefix: '旧书名', duration: 120, audioFiles: [], chapters: [], narrators: [], tags: [], genres: [] })
  return { user, book }
}

test('SQLite bridge handles flags, bindings, statement metadata and SQLite constraint errors', async () => {
  const path = join(workspace, 'adapter.sqlite')
  const removed = new Promise((resolve) => new sqlite.Database(path, sqlite.OPEN_READONLY, resolve))
  assert.equal((await removed).code, 'SQLITE_CANTOPEN')
  assert.equal(existsSync(path), false)
  const connection = new sqlite.Database(path)
  const order = []
  try {
    connection.serialize(() => {
      connection.run('CREATE TABLE sample (id INTEGER PRIMARY KEY, name TEXT UNIQUE)')
      connection.run('INSERT INTO sample(name) VALUES (?)', ['一本书'], function (error) {
        assert.ifError(error)
        assert.equal(this.constructor.name, 'Statement')
        assert.equal(this.lastID, 1)
        assert.equal(this.changes, 1)
        order.push('insert')
      })
    })
    const rows = await new Promise((resolve, reject) => {
      connection.all('SELECT * FROM sample WHERE name = $name', { $name: '一本书' }, (error, result) => {
        if (error) reject(error)
        else resolve(result)
      })
    })
    assert.deepEqual(order, ['insert'])
    assert.deepEqual(rows, [{ id: 1, name: '一本书' }])
    assert.throws(() => connection.run('INSERT INTO sample(name) VALUES (?)', '一本书'), { code: 'SQLITE_CONSTRAINT', errno: 19 })
  } finally {
    await new Promise((resolve, reject) => connection.close((error) => error ? reject(error) : resolve()))
  }
  const readOnly = new sqlite.Database(path, sqlite.OPEN_READONLY)
  try {
    assert.throws(() => readOnly.run('DELETE FROM sample'), { code: 'SQLITE_READONLY' })
  } finally {
    readOnly.close()
  }
})

test('upstream initializes all models once across concurrent and repeated calls', async () => {
  newConfig('initialize-models')
  const [sequelize, concurrent] = await Promise.all([
    database.init().then(() => database.sequelize),
    database.init().then(() => database.sequelize)
  ])
  assert.equal(concurrent, sequelize)
  await database.init()
  assert.equal(database.sequelize, sequelize)
  assert.equal(sequelize.constructor.version, '6.35.2')
  assert.equal(Object.keys(database.models).length, 25)
  assert.equal(database.supportsUnaccent, false)
  assert.equal(database.supportsUnicodeFoldings, false)
})

test('real models support Chinese search, triggers, constraints and concurrent transactions', async () => {
  newConfig('model-queries-and-transactions')
  await database.init()
  const sequelize = database.sequelize
  const { user, book } = await createBookAndReader()
  const library = await database.libraryModel.create({ name: '合成书库', mediaType: 'book' })
  const item = await database.libraryItemModel.create({ libraryId: library.id, mediaId: book.id, mediaType: 'book', libraryFiles: [] })
  const author = await database.authorModel.create({ libraryId: library.id, name: '合成作者', lastFirst: '合成作者' })
  await database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })
  await book.update({ title: '月下档案', titleIgnorePrefix: '月下档案' })
  await item.reload()
  assert.equal(item.title, '月下档案')
  assert.equal(item.authorNamesFirstLast, '合成作者')

  const searchBooks = load('./server/utils/queries/libraryItemsBookFilters.js')
  const titles = await searchBooks.search(user, library, '月下', 10, 0)
  assert.equal(titles.book[0]?.libraryItem.id, item.id)
  const authors = await searchBooks.search(user, library, '合成作', 10, 0)
  assert.equal(authors.authors[0]?.id, author.id)

  await assert.rejects(database.bookAuthorModel.create({ bookId: book.id, authorId: author.id }), { name: 'SequelizeUniqueConstraintError' })
  await assert.rejects(database.bookAuthorModel.create({ bookId: book.id, authorId: randomUUID() }), { name: 'SequelizeForeignKeyConstraintError' })

  const progress = await database.mediaProgressModel.create({ userId: user.id, mediaItemId: book.id, mediaItemType: 'book', duration: 120, currentTime: 0 })
  const rollback = new Error('deliberate rollback')
  await assert.rejects(sequelize.transaction(async (transaction) => {
    const [mode] = await sequelize.query('PRAGMA foreign_keys', { transaction })
    assert.equal(mode.foreign_keys, 1)
    await progress.update({ currentTime: 99 }, { transaction })
    throw rollback
  }), (error) => error === rollback)
  assert.equal((await progress.reload()).currentTime, 0)

  await Promise.all(Array.from({ length: 5 }, () => sequelize.transaction(async (transaction) => {
    const record = await database.mediaProgressModel.findByPk(progress.id, { transaction })
    await record.update({ currentTime: record.currentTime + 4 }, { transaction })
  })))
  assert.equal((await progress.reload()).currentTime, 20)
})

test('a separate Bun process reopens committed playback progress and metadata', async () => {
  const path = newConfig('reopen-committed-data')
  await database.init()
  const { user, book } = await createBookAndReader()
  const progress = await database.mediaProgressModel.create({ userId: user.id, mediaItemId: book.id, mediaItemType: 'book', duration: 120, currentTime: 0 })
  await database.sequelize.transaction(async (transaction) => {
    await progress.update({ currentTime: 20 }, { transaction })
  })
  const savedProvider = await database.customMetadataProviderModel.create(provider('合成样本'))
  await database.disconnect()

  const loader = `
    const assert = require('node:assert/strict')
    const { dirname } = require('node:path')
    const [stage, path, metadata, progressId, providerId] = process.argv.slice(1)
    global.ConfigPath = dirname(path)
    global.MetadataPath = metadata
    global.appRoot = stage
    const database = require(stage + '/server/Database.js')
    require(stage + '/server/Logger.js').logLevel = 0
    try {
      await database.init()
      assert.equal((await database.mediaProgressModel.findByPk(progressId)).currentTime, 20)
      const provider = await database.customMetadataProviderModel.findByPk(providerId)
      assert.equal(provider.name, '合成样本')
      assert.deepEqual(provider.extraData, { language: 'zh', flags: ['retained'] })
      assert(provider.createdAt instanceof Date)
    } finally {
      await database.disconnect()
    }
  `
  // Loading the real Database module in a new process can take several seconds under QEMU.
  const child = Bun.spawn([process.execPath, '--no-install', '-e', loader, stagedUpstream, path, global.MetadataPath, progress.id, savedProvider.id], {
    cwd: workspace,
    env: { NODE_ENV: 'production' },
    stdout: 'ignore',
    stderr: 'pipe',
    timeout: 15_000,
    killSignal: 'SIGKILL'
  })
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  assert.equal(exitCode, 0, `Separate Bun process did not reopen SQLite${child.signalCode ? ` (${child.signalCode})` : ''}\n${stderr}`)
}, 20_000)

test('BackupManager snapshots committed WAL data, excludes a pending write and supports independent restore', async () => {
  const path = newConfig('wal-source')
  await database.init()
  await database.sequelize.query('PRAGMA journal_mode = WAL')
  await database.sequelize.query('PRAGMA wal_autocheckpoint = 0')
  const stored = await database.customMetadataProviderModel.create(provider('已提交写入'))
  assert(existsSync(path + '-wal'))

  const transaction = await database.sequelize.transaction()
  const manager = new BackupManager()
  let snapshot
  try {
    await database.customMetadataProviderModel.create(provider('未提交写入'), { transaction })
    snapshot = await manager.backupSqliteDb({ id: 'm0-wal-fixture' })
    await assert.rejects(manager.backupSqliteDb({ id: 'm0-wal-fixture' }), { code: 'EEXIST' })
    await assert.rejects(manager.backupSqliteDb({ id: '../outside' }), /Invalid backup identifier/)
  } finally {
    await transaction.rollback()
  }
  const extraSnapshot = join(global.ConfigPath, "a'quoted snapshot.sqlite")
  sqlite.snapshotDatabase(path, extraSnapshot)
  assert(existsSync(extraSnapshot))
  assert.equal(MigrationManager.inspect(snapshot, serverVersion, { checkIntegrity: true }).databaseVersion, serverVersion)
  assert.equal(existsSync(snapshot + '-wal'), false)

  await stored.update({ name: '快照之后' })
  await database.disconnect()
  const restored = newConfig('wal-restored')
  cpSync(snapshot, restored)
  await database.init()
  assert.equal(await database.customMetadataProviderModel.count(), 1)
  assert.equal((await database.customMetadataProviderModel.findByPk(stored.id)).name, '已提交写入')
})

test('BackupManager restores a real archive and keeps the running database on unsupported or failed restore', async () => {
  const path = newConfig('restore-live')
  await database.init()
  const saved = await database.customMetadataProviderModel.create(provider('归档中的原值'))
  await load('./server/managers/CacheManager.js').ensureCachePaths()
  const manager = new BackupManager()
  const Backup = load('./server/objects/Backup.js')
  const ApiCacheManager = load('./server/managers/ApiCacheManager.js')
  const apiCache = new ApiCacheManager()
  apiCache.init()
  mkdirSync(manager.ItemsMetadataPath)
  mkdirSync(manager.AuthorsMetadataPath)
  writeFileSync(join(manager.ItemsMetadataPath, 'synthetic.txt'), 'archive fixture')

  async function archive(name, modify) {
    const backup = new Backup()
    backup.setData(workspace)
    backup.id = name
    backup.fullPath = join(workspace, `${name}.audiobookshelf`)
    const snapshot = await manager.backupSqliteDb(backup)
    if (modify) useSqlite(snapshot, modify)
    assert.equal(await manager.zipBackup(snapshot, backup), true)
    return backup
  }

  async function apply(backup) {
    let status
    const response = {
      sendStatus(code) { status = code },
      status(code) { status = code; return this },
      send() {}
    }
    await manager.requestApplyBackup(apiCache, backup, response)
    return status
  }

  const good = await archive('good-archive')
  const future = await archive('future-archive', (native) => native.run("UPDATE migrationsMeta SET value = '99.0.0' WHERE key = 'maxVersion'"))
  const invalidLegacy = await archive('failed-archive', (native) => {
    native.run("UPDATE migrationsMeta SET value = '2.32.0'")
    native.run('DROP TABLE bookSeries')
  })

  await saved.update({ name: '归档后数据库的值' })
  rmSync(join(manager.ItemsMetadataPath, 'synthetic.txt'))
  const active = database.sequelize
  assert.equal(await apply(future), 500)
  assert.equal(database.sequelize, active)
  assert.equal((await database.customMetadataProviderModel.findByPk(saved.id)).name, '归档后数据库的值')
  assert.equal(await apply(invalidLegacy), 500)
  assert.equal((await database.customMetadataProviderModel.findByPk(saved.id)).name, '归档后数据库的值')
  assert.equal(MigrationManager.inspect(path, serverVersion).databaseVersion, serverVersion)

  assert.equal(await apply(good), 200)
  assert.equal((await database.customMetadataProviderModel.findByPk(saved.id)).name, '归档中的原值')
  assert.equal(readFileSync(join(manager.ItemsMetadataPath, 'synthetic.txt'), 'utf8'), 'archive fixture')
})

test('upgrades a known legacy database through Umzug without loading writable migration scripts', async () => {
  const path = newConfig('upgraded')
  await database.init()
  const user = await database.userModel.create({ username: 'legacy-user', type: 'user' })
  const session = await database.sessionModel.create({ userId: user.id, refreshToken: 'synthetic-fixture', expiresAt: new Date('2099-01-01T00:00:00Z') })
  await database.disconnect()

  useSqlite(path, (native) => {
    native.run("UPDATE migrationsMeta SET value = 'v2.32.0+legacy.fixture'")
    native.run('DROP INDEX media_progresses_user_item_finished_time')
    native.run('DROP INDEX book_series_series_book')
    native.run('ALTER TABLE sessions DROP COLUMN lastRefreshToken')
    native.run('ALTER TABLE sessions DROP COLUMN lastRefreshTokenExpiresAt')
    native.run("UPDATE settings SET value = json_set(value, '$.version', '2.32.0') WHERE key = 'server-settings'")
  })
  const writableMigrations = join(global.ConfigPath, 'migrations')
  mkdirSync(writableMigrations)
  const untrusted = join(writableMigrations, 'v2.35.0-add-last-refresh-token.js')
  writeFileSync(untrusted, 'throw new Error("an untrusted data file was executed")\n')

  await database.init()
  assert.equal((await database.sessionModel.findByPk(session.id)).lastRefreshToken, null)
  assert.equal(MigrationManager.inspect(path, serverVersion).databaseVersion, serverVersion)
  assert.equal(MigrationManager.inspect(path, serverVersion).maxVersion, serverVersion)
  const [history] = await database.sequelize.query('SELECT name FROM SequelizeMeta ORDER BY rowid')
  assert.deepEqual(history.map(({ name }) => name), ['v2.33.0-add-discover-query-indexes.js', 'v2.35.0-add-last-refresh-token.js'])
  assert.match(readFileSync(untrusted, 'utf8'), /untrusted data file/)
  assert.equal(readdirSync(global.ConfigPath).some((name) => name.startsWith('.abs-migration-')), false)
})

test('a failed legacy migration preserves the original database and the failed staging copy', async () => {
  const path = newConfig('failed-upgrade')
  await database.init()
  await database.customMetadataProviderModel.create(provider('需保留的记录'))
  await database.disconnect()
  useSqlite(path, (native) => {
    native.run("UPDATE migrationsMeta SET value = '2.32.0'")
    native.run('DROP TABLE bookSeries')
  })
  const original = readFileSync(path)
  await assert.rejects(database.init(), /Database upgrade failed/)
  assert.deepEqual(readFileSync(path), original)
  assert.equal(database.sequelize, null)
  assert.equal(readdirSync(global.ConfigPath).filter((name) => name.startsWith('.abs-migration-')).length, 1)
})

test('future schema is refused for normal startup, forced initialization and restore inspection', async () => {
  const path = newConfig('future-version')
  await database.init()
  await database.disconnect()
  useSqlite(path, (native) => native.run("UPDATE migrationsMeta SET value = '99.0.0' WHERE key = 'maxVersion'"))
  const original = readFileSync(path)
  await assert.rejects(database.init(), /schema is newer/)
  await assert.rejects(database.init(true), /schema is newer/)
  assert.throws(() => MigrationManager.inspect(path, serverVersion, { checkIntegrity: true }), /schema is newer/)
  assert.deepEqual(readFileSync(path), original)
  assert.equal(database.sequelize, null)
})

test('malformed persisted versions fail before database startup, forced initialization or restore', async () => {
  const path = newConfig('malformed-version')
  await database.init()
  await database.disconnect()

  for (const version of ['2.38.0.9', '2.38.0invalid', '']) {
    useSqlite(path, (native) => native.run("UPDATE migrationsMeta SET value = ? WHERE key = 'maxVersion'", [version]))
    const before = readFileSync(path)
    assert.throws(() => MigrationManager.inspect(path, serverVersion, { checkIntegrity: true }), /Invalid database version/)
    await assert.rejects(database.init(), /Invalid database version/)
    await assert.rejects(database.init(true), /Invalid database version/)
    assert.deepEqual(readFileSync(path), before)
    assert.equal(database.sequelize, null)
  }
})
