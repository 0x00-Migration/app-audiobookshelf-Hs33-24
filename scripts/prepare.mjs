import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const lockName = 'upstream.lock.json'
const lockHash = 'a006de57a70901350b10bdbd740834b7c4b165e145bff5ab40c8098cc70f8cfd'

class VerificationError extends Error {}

function readFile(path, name, expectedMode) {
  const initial = lstatSync(path)
  if (!initial.isFile()) throw new VerificationError(`${name}: expected a regular file`)

  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || initial.dev !== opened.dev || initial.ino !== opened.ino) {
      throw new VerificationError(`${name}: file changed during verification`)
    }
    const gitMode = opened.mode & 0o100 ? '100755' : '100644'
    if (expectedMode && gitMode !== expectedMode) {
      throw new VerificationError(`${name}: expected Git mode ${expectedMode}, found ${gitMode}`)
    }
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function verifyFile(path, name, [mode, expectedHash]) {
  if (sha256(readFile(path, name, mode)) !== expectedHash) {
    throw new VerificationError(`${name}: SHA-256 differs from upstream.lock.json`)
  }
}

function verifySnapshot() {
  const lockBytes = readFile(join(projectRoot, lockName), lockName, '100644')
  if (sha256(lockBytes) !== lockHash) {
    throw new VerificationError('upstream.lock.json: SHA-256 differs from the pinned lock')
  }
  const lock = JSON.parse(lockBytes)
  const entries = new Map(Object.entries(lock.files))
  if (!entries.size || entries.size !== lock.fileCount) {
    throw new VerificationError('upstream file count differs from lock')
  }

  const directories = new Set([''])
  for (const [path, record] of entries) {
    const parts = path.split('/')
    if (parts.some((part) => !part || ['.', '..', '.git'].includes(part) || /[\\\0]/.test(part))) {
      throw new VerificationError('invalid upstream path in lock')
    }
    if (!Array.isArray(record) || record.length !== 2 ||
      !['100644', '100755'].includes(record[0]) || !/^[a-f0-9]{64}$/.test(record[1])) {
      throw new VerificationError('invalid upstream file record in lock')
    }
    for (let depth = 1; depth < parts.length; depth += 1) {
      directories.add(parts.slice(0, depth).join('/'))
    }
  }

  const upstreamRoot = join(projectRoot, 'upstream')
  const remaining = new Set(entries.keys())

  function checkDirectory(path, relativePath) {
    const name = relativePath ? `upstream/${relativePath}` : 'upstream'
    if (!lstatSync(path).isDirectory()) throw new VerificationError(`${name}: expected a directory`)
    for (const child of readdirSync(path)) {
      const key = relativePath ? `${relativePath}/${child}` : child
      const childPath = join(path, child)
      if (remaining.delete(key)) verifyFile(childPath, `upstream/${key}`, entries.get(key))
      else if (directories.has(key)) checkDirectory(childPath, key)
      else throw new VerificationError('upstream: unexpected entry')
    }
  }

  checkDirectory(upstreamRoot, '')
  if (remaining.size) throw new VerificationError(`upstream/${remaining.values().next().value}: missing file`)

  const assets = join(projectRoot, 'assets')
  if (!lstatSync(assets).isDirectory()) throw new VerificationError('assets: expected a directory')
  const publicFiles = readdirSync(assets)
  if (publicFiles.length !== 1 || publicFiles[0] !== 'audiobookshelf.svg') {
    throw new VerificationError('assets: expected only audiobookshelf.svg')
  }
  verifyFile(join(projectRoot, 'LICENSE'), 'LICENSE', entries.get('LICENSE'))
  verifyFile(join(assets, 'audiobookshelf.svg'), 'assets/audiobookshelf.svg', entries.get('client/static/icon.svg'))
  console.log(`Verified ${entries.size} Audiobookshelf files at ${lock.tag} (${lock.commit}), license and icon.`)
}

try {
  verifySnapshot()
} catch (error) {
  const message = error instanceof VerificationError ? error.message : 'could not read or verify a required file or directory'
  console.error(`Audiobookshelf prepare: ${message}`)
  process.exitCode = 1
}
