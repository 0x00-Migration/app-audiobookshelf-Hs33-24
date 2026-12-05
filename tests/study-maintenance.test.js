import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, gunzipSync, gzipSync } from 'node:zlib'
import archive from '../src/study-archive.cjs'

const { ArchiveDataError, COMPRESSED_LIMIT, parseManifest, readArchive, writeArchive } = archive
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const main = randomBytes(272 * 1024)
const study = randomBytes(30 * 1024 + 17)
const member = (bytes, schemaVersion) => ({ size: bytes.length, sha256: sha(bytes), schemaVersion })
const manifest = {
  formatVersion: 1,
  pairId: '123456789abcdef0123456789abcdef0',
  canonicalRootSha256: sha('/private/example'),
  sourceAppVersion: '2.38.0',
  main: member(main, '2.38.0'),
  study: member(study, 1)
}
const archiveBlock = 512
const firstBodyEnd = archiveBlock + Buffer.byteLength(JSON.stringify(manifest) + '\n')
const mainHeaderOffset = Math.ceil(firstBodyEnd / archiveBlock) * archiveBlock

async function sandbox(run) {
  const path = mkdtempSync(join(tmpdir(), 'abs-study-archive-'))
  const disposers = []
  const fd = (filename, flags) => {
    const handle = openSync(filename, flags, 0o600)
    disposers.push(() => closeSync(handle))
    return handle
  }
  try {
    const mainPath = join(path, 'main-fixture')
    const studyPath = join(path, 'study-fixture')
    writeFileSync(mainPath, main, { mode: 0o600 })
    writeFileSync(studyPath, study, { mode: 0o600 })
    const encoded = join(path, 'paired.tar.gz')
    await writeArchive(fd(encoded, 'wx'), manifest, {
      'main.sqlite': { fd: fd(mainPath, 'r'), size: main.length },
      'study.sqlite': { fd: fd(studyPath, 'r'), size: study.length }
    })
    const gzip = readFileSync(encoded)
    const raw = gunzipSync(gzip)
    const output = join(path, 'output')
    mkdirSync(output, { mode: 0o700 })
    const consume = async (bytes) => {
      const file = join(path, 'input.tar.gz')
      writeFileSync(file, bytes, { mode: 0o600 })
      return readArchive(fd(file, 'r'), bytes.length, (name) => {
        const target = openSync(join(output, name), 'wx', 0o600)
        return { fd: target, close: () => closeSync(target) }
      })
    }
    await run({ gzip, raw, consume, output })
  } finally {
    for (const close of disposers.reverse()) close()
    rmSync(path, { recursive: true, force: true })
  }
}

