const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { createGzip, createInflateRaw } = require('node:zlib')

const BLOCK = 512
const MiB = 1024 ** 2
const LIMITS = Object.freeze({ 'manifest.json': 64 * 1024, 'main.sqlite': 4096 * MiB, 'study.sqlite': 512 * MiB })
const TOTAL = Object.values(LIMITS).reduce((sum, value) => sum + value, 0) + 8 * BLOCK
const COMPRESSED_LIMIT = TOTAL + 16 * MiB
const GZIP_HEADER_BYTES = 10
const TRAILER_BYTES = 8
const USTAR = Buffer.from('ustar\x0000')
const ZERO_BLOCK = Buffer.alloc(BLOCK)
const CHUNK_SIZE = 128 * 1024

class ArchiveDataError extends Error {
  constructor() {
    super('Invalid study archive')
    this.code = 'STUDY_ARCHIVE_INVALID'
  }
}

function requireArchive(condition) {
  if (!condition) throw new ArchiveDataError()
}

function allZero(buffer) {
  return buffer.every((value) => value === 0)
}

function readAt(fd, size, offset) {
  const buffer = Buffer.alloc(size)
  for (let at = 0; at < size;) {
    const got = fs.readSync(fd, buffer, at, size - at, offset + at)
    requireArchive(got > 0)
    at += got
  }
  return buffer
}

function writeAll(fd, bytes) {
  for (let at = 0; at < bytes.length;) {
    const wrote = fs.writeSync(fd, bytes, at, bytes.length - at)
    if (wrote < 1) throw new Error('Study archive write failed')
    at += wrote
  }
}

function tarChecksum(block) {
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : block[i]
  return sum
}

function writeOctal(block, offset, size, number) {
  block.write(number.toString(8).padStart(size - 1, '0'), offset, size - 1, 'ascii')
}

function createHeader(name, size) {
  requireArchive(Object.hasOwn(LIMITS, name) && Number.isSafeInteger(size) && size > 0 && size <= LIMITS[name])
  const block = Buffer.alloc(BLOCK)
  block.write(name, 0)
  writeOctal(block, 100, 8, 0o600)
  writeOctal(block, 108, 8, 0)
  writeOctal(block, 116, 8, 0)
  writeOctal(block, 124, 12, size)
  writeOctal(block, 136, 12, 0)
  block[156] = 48
  USTAR.copy(block, 257)
  writeOctal(block, 329, 8, 0)
  writeOctal(block, 337, 8, 0)
  block.write(tarChecksum(block).toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return block
}

function parseHeader(block) {
  const end = block.indexOf(0)
  requireArchive(end > 0 && end < 100 && allZero(block.subarray(end, 100)))
  const name = block.subarray(0, end).toString('utf8')
  requireArchive(Object.hasOwn(LIMITS, name))
  requireArchive(block[156] === 0 || block[156] === 48)
  requireArchive(allZero(block.subarray(157, 257)) && block.subarray(257, 265).equals(USTAR))
  // Neither a link target nor a ustar prefix may override the fixed name.
  requireArchive(allZero(block.subarray(345, 512)))
  const checksum = block.subarray(148, 156).toString('latin1')
  requireArchive(/^[0-7]{6}\x00 $/.test(checksum) && Number.parseInt(checksum, 8) === tarChecksum(block))
  const sizeField = block.subarray(124, 136).toString('latin1')
  requireArchive(/^[0-7]{11}\x00$/.test(sizeField))
  const size = Number.parseInt(sizeField, 8)
  requireArchive(size > 0 && size <= LIMITS[name])
  return { name, size }
}

function paddingFor(size) {
  return (BLOCK - size % BLOCK) % BLOCK
}

// Only our manifest's value types are accepted. In particular, detecting keys
// after decoding JSON escapes prevents silently accepting duplicate names.
function parseManifest(bytes) {
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new ArchiveDataError()
  }
  const token = /[ \t\r\n]*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|(?:0|[1-9][0-9]*)|[{}:,])/y
  let position = 0
  let lookahead
  function next() {
    if (lookahead !== undefined) return lookahead
    token.lastIndex = position
    const match = token.exec(text)
    requireArchive(match !== null)
    position = token.lastIndex
    lookahead = match[1]
    return lookahead
  }
  function pop() {
    const value = next()
    lookahead = undefined
    return value
  }
  function object(depth) {
    requireArchive(depth <= 2 && pop() === '{')
    const result = Object.create(null)
    if (next() === '}') {
      pop()
      return result
    }
    for (;;) {
      const key = pop()
      requireArchive(key.startsWith('"'))
      const name = JSON.parse(key)
      requireArchive(!Object.hasOwn(result, name) && pop() === ':')
      const value = next()
      if (value === '{') result[name] = object(depth + 1)
      else if (value.startsWith('"')) result[name] = JSON.parse(pop())
      else {
        requireArchive(/^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value)))
        result[name] = Number(pop())
      }
      const separator = pop()
      if (separator === '}') return result
      requireArchive(separator === ',')
    }
  }
  const manifest = object(1)
  requireArchive(/^[ \r\n\t]*$/.test(text.slice(position)))
  function keys(value, expected) {
    return value && typeof value === 'object' &&
      Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key))
  }
  const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  const isVersion = (value) => typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value)
  requireArchive(keys(manifest, ['formatVersion', 'pairId', 'canonicalRootSha256', 'sourceAppVersion', 'main', 'study']))
  requireArchive(manifest.formatVersion === 1 && typeof manifest.pairId === 'string' && /^[a-f0-9]{32}$/.test(manifest.pairId))
  requireArchive(isDigest(manifest.canonicalRootSha256) && isVersion(manifest.sourceAppVersion))
  for (const name of ['main', 'study']) {
    const member = manifest[name]
    requireArchive(keys(member, ['size', 'sha256', 'schemaVersion']))
    requireArchive(Number.isSafeInteger(member.size) && member.size > 0 && member.size <= LIMITS[name + '.sqlite'])
    requireArchive(isDigest(member.sha256))
  }
  requireArchive(isVersion(manifest.main.schemaVersion) && [1, 2, 3].includes(manifest.study.schemaVersion))
  return manifest
}

