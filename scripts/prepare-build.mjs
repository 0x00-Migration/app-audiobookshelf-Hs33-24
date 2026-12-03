import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('../', import.meta.url))
const version = '24.22.3'
const npmVersion = '11.19.1'
const hashes = {
  'darwin-arm64': 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
  'darwin-x64': '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
  'linux-arm64': '261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8',
  'linux-x64': '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2'
}

function exactVersion(tool, expected, env) {
  const result = spawnSync(tool, ['--version'], { env, encoding: 'utf8', cwd: project })
  return result.status === 0 && result.stdout.trim() === expected
}

function run(command, args, env) {
  const result = spawnSync(command, args, { cwd: project, env, stdio: 'inherit' })
  if (result.error || result.status !== 0) {
    throw new Error(`Build command ${args[0]} failed (${result.status ?? result.signal ?? 'could not start'}).`)
  }
}

async function toolchain(directory) {
  if (exactVersion('node', 'v' + version, process.env) && exactVersion('npm', npmVersion, process.env)) {
    return process.env
  }
  const target = `${process.platform}-${process.arch}`
  if (!hashes[target]) throw new Error(`Install Node ${version} and npm ${npmVersion} on this build host.`)
  const name = `node-v${version}-${target}`
  const response = await fetch(`https://nodejs.org/dist/v${version}/${name}.tar.gz`, {
    redirect: 'error', signal: AbortSignal.timeout(180000)
  })
  if (!response.ok) throw new Error(`Node download failed with HTTP ${response.status}.`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== hashes[target]) {
    throw new Error('Node build tool checksum mismatch.')
  }
  const archive = join(directory, 'node.tar.gz')
  writeFileSync(archive, bytes, { flag: 'wx', mode: 0o600 })
  run('tar', ['-xzf', archive, '-C', directory], process.env)
  const env = { ...process.env, PATH: join(directory, name, 'bin') + delimiter + process.env.PATH }
  if (!exactVersion('node', 'v' + version, env) || !exactVersion('npm', npmVersion, env)) {
    throw new Error('Extracted Node/npm failed the version check.')
  }
  return env
}

const temporary = mkdtempSync(join(tmpdir(), 'abs-build-node-'))
try {
  const env = await toolchain(temporary)
  run('node', ['scripts/build-client.mjs'], env)
  run(process.execPath, ['scripts/build-server.mjs'], env)
  run('node', ['scripts/prepare-media.mjs', join(project, '.dopame-build/client/media-tools')], env)
  for (const file of ['LICENSE', 'NOTICE.txt']) {
    copyFileSync(join(project, file), join(project, '.dopame-build/client', file))
  }
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
