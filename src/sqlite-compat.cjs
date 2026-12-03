const { Database: BunDatabase } = require('bun:sqlite')
const { chmodSync, linkSync, lstatSync, mkdtempSync, renameSync, rmSync } = require('node:fs')
const { dirname, isAbsolute, join } = require('node:path')

const OPEN_READONLY = 1
const OPEN_READWRITE = 2
const OPEN_CREATE = 4

class Statement {
  constructor(result) {
    this.lastID = Number(result.lastInsertRowid)
    this.changes = result.changes
  }
}

function sqliteError(error) {
  if (typeof error.errno !== 'number') return error

  // node-sqlite3 exposes primary result codes to Sequelize.
  const primaryCode = error.errno & 0xff
  const code = primaryCode === 19 ? 'SQLITE_CONSTRAINT' : primaryCode === 5 ? 'SQLITE_BUSY' : error.code
  if (!code) return error
  return Object.assign(new Error(`${code}: ${error.message}`, { cause: error }), { code, errno: primaryCode })
}

function queryArguments(args) {
  const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
  return { callback, bindings: args.length === 1 && Array.isArray(args[0]) ? args[0] : args }
}

class Database {
  constructor(filename, mode, callback) {
    if (typeof mode === 'function') {
      callback = mode
      mode = OPEN_READWRITE | OPEN_CREATE
    }
    mode ??= OPEN_READWRITE | OPEN_CREATE
    this.filename = filename

    try {
      const readonly = Boolean(mode & OPEN_READONLY)
      this.connection = new BunDatabase(filename, { readonly, create: !readonly && Boolean(mode & OPEN_CREATE), strict: true })
      this.connection.run('PRAGMA trusted_schema = OFF')
    } catch (error) {
      this.connection?.close()
      this.openError = sqliteError(error)
      if (!callback) throw this.openError
    }
    if (callback) queueMicrotask(() => callback.call(this, this.openError || null))
  }

  serialize(work) {
    // Bun executes statements synchronously on this connection. Callbacks run in submission order.
    work()
    return this
  }

  run(sql, ...args) {
    return this.execute(sql, 'run', args)
  }

  all(sql, ...args) {
    return this.execute(sql, 'all', args)
  }

  execute(sql, method, args) {
    const { callback, bindings } = queryArguments(args)
    let statement = Object.create(Statement.prototype)
    let rows
    try {
      if (this.openError) throw this.openError
      const result = this.connection.query(sql)[method](...bindings)
      if (method === 'run') statement = new Statement(result)
      else rows = result
    } catch (error) {
      const mapped = error === this.openError ? error : sqliteError(error)
      if (!callback) throw mapped
      queueMicrotask(() => callback.call(statement, mapped))
      return this
    }
    if (callback) queueMicrotask(() => callback.call(statement, null, rows))
    return this
  }

  close(callback) {
    let error = null
    try {
      this.connection?.close()
    } catch (cause) {
      error = sqliteError(cause)
      if (!callback) throw error
    }
    if (callback) queueMicrotask(() => callback.call(this, error))
    return this
  }
}

function openDatabaseFile(path, options) {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw new Error('Expected an absolute path to a regular SQLite file')
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (sidecar && !sidecar.isFile()) throw new Error('Expected a regular SQLite sidecar file')
  }
  const database = new BunDatabase(path, { readonly: true, strict: true, ...options })
  try {
    database.run('PRAGMA trusted_schema = OFF')
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

function snapshotDatabase(sourcePath, destinationPath) {
  if (!isAbsolute(destinationPath)) throw new Error('Expected an absolute SQLite snapshot path')
  const directory = mkdtempSync(join(dirname(destinationPath), '.sqlite-snapshot-'))
  const temporaryPath = join(directory, 'snapshot.sqlite')
  try {
    const source = openDatabaseFile(sourcePath)
    try {
      // SQLite takes the snapshot itself, including committed WAL pages.
      source.query('VACUUM INTO ?').run(temporaryPath)
    } finally {
      source.close()
    }
    chmodSync(temporaryPath, 0o600)
    linkSync(temporaryPath, destinationPath)
    return destinationPath
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function replaceDatabaseFile(candidatePath, databasePath) {
  if (!isAbsolute(candidatePath) || !lstatSync(candidatePath).isFile()) throw new Error('Expected a regular SQLite replacement file')
  // Both application connections must be closed. SQLite must retire its old journal before the rename.
  const current = openDatabaseFile(databasePath, { readonly: false, create: false })
  try {
    if (current.query('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
      throw new Error('Failed to retire the SQLite journal')
    }
  } finally {
    current.close()
  }
  for (const path of [candidatePath, databasePath]) {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new Error('Cannot replace a database with active SQLite sidecars')
    }
  }
  renameSync(candidatePath, databasePath)
}

module.exports = { OPEN_READONLY, OPEN_READWRITE, OPEN_CREATE, Database, openDatabaseFile, snapshotDatabase, replaceDatabaseFile }