async function* tarStream(manifest, records) {
  const bytes = Buffer.from(JSON.stringify(manifest) + '\n')
  parseManifest(bytes)
  yield createHeader('manifest.json', bytes.length)
  yield bytes
  yield ZERO_BLOCK.subarray(0, paddingFor(bytes.length))
  for (const [name, record] of Object.entries(records)) {
    yield createHeader(name, record.size)
    for (let offset = 0; offset < record.size;) {
      const chunk = readAt(record.fd, Math.min(64 * 1024, record.size - offset), offset)
      yield chunk
      offset += chunk.length
    }
    yield ZERO_BLOCK.subarray(0, paddingFor(record.size))
  }
  yield ZERO_BLOCK
  yield ZERO_BLOCK
}

async function writeArchive(fd, manifest, records) {
  let written = 0
  await pipeline(Readable.from(tarStream(manifest, records)), createGzip(), async (source) => {
    for await (const bytes of source) {
      written += bytes.length
      requireArchive(written <= COMPRESSED_LIMIT)
      writeAll(fd, bytes)
    }
  })
  fs.fsyncSync(fd)
}

class TarReader {
  constructor(source) {
    this.source = source[Symbol.asyncIterator]()
    this.buffer = Buffer.alloc(0)
    this.bytes = 0
    this.crc = 0
  }

  async readChunk(max) {
    while (!this.buffer.length) {
      const result = await this.source.next()
      if (result.done) return null
      this.buffer = result.value
      this.bytes += this.buffer.length
      requireArchive(this.bytes <= TOTAL)
      this.crc = Bun.hash.crc32(this.buffer, this.crc)
    }
    const chunk = this.buffer.subarray(0, max)
    this.buffer = this.buffer.subarray(chunk.length)
    return chunk
  }

  async exact(size) {
    const output = Buffer.alloc(size)
    for (let offset = 0; offset < size;) {
      const chunk = await this.readChunk(size - offset)
      requireArchive(chunk !== null)
      chunk.copy(output, offset)
      offset += chunk.length
    }
    return output
  }
}

async function extractMembers(reader, createMember) {
  const records = Object.create(null)
  let manifest
  for (let count = 0; count < 3; count++) {
    const { name, size } = parseHeader(await reader.exact(BLOCK))
    requireArchive(!Object.hasOwn(records, name))
    const hash = createHash('sha256')
    if (name === 'manifest.json') {
      const bytes = await reader.exact(size)
      manifest = parseManifest(bytes)
      hash.update(bytes)
    } else {
      const member = createMember(name, size)
      try {
        for (let left = size; left > 0;) {
          const chunk = await reader.readChunk(left)
          requireArchive(chunk !== null)
          hash.update(chunk)
          writeAll(member.fd, chunk)
          left -= chunk.length
        }
        fs.fsyncSync(member.fd)
      } finally {
        member.close()
      }
    }
    records[name] = { size, sha256: hash.digest('hex') }
    requireArchive(allZero(await reader.exact(paddingFor(size))))
  }
  requireArchive(allZero(await reader.exact(BLOCK * 2)))
  requireArchive(await reader.readChunk(1) === null)
  requireArchive(manifest)
  for (const name of ['main', 'study']) {
    const observed = records[name + '.sqlite']
    requireArchive(observed && observed.size === manifest[name].size && observed.sha256 === manifest[name].sha256)
  }
  return manifest
}

async function readArchive(fd, count, createMember) {
  requireArchive(Number.isSafeInteger(count) && count > GZIP_HEADER_BYTES + TRAILER_BYTES && count <= COMPRESSED_LIMIT)
  const header = readAt(fd, GZIP_HEADER_BYTES, 0)
  requireArchive(header[0] === 0x1f && header[1] === 0x8b && header[2] === 8 && header[3] === 0)
  const trailer = readAt(fd, TRAILER_BYTES, count - TRAILER_BYTES)
  const inflater = createInflateRaw()
  // Own positional reads explicitly. Bun can close a borrowed read-stream
  // descriptor on pipeline cancellation even when autoClose is disabled.
  const input = Readable.from((function* () {
    for (let offset = GZIP_HEADER_BYTES; offset < count - TRAILER_BYTES;) {
      const chunk = readAt(fd, Math.min(CHUNK_SIZE, count - TRAILER_BYTES - offset), offset)
      yield chunk
      offset += chunk.length
    }
  })(), { objectMode: false })
  let manifest
  try {
    await pipeline(input, inflater, async (source) => {
      const reader = new TarReader(source)
      manifest = await extractMembers(reader, createMember)
      requireArchive(reader.bytes % 2 ** 32 === trailer.readUInt32LE(4) && reader.crc === trailer.readUInt32LE(0))
    })
  } catch (error) {
    if (typeof error.code === 'string' && error.code.startsWith('Z_')) throw new ArchiveDataError()
    throw error
  }
  requireArchive(inflater.bytesWritten === count - GZIP_HEADER_BYTES - TRAILER_BYTES)
  return manifest
}

module.exports = { ArchiveDataError, LIMITS, COMPRESSED_LIMIT, parseManifest, readArchive, writeArchive }
