'use strict'

// Ordering metadata only. The caller writes the playback position to the
// existing mediaProgresses record using the same Sequelize transaction.
const { QueryTypes, Transaction } = require('sequelize')
const table = 'dopamePlaybackOrder'
const schema = `CREATE TABLE IF NOT EXISTS ${table} (
  userId TEXT NOT NULL, itemId TEXT NOT NULL,
  epoch INTEGER NOT NULL, revision INTEGER NOT NULL,
  sessionId TEXT, sequence INTEGER NOT NULL,
  PRIMARY KEY (userId, itemId)
)`

function identity(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
}
function sequence(value) {
  return Number.isSafeInteger(value) && value > 0
}
const initial = Object.freeze({ epoch: 0, revision: 0, sessionId: null, sequence: 0 })

async function initializeProgressOrder(database, transaction) {
  await database.query(schema, { transaction })
}

async function readProgressOrder(database, key, transaction) {
  const [row] = await database.query(
    `SELECT epoch, revision, sessionId, sequence FROM ${table} WHERE userId = :userId AND itemId = :itemId`,
    { replacements: key, transaction, type: QueryTypes.SELECT }
  )
  return row || initial
}

async function readUserProgressOrder(database, userId, transaction) {
  return database.query(
    `SELECT ordering.itemId, ordering.revision,
      COALESCE(bookItem.id, podcastItem.id) AS libraryItemId, episode.id AS episodeId
    FROM ${table} AS ordering
    LEFT JOIN libraryItems AS bookItem ON bookItem.mediaId = ordering.itemId AND bookItem.mediaType = 'book'
    LEFT JOIN podcastEpisodes AS episode ON episode.id = ordering.itemId
    LEFT JOIN libraryItems AS podcastItem ON podcastItem.mediaId = episode.podcastId AND podcastItem.mediaType = 'podcast'
    WHERE ordering.userId = :userId`,
    { replacements: { userId }, transaction, type: QueryTypes.SELECT }
  )
}

function transition(old, event, hasProgress) {
  const { kind, sessionId, epoch, seq, revision } = event
  switch (kind) {
    case 'open':
      if (!identity(sessionId)) return null
      if (old.sessionId === sessionId) return old
      return { ...old, epoch: old.epoch + 1, sessionId, sequence: 0 }
    case 'revoke':
      if (!identity(sessionId) || old.sessionId !== sessionId || old.epoch !== epoch) return null
      return { ...old, epoch: old.epoch + 1, sessionId: null, sequence: 0 }
    case 'sync':
    case 'close':
      if (!identity(sessionId) || old.sessionId !== sessionId || !sequence(epoch) || old.epoch !== epoch || !sequence(seq)) return null
      if (seq === old.sequence) return kind === 'sync' ? old : null
      if (seq < old.sequence) return null
      return { ...old, revision: old.revision + 1, sessionId: kind === 'close' ? null : sessionId, sequence: seq }
    case 'import':
      if (!(revision === old.revision || (revision === undefined && old.revision === 0 && old.epoch === 0 && !hasProgress))) return null
      return { ...old, epoch: old.epoch + 1, revision: old.revision + 1, sessionId: null, sequence: 0 }
    case 'replace':
    case 'delete':
      if (!Number.isSafeInteger(revision) || revision < 0 || revision !== old.revision) return null
      return { ...old, epoch: old.epoch + 1, revision: old.revision + 1, sessionId: null, sequence: 0 }
    default:
      return null
  }
}

async function withProgressOrder(database, key, event, writeProgress, readHasProgress, beforeTransition) {
  if (!identity(key.userId) || !identity(key.itemId)) throw new TypeError('Expected a valid progress identity')
  const { userId, itemId } = key
  if (!['open', 'revoke'].includes(event.kind) && typeof writeProgress !== 'function') throw new TypeError('A progress write callback is required')
  return database.transaction({ type: Transaction.TYPES.IMMEDIATE }, async transaction => {
    const options = { replacements: { userId, itemId }, transaction }
    const old = await readProgressOrder(database, { userId, itemId }, transaction)
    if (beforeTransition) {
      const skip = await beforeTransition(transaction)
      if (skip) return { applied: false, reason: skip, epoch: old.epoch, revision: old.revision }
    }
    // Older databases may already have progress but no ordering metadata.
    // Without a transactional existence reader, fail closed for old imports.
    const hasProgress = event.kind === 'import' && event.revision === undefined
      ? typeof readHasProgress !== 'function' || await readHasProgress(transaction)
      : false
    const next = transition(old, event, hasProgress)
    if (next === null) return { applied: false, reason: 'stale-or-invalid', epoch: old.epoch, revision: old.revision }
    if (next === old) return { applied: false, reason: 'duplicate', epoch: old.epoch, revision: old.revision }
    if (!Number.isSafeInteger(next.epoch) || !Number.isSafeInteger(next.revision)) throw new RangeError('Progress version exhausted')
    const value = writeProgress ? await writeProgress(transaction) : undefined
    await database.query(`INSERT INTO ${table} (userId, itemId, epoch, revision, sessionId, sequence)
      VALUES (:userId, :itemId, :epoch, :revision, :sessionId, :sequence)
      ON CONFLICT (userId, itemId) DO UPDATE SET epoch = excluded.epoch, revision = excluded.revision,
        sessionId = excluded.sessionId, sequence = excluded.sequence`,
    { ...options, replacements: { userId, itemId, ...next } })
    return { applied: true, epoch: next.epoch, revision: next.revision, value }
  })
}
module.exports = { initializeProgressOrder, readProgressOrder, readUserProgressOrder, withProgressOrder }