function changeHeader(buffer, offset, edit) {
  const header = buffer.subarray(offset, offset + archiveBlock)
  edit(header)
  header.fill(32, 148, 156)
  const checksum = header.reduce((sum, value) => sum + value, 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
}

test('strict streaming archive round trips two binary members and validates its CRC over multiple chunks', async () => {
  await sandbox(async ({ gzip, consume, output }) => {
    const actual = await consume(gzip)
    expect(actual).toEqual(manifest)
    expect(sha(readFileSync(join(output, 'main.sqlite')))).toBe(sha(main))
    expect(sha(readFileSync(join(output, 'study.sqlite')))).toBe(sha(study))
  })
})

test('manifest rejects duplicates including decoded keys, extra fields and unknown format versions', () => {
  const good = JSON.stringify(manifest)
  expect(parseManifest(Buffer.from(good))).toEqual(manifest)
  const v2 = { ...manifest, study: { ...manifest.study, schemaVersion: 2 } }
  expect(parseManifest(Buffer.from(JSON.stringify(v2)))).toEqual(v2)
  const v3 = { ...manifest, study: { ...manifest.study, schemaVersion: 3 } }
  expect(parseManifest(Buffer.from(JSON.stringify(v3)))).toEqual(v3)
  expect(() => parseManifest(Buffer.from(JSON.stringify({ ...v3, study: { ...v3.study, schemaVersion: 4 } })))).toThrow(ArchiveDataError)
  for (const bad of [
    good.replace('"formatVersion":1', '"formatVersion":1,"formatVersion":1'),
    good.replace('"formatVersion":1', '"formatVersion":1,"\\u0066ormatVersion":1'),
    good.replace('"formatVersion":1', '"formatVersion":2'),
    good.replace('"main":{', '"main":{"extra":5,'),
    good.replace('"study":{', '"study":{"size":1,'),
    good + '{}'
  ]) {
    expect(() => parseManifest(Buffer.from(bad))).toThrow(ArchiveDataError)
  }
})

test('rejects leftover compressed data even when the first tar payload and its trailer agree', async () => {
  await sandbox(async ({ gzip, consume }) => {
    const injected = Buffer.concat([gzip.subarray(0, -8), deflateRawSync(Buffer.from('tail')), gzip.subarray(-8)])
    await expect(consume(injected)).rejects.toBeInstanceOf(ArchiveDataError)
  })
})

test('rejects concatenated gzip members', async () => {
  await sandbox(async ({ gzip, consume }) => {
    await expect(consume(Buffer.concat([gzip, gzipSync(Buffer.alloc(0))]))).rejects.toBeInstanceOf(ArchiveDataError)
  })
})

for (const [name, mutation] of [
  ['nonzero gzip flags', (gzip) => { gzip[3] = 8 }],
  ['CRC mismatch', (gzip) => { gzip[gzip.length - 8] ^= 1 }],
  ['ISIZE mismatch', (gzip) => { gzip[gzip.length - 4] ^= 1 }]
]) {
  test('rejects ' + name, async () => {
    await sandbox(async ({ gzip, consume }) => {
      mutation(gzip)
      await expect(consume(gzip)).rejects.toBeInstanceOf(ArchiveDataError)
    })
  })
}

for (const [name, mutate] of [
  ['incorrect tar checksum', (raw) => { raw[130] ^= 1 }],
  ['a ustar prefix', (raw) => changeHeader(raw, mainHeaderOffset, (header) => { header[345] = 97 })],
  ['a tar symlink', (raw) => changeHeader(raw, mainHeaderOffset, (header) => { header[156] = 50 })],
  ['a tar hardlink', (raw) => changeHeader(raw, mainHeaderOffset, (header) => { header[156] = 49 })],
  ['a PAX header', (raw) => changeHeader(raw, mainHeaderOffset, (header) => { header[156] = 120 })],
  ['duplicate members', (raw) => changeHeader(raw, mainHeaderOffset, (header) => {
    header.fill(0, 0, 100)
    header.write('manifest.json')
  })],
  ['out of policy sizes before writing a member', (raw) => changeHeader(raw, 0, (header) => {
    header.write('77777777777\0', 124, 12, 'ascii')
  })],
  ['nonzero padding', (raw) => { raw[firstBodyEnd] = 1 }],
  ['data after the tar end', (raw) => Buffer.concat([raw, Buffer.from('unexpected')])],
  ['a truncated tar stream', (raw) => raw.subarray(0, -3)],
  ['a SQLite digest mismatch', (raw) => { raw[mainHeaderOffset + archiveBlock] ^= 1 }]
]) {
  test('rejects ' + name, async () => {
    await sandbox(async ({ raw, consume }) => {
      await expect(consume(gzipSync(mutate(raw) ?? raw))).rejects.toBeInstanceOf(ArchiveDataError)
    })
  })
}

test('compressed quota is enforced before touching the archive or outputs', async () => {
  await expect(readArchive(-1, COMPRESSED_LIMIT + 1, () => {
    throw new Error('opened output')
  })).rejects.toBeInstanceOf(ArchiveDataError)
})

test.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('ordinary Linux UID restores a paired WAL archive, preserving historical cards and excluding old locks', async () => {
  const { openDataRoot, readGeneration } = require('../src/study-platform.cjs')
  const { openStudyStore } = require('../src/study-store.cjs')
  const { runStudyMaintenance } = require('../src/study-maintenance.cjs')
  const sandbox = mkdtempSync(join(tmpdir(), 'abs-study-maintenance-'))
  const root = join(sandbox, 'audiobookshelf')
  const restored = join(sandbox, '.study-restore-one')
  let originalWal
  try {
    mkdirSync(root, { mode: 0o700 })
    for (const name of ['config', 'metadata', 'library', 'backups', 'tmp']) mkdirSync(join(root, name), { mode: 0o700 })
    const originalMain = join(root, 'config', 'absdatabase.sqlite')
    const seed = openSync(originalMain, 'wx', 0o600)
    closeSync(seed)
    const appDb = new Database(originalMain)
    const live = { userId: randomUUID(), userCreatedAt: 100, itemId: randomUUID(), itemCreatedAt: 101 }
    appDb.exec('CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE libraryItems(id TEXT PRIMARY KEY); CREATE TABLE migrationsMeta(key TEXT PRIMARY KEY);')
    appDb.run('INSERT INTO users VALUES (?)', live.userId)
    appDb.run('INSERT INTO libraryItems VALUES (?)', live.itemId)
    appDb.close()
    const originalMainDigest = sha(readFileSync(originalMain))

    const handle = openDataRoot(root)
    const cards = openStudyStore(handle)
    let saved
    try {
      saved = cards.create(live, { question: 'Live question', answer: 'Live answer', position: 7.25 })
    } finally {
      cards.close()
      handle.close()
    }
    const studyPath = join(root, 'config', 'study.sqlite')
    const historical = { id: randomUUID(), userId: randomUUID(), itemId: randomUUID() }
    originalWal = new Database(studyPath)
    originalWal.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;')
    originalWal.run(`INSERT INTO study_cards (id,user_id,user_created_at_ms,item_id,item_created_at_ms,position,question,answer,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?)`, historical.id, historical.userId, 44, historical.itemId, 45, 12.5, 'Historical', 'Historical answer', 200)
    for (const suffix of ['-wal', '-shm']) {
      const path = studyPath + suffix
      if (existsSync(path)) chmodSync(path, 0o600)
    }
    expect(statSync(studyPath + '-wal').size).toBeGreaterThan(32)
    const beforeExport = sha(readFileSync(studyPath))
    const generation = readGeneration(originalMain)
    const integrations = {
      sourceAppVersion: '2.38.0',
      inspectMain(path) {
        const db = new Database(path, { readonly: true })
        try {
          expect(db.query('PRAGMA quick_check').get().quick_check).toBe('ok')
          return { databaseVersion: '2.38.0' }
        } finally {
          db.close()
        }
      }
    }
    const args = ['--root', root, '--archive', 'paired.tar.gz']
    expect(await runStudyMaintenance(['export', ...args], integrations)).toBe(0)
    expect(sha(readFileSync(studyPath))).toBe(beforeExport)
    originalWal.close()
    originalWal = null
    expect(statSync(join(root, 'backups', 'study', 'paired.tar.gz')).mode & 0o777).toBe(0o600)
    expect(await runStudyMaintenance(['export', ...args], integrations)).toBe(65)
    mkdirSync(join(root, 'config', '.study-init'), { mode: 0o700 })
    writeFileSync(join(root, 'config', '.study-init.lock'), 'unused', { mode: 0o600 })
    writeFileSync(join(root, 'library', 'media-placeholder.mp3'), 'local media', { mode: 0o600 })
    writeFileSync(join(root, 'tmp', 'old-runtime-file'), 'transient', { mode: 0o600 })
    expect(await runStudyMaintenance(['restore', ...args, '--destination', '.study-restore-one'], integrations)).toBe(0)
    expect(await runStudyMaintenance(['restore', ...args, '--destination', '.study-restore-one'], integrations)).toBe(65)
    expect(readFileSync(join(restored, 'library', 'media-placeholder.mp3'), 'utf8')).toBe('local media')
    for (const path of ['config/.study-init', 'config/.study-init.lock', 'config/.study-maintenance.lock', 'tmp/old-runtime-file', 'backups/study']) {
      expect(existsSync(join(restored, path))).toBe(false)
    }
    expect(sha(readFileSync(originalMain))).toBe(originalMainDigest)
    expect(readGeneration(originalMain)).toBe(generation)
    expect(readGeneration(join(restored, 'config', 'absdatabase.sqlite'))).toBe(generation)
    const recovered = new Database(join(restored, 'config', 'study.sqlite'), { readonly: true })
    try {
      expect(recovered.query('SELECT question FROM study_cards WHERE id=?').get(saved.id).question).toBe('Live question')
      expect(recovered.query('SELECT answer FROM study_cards WHERE id=?').get(historical.id).answer).toBe('Historical answer')
    } finally {
      recovered.close()
    }
    const newHandle = openDataRoot(restored)
    const newCards = openStudyStore(newHandle)
    try {
      expect(newCards.list(live, 20, null).cards.map((card) => card.id)).toEqual([saved.id])
    } finally {
      newCards.close()
      newHandle.close()
    }
  } finally {
    originalWal?.close()
    rmSync(sandbox, { recursive: true, force: true })
  }
})

const ordinaryLinuxTest = test.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)

