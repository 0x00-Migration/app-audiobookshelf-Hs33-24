const fs = require('node:fs')
const { dirname, isAbsolute, join, normalize } = require('node:path')
const { createHash } = require('node:crypto')
const { openDatabaseFile, snapshotDatabase } = require('./sqlite-compat.cjs')
const { ArchiveDataError, LIMITS, COMPRESSED_LIMIT, readArchive, writeArchive } = require('./study-archive.cjs')
const { InvalidStudyData } = require('./study-store.cjs')

const MAIN_NAME = 'absdatabase.sqlite'
const STUDY_NAME = 'study.sqlite'
const SIDECARS = ['-wal', '-shm', '-journal']
const EXCLUDED_CONFIG = new Set([
  MAIN_NAME, STUDY_NAME, ...SIDECARS.flatMap((ending) => [MAIN_NAME + ending, STUDY_NAME + ending]),
  '.study-init', '.study-init.lock', '.study-maintenance.lock'
])
const COPY_BUFFER = 128 * 1024
const DIRECTORY_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
const CREATE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
const ARCHIVE_RE = /^[a-z0-9][a-z0-9_-]{0,62}\.tar\.gz$/
const DESTINATION_RE = /^\.study-restore-[a-z0-9][a-z0-9_-]{0,47}$/
const STATUS = Object.freeze({
  0: 'STUDY_MAINTENANCE_OK',
  64: 'STUDY_MAINTENANCE_USAGE',
  65: 'STUDY_MAINTENANCE_INVALID_DATA',
  74: 'STUDY_MAINTENANCE_UNAVAILABLE',
  75: 'STUDY_MAINTENANCE_BUSY'
})

function data(condition) {
  if (!condition) throw new ArchiveDataError()
}

function system(condition) {
  if (!condition) throw new Error('Study maintenance filesystem unavailable')
}

function parseArgs(argv) {
  const [command, ...args] = argv
  if (!['export', 'restore'].includes(command) || args.length % 2) return null
  const options = Object.create(null)
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]
    if (!['--root', '--archive', '--destination'].includes(key) || Object.hasOwn(options, key)) return null
    options[key] = args[i + 1]
  }
  const root = options['--root']
  const name = options['--archive']
  const destination = options['--destination']
  if (!root || root.includes('\0') || !isAbsolute(root) || normalize(root) !== root || root === '/') return null
  if (!name || !ARCHIVE_RE.test(name)) return null
  if (command === 'restore' && (!destination || !DESTINATION_RE.test(destination))) return null
  if (command === 'export' && Object.hasOwn(options, '--destination')) return null
  return { command, root, name, destination }
}

function sameNode(a, b) {
  return a.dev === b.dev && a.ino === b.ino
}

