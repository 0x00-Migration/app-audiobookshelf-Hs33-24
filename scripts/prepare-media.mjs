import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const vendor = fileURLToPath(new URL('../vendor/ffmpeg/', import.meta.url))
const names = ['ffmpeg', 'ffprobe']
const notices = ['NOTICE.txt', 'COPYING.LGPLv2.1', 'zlib-LICENSE', 'musl-COPYRIGHT', 'zig-LICENSE']
const maxBytes = 32 * 1024 * 1024

function readRegular(path, limit) {
  const info = lstatSync(path)
  if (!info.isFile() || info.size > limit) throw new Error('Invalid media input file.')
  return readFileSync(path)
}

function verify(data, metadata, label) {
  if (metadata?.size !== data.length || metadata.sha256 !== createHash('sha256').update(data).digest('hex')) {
    throw new Error(`Media checksum mismatch for ${label}.`)
  }
}

function isStaticX64(data) {
  if (data.length < 64 || !data.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]))) return false
  if (data.readUInt16LE(16) !== 2 || data.readUInt16LE(18) !== 62) return false
  const table = data.readBigUInt64LE(32)
  const width = data.readUInt16LE(54)
  const count = data.readUInt16LE(56)
  if (table < 64n || width !== 56 || count < 1 || table + BigInt(width * count) > BigInt(data.length)) return false
  let loads = 0
  for (let i = 0; i < count; i++) {
    const type = data.readUInt32LE(Number(table) + i * width)
    if (type === 3 || type === 2) return false
    if (type === 1) loads++
  }
  return loads > 0
}

function prepare(output) {
  const manifest = JSON.parse(readRegular(join(vendor, 'manifest.json'), 64 * 1024))
  if (manifest.target !== 'linux-x86_64' || manifest.format !== 1) {
    throw new Error('Unexpected media manifest format or target.')
  }
  const files = names.map(name => {
    const compressed = readRegular(join(vendor, name + '.gz'), maxBytes)
    verify(compressed, manifest.tools?.[name]?.gzip, name + '.gz')
    const executable = manifest.tools[name].executable
    if (!Number.isSafeInteger(executable?.size) || executable.size < 64 || executable.size > maxBytes) {
      throw new Error(`Invalid media executable size for ${name}.`)
    }
    const data = gunzipSync(compressed, { maxOutputLength: executable.size })
    verify(data, executable, name)
    if (!isStaticX64(data)) throw new Error(`Media executable ${name} must be a static Linux x86_64 ELF.`)
    return { name, data, mode: 0o755 }
  })
  for (const name of notices) {
    const data = readRegular(join(vendor, name), 128 * 1024)
    verify(data, manifest.notices?.[name], name)
    files.push({ name, data, mode: 0o644 })
  }

  mkdirSync(output, { recursive: true })
  if (!lstatSync(output).isDirectory()) throw new Error('Media destination must be a regular directory.')
  const stage = mkdtempSync(join(output, '.prepare-'))
  try {
    for (const { name, data, mode } of files) {
      const path = join(stage, name)
      writeFileSync(path, data, { flag: 'wx' })
      chmodSync(path, mode)
    }
    for (const { name } of files) renameSync(join(stage, name), join(output, name))
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (process.argv.length !== 3 || process.argv[2] === '') {
  process.stderr.write('Usage: node scripts/prepare-media.mjs OUTPUT_DIRECTORY\n')
  process.exitCode = 2
} else {
  prepare(resolve(process.argv[2]))
}