function prepareMaintenanceRoot(parent, name, { pair = true } = {}) {
  const { openDataRoot } = require('../src/study-platform.cjs')
  const { openStudyStore } = require('../src/study-store.cjs')
  const root = join(parent, name)
  mkdirSync(root, { mode: 0o700 })
  for (const dir of ['config', 'metadata', 'library', 'backups', 'tmp']) mkdirSync(join(root, dir), { mode: 0o700 })
  const primary = join(root, 'config', 'absdatabase.sqlite')
  const cards = join(root, 'config', 'study.sqlite')
  const library = join(root, 'library', 'fixture.mp3')
  writeFileSync(library, 'isolated synthetic media', { mode: 0o600 })
  writeFileSync(primary, '', { flag: 'wx', mode: 0o600 })
  const db = new Database(primary)
  const scope = { userId: randomUUID(), userCreatedAt: 100, itemId: randomUUID(), itemCreatedAt: 101 }
  try {
    db.exec('CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE libraryItems(id TEXT PRIMARY KEY); CREATE TABLE migrationsMeta(key TEXT PRIMARY KEY);')
    db.run('INSERT INTO users VALUES (?)', scope.userId)
    db.run('INSERT INTO libraryItems VALUES (?)', scope.itemId)
  } finally {
    db.close()
  }
  if (pair) {
    const handle = openDataRoot(root)
    const store = openStudyStore(handle)
    try {
      store.create(scope, { question: 'Question', answer: 'Answer', position: 3 })
    } finally {
      store.close()
      handle.close()
    }
  }
  return { root, primary, cards, library, scope, archiveDir: join(root, 'backups', 'study') }
}