function syncDir(path) {
  const fd = fs.openSync(path, DIRECTORY_FLAGS)
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function hasSpace(path, size) {
  const stat = fs.statfsSync(path, { bigint: true })
  system(stat.bavail * stat.bsize >= BigInt(size))
}

function checkedSource(path) {
  const before = fs.lstatSync(path)
  data(before.isFile())
  const fd = fs.openSync(path, READ_FLAGS)
  try {
    const stat = fs.fstatSync(fd)
    data(stat.isFile() && stat.uid === process.geteuid() && stat.nlink === 1 && (stat.mode & 0o022) === 0)
    data(sameNode(stat, before) && sameNode(stat, fs.lstatSync(path)))
    return { fd, stat, close: () => fs.closeSync(fd) }
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function assertSourceCurrent(path, stat) {
  const now = fs.lstatSync(path)
  data(now.isFile() && sameNode(stat, now) && now.nlink === 1 && now.size === stat.size && now.mtimeMs === stat.mtimeMs)
}

function newFile(path) {
  const fd = fs.openSync(path, CREATE_FLAGS, 0o600)
  return { fd, close: () => fs.closeSync(fd) }
}

function hashString(value) {
  return createHash('sha256').update(value).digest('hex')
}

function hashFile(record) {
  const hash = createHash('sha256')
  const buffer = Buffer.alloc(COPY_BUFFER)
  for (let offset = 0; offset < record.stat.size;) {
    const read = fs.readSync(record.fd, buffer, 0, Math.min(buffer.length, record.stat.size - offset), offset)
    data(read > 0)
    hash.update(buffer.subarray(0, read))
    offset += read
  }
  return hash.digest('hex')
}

function mainSchema(path, inspectMain) {
  try {
    // MigrationManager.inspect opens read-only, sets trusted_schema=OFF through
    // sqlite-compat and never invokes migration runners. Require the baseline
    // table shape too, as inspect intentionally recognizes some legacy states.
    const { databaseVersion } = inspectMain(path)
    const db = openDatabaseFile(path)
    try {
      db.exec('PRAGMA query_only = ON')
      const rows = db.query('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all()
      for (const name of ['users', 'libraryItems', 'migrationsMeta']) {
        data(rows.some((row) => row.type === 'table' && row.name === name))
      }
      data(rows.every((row) => ['table', 'index', 'trigger'].includes(row.type) && !/^\s*CREATE\s+VIRTUAL\s+/i.test(row.sql ?? '')))
      return { version: databaseVersion, fingerprint: hashString(JSON.stringify(rows)) }
    } finally {
      db.close()
    }
  } catch (error) {
    if (error instanceof ArchiveDataError) throw error
    throw new ArchiveDataError()
  }
}

function checkDbPaths(config) {
  for (const name of [MAIN_NAME, STUDY_NAME]) {
    const database = checkedSource(config.child(name))
    database.close()
    for (const suffix of SIDECARS) {
      const file = config.child(name + suffix)
      const info = fs.lstatSync(file, { throwIfNoEntry: false })
      if (!info) continue
      const sidecar = checkedSource(file)
      sidecar.close()
    }
  }
}

function describeSnapshot(path, version, limit) {
  const record = checkedSource(path)
  try {
    data(record.stat.size > 0 && record.stat.size <= limit && (record.stat.mode & 0o777) === 0o600)
    return { ...record, size: record.stat.size, sha256: hashFile(record), schemaVersion: version }
  } catch (error) {
    record.close()
    throw error
  }
}

function archiveDirectory(root, platform, making) {
  const backups = platform.openPrivateDirectory(root.backups)
  try {
    const anchored = backups.child('study')
    if (making && !fs.lstatSync(anchored, { throwIfNoEntry: false })) {
      try {
        fs.mkdirSync(anchored, { mode: 0o700 })
        fs.fsyncSync(backups.fd)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    backups.assertCurrent()
    return platform.openPrivateDirectory(join(root.backups, 'study'))
  } finally {
    backups.close()
  }
}

function openArchive(dir, name) {
  const source = checkedSource(dir.child(name))
  if ((source.stat.mode & 0o777) !== 0o600 || source.stat.size > COMPRESSED_LIMIT) {
    source.close()
    throw new ArchiveDataError()
  }
  return source
}

function snapshotStudy(path, destination, expectedGeneration, checkStudyDatabase) {
  try {
    const live = checkStudyDatabase(path, { expectedGeneration })
    data(live.generation === expectedGeneration)
    snapshotDatabase(path, destination)
    const snapshot = checkStudyDatabase(destination, { expectedGeneration })
    data(snapshot.generation === live.generation && snapshot.version === live.version)
    return snapshot.version
  } catch (error) {
    if (error.code === 'STUDY_BUSY') throw error
    if (error.code === 'ENOSPC' || error.code === 'EIO' || error.code === 'EACCES') throw error
    throw new ArchiveDataError()
  }
}

async function exportPair(args, root, platform, checkStudyDatabase, inspectMain, sourceAppVersion) {
  const main = join(root.config, MAIN_NAME)
  const study = join(root.config, STUDY_NAME)
  data(!fs.lstatSync(root.configDir.child('.study-init'), { throwIfNoEntry: false }))
  checkDbPaths(root.configDir)
  const pairId = platform.readGeneration(main)
  data(pairId !== null)
  const directory = archiveDirectory(root, platform, true)
  try {
    const destination = directory.child(args.name)
    data(!fs.lstatSync(destination, { throwIfNoEntry: false }))
    // The snapshots and compressed export share this filesystem.
    const bytes = fs.statSync(main).size + fs.statSync(study).size
    hasSpace(directory.path, Math.min(bytes, LIMITS['main.sqlite'] + LIMITS['study.sqlite']) * 2)
    const staging = fs.mkdtempSync(directory.child('.export-'))
    try {
      const realStaging = join(directory.path, staging.split('/').at(-1))
      const mainSnapshot = join(realStaging, 'main.sqlite')
      const studySnapshot = join(realStaging, 'study.sqlite')
      snapshotDatabase(main, mainSnapshot)
      const mainInfo = mainSchema(mainSnapshot, inspectMain)
      const studyVersion = snapshotStudy(study, studySnapshot, pairId, checkStudyDatabase)
      data(platform.readGeneration(main) === pairId)
      const mainRecord = describeSnapshot(mainSnapshot, mainInfo.version, LIMITS['main.sqlite'])
      try {
        const studyRecord = describeSnapshot(studySnapshot, studyVersion, LIMITS['study.sqlite'])
        try {
          const descriptor = ({ size, sha256, schemaVersion }) => ({ size, sha256, schemaVersion })
          const manifest = {
            formatVersion: 1, pairId, canonicalRootSha256: hashString(root.root), sourceAppVersion,
            main: descriptor(mainRecord), study: descriptor(studyRecord)
          }
          const file = newFile(join(staging, 'paired.tar.gz'))
          try {
            await writeArchive(file.fd, manifest, { 'main.sqlite': mainRecord, 'study.sqlite': studyRecord })
          } finally {
            file.close()
          }
          root.assertCurrent()
          directory.assertCurrent()
          platform.publishNoReplace(join(realStaging, 'paired.tar.gz'), join(directory.path, args.name))
        } finally {
          studyRecord.close()
        }
      } finally {
        mainRecord.close()
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true })
    }
  } finally {
    directory.close()
  }
}

function readRegularInto(source, destination) {
  const input = checkedSource(source)
  try {
    hasSpace(dirname(destination), input.stat.size)
    const output = newFile(destination)
    try {
      const bytes = Buffer.alloc(COPY_BUFFER)
      for (let offset = 0; offset < input.stat.size;) {
        const n = fs.readSync(input.fd, bytes, 0, Math.min(bytes.length, input.stat.size - offset), offset)
        data(n > 0)
        for (let written = 0; written < n;) {
          const count = fs.writeSync(output.fd, bytes, written, n - written)
          system(count > 0)
          written += count
        }
        offset += n
      }
      assertSourceCurrent(source, input.stat)
      fs.fsyncSync(output.fd)
    } finally {
      output.close()
    }
  } finally {
    input.close()
  }
}

function copyPrivateTree(source, dest, relative) {
  // Opening before enumerating means each lookup is relative to the same
  // verified directory even if its textual path changes. Child opens reject
  // symlinks (including a symlink introduced after enumeration).
  const fd = fs.openSync(source, DIRECTORY_FLAGS)
  try {
    const identity = fs.fstatSync(fd)
    data(identity.isDirectory() && identity.uid === process.geteuid() && (identity.mode & 0o022) === 0)
    data(sameNode(identity, fs.lstatSync(source)))
    const directory = '/proc/self/fd/' + fd
    fs.mkdirSync(dest, { mode: 0o700 })
    for (const name of fs.readdirSync(directory)) {
      if ((relative === 'config' && EXCLUDED_CONFIG.has(name)) || (relative === 'backups' && name === 'study')) continue
      const from = join(directory, name)
      const to = join(dest, name)
      const stat = fs.lstatSync(from)
      if (stat.isDirectory()) copyPrivateTree(from, to, relative + '/' + name)
      else {
        data(stat.isFile())
        readRegularInto(from, to)
      }
    }
    data(sameNode(identity, fs.lstatSync(source)))
    syncDir(dest)
  } finally {
    fs.closeSync(fd)
  }
}

async function restorePair(args, root, platform, checkStudyDatabase, inspectMain) {
  const parent = platform.openPrivateDirectory(dirname(root.root), { allowLegacyMode: true })
  try {
    data(fs.fstatSync(parent.fd).dev === fs.fstatSync(root.rootDir.fd).dev)
    const destination = join(parent.path, args.destination)
    data(!fs.lstatSync(parent.child(args.destination), { throwIfNoEntry: false }))
    const directory = archiveDirectory(root, platform, false)
    try {
      const source = openArchive(directory, args.name)
      try {
        const staging = fs.mkdtempSync(parent.child('.study-staging-'))
        const realStaging = join(parent.path, staging.split('/').at(-1))
        try {
          for (const name of ['config', 'metadata', 'library', 'backups']) {
            copyPrivateTree(root.rootDir.child(name), join(staging, name), name)
          }
          fs.mkdirSync(join(staging, 'tmp'), { mode: 0o700 })
          syncDir(join(realStaging, 'tmp'))
          const config = join(staging, 'config')
          const realConfig = join(realStaging, 'config')
          for (const name of [MAIN_NAME, STUDY_NAME]) {
            for (const suffix of ['', ...SIDECARS]) data(!fs.lstatSync(join(config, name + suffix), { throwIfNoEntry: false }))
          }
          const manifest = await readArchive(source.fd, source.stat.size, (entry, size) => {
            hasSpace(config, size)
            return newFile(join(config, entry === 'main.sqlite' ? MAIN_NAME : STUDY_NAME))
          })
          assertSourceCurrent(directory.child(args.name), source.stat)
          data(manifest.canonicalRootSha256 === hashString(root.root))
          const primary = join(realConfig, MAIN_NAME)
          const cards = join(realConfig, STUDY_NAME)
          const current = join(root.config, MAIN_NAME)
          root.assertCurrent()
          // Study archives are recoverable against the already installed,
          // trusted application schema for this private root. Arbitrary new
          // views/triggers or migrations in archive data are never installed.
          let currentSource
          try {
            currentSource = checkedSource(current)
            const trusted = mainSchema(current, inspectMain)
            const restored = mainSchema(primary, inspectMain)
            data(trusted.fingerprint === restored.fingerprint && restored.version === manifest.main.schemaVersion)
            assertSourceCurrent(current, currentSource.stat)
          } finally {
            currentSource?.close()
          }
          try {
            const check = checkStudyDatabase(cards, { expectedGeneration: manifest.pairId })
            data(check.generation === manifest.pairId && check.version === manifest.study.schemaVersion)
          } catch (error) {
            if (error instanceof InvalidStudyData) throw new ArchiveDataError()
            throw error
          }
          // Legal orphan cards are preserved. No cross-file query is made;
          // runtime enumeration still requires a current identity and book.
          for (const name of [MAIN_NAME, STUDY_NAME]) {
            for (const suffix of SIDECARS) data(!fs.lstatSync(join(config, name + suffix), { throwIfNoEntry: false }))
          }
          platform.bindGeneration(primary, manifest.pairId)
          syncDir(realConfig)
          syncDir(realStaging)
          root.assertCurrent()
          directory.assertCurrent()
          parent.assertCurrent()
          platform.publishNoReplace(realStaging, destination)
        } finally {
          fs.rmSync(staging, { recursive: true, force: true })
        }
      } finally {
        source.close()
      }
    } finally {
      directory.close()
    }
  } finally {
    parent.close()
  }
}

async function runStudyMaintenance(argv, integrations = {}) {
  const args = parseArgs(argv)
  let exit
  if (!args) {
    exit = 64
  } else {
    let root
    let lock
    try {
      const { sourceAppVersion, inspectMain } = integrations
      system(process.platform === 'linux' && typeof sourceAppVersion === 'string' && typeof inspectMain === 'function')
      system(typeof process.geteuid === 'function' && process.geteuid() === process.getuid() && process.geteuid() !== 0)
      const platform = require('./study-platform.cjs')
      const { checkStudyDatabase } = require('./study-store.cjs')
      root = platform.openDataRoot(args.root)
      lock = platform.acquireLock(root, true)
      if (args.command === 'export') {
        await exportPair(args, root, platform, checkStudyDatabase, inspectMain, sourceAppVersion)
      } else {
        await restorePair(args, root, platform, checkStudyDatabase, inspectMain)
      }
      exit = 0
    } catch (error) {
      if (error.code === 'STUDY_BUSY') exit = 75
      else if (error.code === 'STUDY_ARCHIVE_INVALID' || error.code === 'EEXIST' || error.errno === 17) exit = 65
      else exit = 74
    } finally {
      try {
        lock?.close()
      } finally {
        root?.close()
      }
    }
  }
  const stream = exit === 0 ? process.stdout : process.stderr
  stream.write(STATUS[exit] + '\n')
  return exit
}

module.exports = { runStudyMaintenance }