function maintenanceProbe() {
  const { runStudyMaintenance } = require('../src/study-maintenance.cjs')
  const inspected = []
  return {
    inspected,
    run(command, fixture, archiveName, destination) {
      return runStudyMaintenance([
        command, '--root', fixture.root, '--archive', archiveName,
        ...(destination ? ['--destination', destination] : [])
      ], {
        sourceAppVersion: '2.38.0',
        inspectMain(path) {
          const db = new Database(path, { readonly: true })
          try {
            expect(db.query('PRAGMA quick_check').get().quick_check).toBe('ok')
          } finally {
            db.close()
          }
          inspected.push(sha(readFileSync(path)))
          return { databaseVersion: '2.38.0' }
        }
      })
    }
  }
}

function rootFacts(fixture) {
  const { readGeneration } = require('../src/study-platform.cjs')
  return {
    primary: sha(readFileSync(fixture.primary)),
    study: sha(readFileSync(fixture.cards)),
    media: sha(readFileSync(fixture.library)),
    generation: readGeneration(fixture.primary)
  }
}

async function writeArchiveFixture(path, shape, primary, cards) {
  const input = [openSync(primary, 'r'), openSync(cards, 'r')]
  const output = openSync(path, 'wx', 0o600)
  try {
    await writeArchive(output, shape, {
      'main.sqlite': { fd: input[0], size: shape.main.size },
      'study.sqlite': { fd: input[1], size: shape.study.size }
    })
  } finally {
    closeSync(output)
    for (const fd of input) closeSync(fd)
  }
}

ordinaryLinuxTest('v2 paired export restores the saved schedule and original v1 card into a usable sibling root', async () => {
  const { openDataRoot } = require('../src/study-platform.cjs')
  const { checkStudyDatabase, openStudyStore } = require('../src/study-store.cjs')
  const { planSchedule } = require('../src/study-schedule.cjs')
  const parent = mkdtempSync(join(tmpdir(), 'abs-study-schedule-restore-'))
  try {
    const source = prepareMaintenanceRoot(parent, 'audiobookshelf')
    const { scope } = source
    expect(checkStudyDatabase(source.cards).version).toBe(1)
    const { schedule } = planSchedule(
      { startDate: '2028-02-28', endDate: '2028-03-01', minutesPerDay: 1, timeZone: 'UTC' },
      { duration: 130, progress: { currentTime: 15 } }, Date.UTC(2028, 1, 28)
    )
    const handle = openDataRoot(source.root)
    const study = openStudyStore(handle)
    let card
    try {
      const [{ id }] = study.list(scope).cards
      card = study.find(scope, id)
      study.replaceSchedule(scope, schedule)
    } finally {
      study.close()
      handle.close()
    }
    expect(checkStudyDatabase(source.cards).version).toBe(2)
    const original = rootFacts(source)
    const tool = maintenanceProbe()
    const archive = 'schedule.tar.gz'
    const destination = '.study-restore-schedule'
    expect(await tool.run('export', source, archive)).toBe(0)
    expect(await tool.run('restore', source, archive, destination)).toBe(0)
    expect(rootFacts(source)).toEqual(original)

    const restored = join(parent, destination)
    expect(checkStudyDatabase(join(restored, 'config', 'study.sqlite'), { expectedGeneration: original.generation }).version).toBe(2)
    expect(sha(readFileSync(join(restored, 'library', 'fixture.mp3')))).toBe(original.media)
    const reopened = openDataRoot(restored)
    const recovered = openStudyStore(reopened)
    try {
      expect(recovered.getSchedule(scope)).toEqual(schedule)
      expect(recovered.find(scope, card.id)).toEqual(card)
      expect(recovered.getSchedule({ ...scope, userCreatedAt: 500 })).toBeNull()
    } finally {
      recovered.close()
      reopened.close()
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

ordinaryLinuxTest('v3 paired restore keeps review, schedule and card and refuses invalid review archives without publishing', async () => {
  const { openDataRoot } = require('../src/study-platform.cjs')
  const { checkStudyDatabase, openStudyStore } = require('../src/study-store.cjs')
  const { planSchedule } = require('../src/study-schedule.cjs')
  const { newReview } = require('../src/study-review.cjs')
  const parent = mkdtempSync(join(tmpdir(), 'abs-study-review-archive-'))
  try {
    const fixture = prepareMaintenanceRoot(parent, 'audiobookshelf')
    const { scope } = fixture
    const now = Date.UTC(2028, 1, 28)
    const source = { time: 17.25, createdAt: now }
    const { schedule } = planSchedule(
      { startDate: '2028-02-28', endDate: '2028-03-01', minutesPerDay: 1, timeZone: 'UTC' },
      { duration: 130 }, now
    )
    const handle = openDataRoot(fixture.root)
    const store = openStudyStore(handle)
    let card, review
    try {
      const [{ id }] = store.list(scope).cards
      card = store.find(scope, id)
      store.replaceSchedule(scope, schedule)
      store.enqueueReview(scope, source, newReview('UTC', now))
      review = store.advanceReview(scope, source, 'mastered', now)
    } finally {
      store.close()
      handle.close()
    }
    expect(checkStudyDatabase(fixture.cards).version).toBe(3)
    const before = rootFacts(fixture)
    const tool = maintenanceProbe()
    const destination = '.study-restore-review'
    expect(await tool.run('export', fixture, 'review.tar.gz')).toBe(0)
    expect(await tool.run('restore', fixture, 'review.tar.gz', destination)).toBe(0)
    const recovered = openDataRoot(join(parent, destination))
    const reopened = openStudyStore(recovered)
    try {
      expect(reopened.findReview(scope, source)).toEqual(review)
      expect(reopened.find(scope, card.id)).toEqual(card)
      expect(reopened.getSchedule(scope)).toEqual(schedule)
    } finally { reopened.close(); recovered.close() }

    for (const name of ['invalid-date', 'invalid-zone', 'review-overflow', 'review-version-mismatch']) {
      const file = join(parent, name + '.sqlite')
      writeFileSync(file, readFileSync(fixture.cards), { flag:'wx', mode:0o600 })
      const db = new Database(file)
      try {
        if (name === 'invalid-date') db.run('UPDATE study_reviews SET next_review_date=?', '2027-02-29')
        if (name === 'invalid-zone') db.run('UPDATE study_reviews SET time_zone=?', 'Bad/Zone')
        if (name === 'review-overflow') {
          db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200)
            INSERT INTO study_reviews SELECT user_id,user_created_at_ms,item_id,item_created_at_ms,
              bookmark_time,bookmark_created_at_ms+i,time_zone,stage,next_review_date FROM study_reviews CROSS JOIN n`)
          expect(db.query('SELECT count(*) AS size FROM study_reviews').get().size).toBe(201)
        }
      } finally { db.close() }
      const archive = name + '.tar.gz'
      const archivePath = join(fixture.archiveDir, archive)
      const shape = {
        formatVersion:1, pairId:before.generation, canonicalRootSha256:sha(fixture.root), sourceAppVersion:'2.38.0',
        main:member(readFileSync(fixture.primary),'2.38.0'),
        study:member(readFileSync(file), name === 'review-version-mismatch' ? 2 : 3)
      }
      await writeArchiveFixture(archivePath, shape, fixture.primary, file)
      const parentEntries = readdirSync(parent).sort()
      const originalArchiveSha = sha(readFileSync(archivePath))
      const failRoot = '.study-restore-' + name
      expect(await tool.run('restore', fixture, archive, failRoot)).toBe(65)
      expect(existsSync(join(parent, failRoot))).toBe(false)
      expect(readdirSync(parent).sort()).toEqual(parentEntries)
      expect(sha(readFileSync(archivePath))).toBe(originalArchiveSha)
      expect(rootFacts(fixture)).toEqual(before)
    }
  } finally { rmSync(parent, { recursive:true, force:true }) }
})

ordinaryLinuxTest('paired restore rejects a malformed schedule, excess per-user schedules and a mismatched study version', async () => {
  const { openDataRoot } = require('../src/study-platform.cjs')
  const { openStudyStore } = require('../src/study-store.cjs')
  const { planSchedule } = require('../src/study-schedule.cjs')
  const parent = mkdtempSync(join(tmpdir(), 'abs-study-reject-schedules-'))
  try {
    const fixture = prepareMaintenanceRoot(parent, 'audiobookshelf')
    const { schedule } = planSchedule(
      { startDate: '2028-02-28', endDate: '2028-03-01', minutesPerDay: 1, timeZone: 'UTC' },
      { duration: 130 }, Date.UTC(2028, 1, 28)
    )
    const handle = openDataRoot(fixture.root)
    const store = openStudyStore(handle)
    try {
      store.replaceSchedule(fixture.scope, schedule)
    } finally {
      store.close()
      handle.close()
    }
    const before = rootFacts(fixture)
    const tool = maintenanceProbe()
    expect(await tool.run('export', fixture, 'valid.tar.gz')).toBe(0)

    for (const name of ['malformed-plan', 'quota-overflow', 'version-mismatch']) {
      const study = join(parent, name + '.sqlite')
      writeFileSync(study, readFileSync(fixture.cards), { flag: 'wx', mode: 0o600 })
      const db = new Database(study)
      try {
        if (name === 'malformed-plan') db.run('UPDATE study_schedules SET plan=?', '{{')
        if (name === 'quota-overflow') {
          db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
            INSERT INTO study_schedules
            SELECT user_id, user_created_at_ms, 'extra-schedule-' || i, item_created_at_ms, plan
            FROM study_schedules CROSS JOIN n WHERE item_id = ?`, fixture.scope.itemId)
          expect(db.query('SELECT count(*) AS size FROM study_schedules').get().size).toBe(2001)
        }
        expect(db.query('PRAGMA user_version').get().user_version).toBe(2)
      } finally { db.close() }

      const archiveName = name + '.tar.gz'
      const archivePath = join(fixture.archiveDir, archiveName)
      const shape = {
        formatVersion: 1, pairId: before.generation, canonicalRootSha256: sha(fixture.root), sourceAppVersion: '2.38.0',
        main: member(readFileSync(fixture.primary), '2.38.0'),
        study: member(readFileSync(study), name === 'version-mismatch' ? 1 : 2)
      }
      await writeArchiveFixture(archivePath, shape, fixture.primary, study)
      const archiveDigest = sha(readFileSync(archivePath))
      const parentEntries = readdirSync(parent).sort()
      const destination = '.study-restore-reject-' + name
      expect(await tool.run('restore', fixture, archiveName, destination)).toBe(65)
      expect(existsSync(join(parent, destination))).toBe(false)
      expect(readdirSync(parent).sort()).toEqual(parentEntries)
      expect(rootFacts(fixture)).toEqual(before)
      expect(sha(readFileSync(archivePath))).toBe(archiveDigest)
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

ordinaryLinuxTest('offline restore rejects paired archives with an additional primary SQLite trigger or view', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'abs-study-reject-schema-'))
  try {
    const fixture = prepareMaintenanceRoot(parent, 'audiobookshelf')
    const tool = maintenanceProbe()
    expect(await tool.run('export', fixture, 'valid.tar.gz')).toBe(0)
    expect(await tool.run('restore', fixture, 'valid.tar.gz', '.study-restore-valid')).toBe(0)
    const before = rootFacts(fixture)
    for (const [name, declaration] of [
      ['trigger', 'CREATE TRIGGER unexpected AFTER INSERT ON users BEGIN SELECT 1; END;'],
      ['view', 'CREATE VIEW unexpected AS SELECT id FROM users;']
    ]) {
      const tampered = join(parent, name + '.sqlite')
      writeFileSync(tampered, readFileSync(fixture.primary), { flag: 'wx', mode: 0o600 })
      const db = new Database(tampered)
      try {
        db.exec(declaration)
      } finally {
        db.close()
      }
      const bytes = readFileSync(tampered)
      const shape = {
        formatVersion: 1, pairId: before.generation, canonicalRootSha256: sha(fixture.root), sourceAppVersion: '2.38.0',
        main: member(bytes, '2.38.0'), study: member(readFileSync(fixture.cards), 1)
      }
      const archive = join(fixture.archiveDir, name + '.tar.gz')
      await writeArchiveFixture(archive, shape, tampered, fixture.cards)
      const archiveDigest = sha(readFileSync(archive))
      const parentEntries = readdirSync(parent).sort()
      const inspections = tool.inspected.length
      const destination = '.study-restore-reject-' + name
      expect(await tool.run('restore', fixture, name + '.tar.gz', destination)).toBe(65)
      expect(tool.inspected.slice(inspections)).toContain(sha(bytes))
      expect(existsSync(join(parent, destination))).toBe(false)
      expect(readdirSync(parent).sort()).toEqual(parentEntries)
      expect(rootFacts(fixture)).toEqual(before)
      expect(sha(readFileSync(archive))).toBe(archiveDigest)
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

ordinaryLinuxTest('offline restore rejects a valid paired archive bound to a different data root', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'abs-study-reject-other-root-'))
  try {
    const source = prepareMaintenanceRoot(parent, 'source')
    const target = prepareMaintenanceRoot(parent, 'target')
    const tool = maintenanceProbe()
    expect(await tool.run('export', source, 'own.tar.gz')).toBe(0)
    expect(await tool.run('export', target, 'own.tar.gz')).toBe(0)
    expect(await tool.run('restore', source, 'own.tar.gz', '.study-restore-source')).toBe(0)
    expect(await tool.run('restore', target, 'own.tar.gz', '.study-restore-target')).toBe(0)
    const valid = readFileSync(join(source.archiveDir, 'own.tar.gz'))
    const moved = join(target.archiveDir, 'foreign.tar.gz')
    writeFileSync(moved, valid, { flag: 'wx', mode: 0o600 })
    const sourceBefore = rootFacts(source)
    const targetBefore = rootFacts(target)
    const parentEntries = readdirSync(parent).sort()
    const inspections = tool.inspected.length
    expect(await tool.run('restore', target, 'foreign.tar.gz', '.study-restore-reject-cross-root')).toBe(65)
    expect(tool.inspected).toHaveLength(inspections)
    expect(existsSync(join(parent, '.study-restore-reject-cross-root'))).toBe(false)
    expect(readdirSync(parent).sort()).toEqual(parentEntries)
    expect(rootFacts(source)).toEqual(sourceBefore)
    expect(rootFacts(target)).toEqual(targetBefore)
    expect(readFileSync(moved)).toEqual(valid)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

ordinaryLinuxTest('offline export refuses uninitialized and mismatched study roots without publishing', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'abs-study-reject-unpaired-'))
  try {
    const empty = prepareMaintenanceRoot(parent, 'empty', { pair: false })
    const mismatch = prepareMaintenanceRoot(parent, 'mismatch')
    const tool = maintenanceProbe()
    const replacement = join(parent, 'unmarked.sqlite')
    const originalEmpty = readFileSync(empty.primary)
    writeFileSync(replacement, readFileSync(mismatch.primary), { flag: 'wx', mode: 0o600 })
    renameSync(replacement, mismatch.primary)
    const mismatchBefore = rootFacts(mismatch)
    expect(mismatchBefore.generation).toBeNull()
    expect(await tool.run('export', empty, 'refused.tar.gz')).not.toBe(0)
    expect(await tool.run('export', mismatch, 'refused.tar.gz')).not.toBe(0)
    expect(existsSync(join(empty.archiveDir, 'refused.tar.gz'))).toBe(false)
    expect(existsSync(join(mismatch.archiveDir, 'refused.tar.gz'))).toBe(false)
    expect(readFileSync(empty.primary)).toEqual(originalEmpty)
    expect(rootFacts(mismatch)).toEqual(mismatchBefore)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})
