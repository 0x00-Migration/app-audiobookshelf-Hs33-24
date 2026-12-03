import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const patches = {
  connection: 'server/Database.js',
  migrations: 'server/managers/MigrationManager.js',
  backups: 'server/managers/BackupManager.js'
}

function applyPatches(stagedUpstream, patchPaths) {
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(realpathSync(stagedUpstream)) }
  for (const flags of [['--check'], []]) {
    const result = spawnSync('git', ['apply', '--no-index', ...flags, ...patchPaths], { cwd: stagedUpstream, env, encoding: 'utf8' })
    if (result.error || result.status !== 0) {
      throw new Error(`Could not apply the pinned database patches\n${result.stderr || ''}`, { cause: result.error })
    }
  }
}

export function prepareDatabase({ stagedUpstream, dialectModule }) {
  if (!isAbsolute(stagedUpstream) || !lstatSync(stagedUpstream).isDirectory()) throw new Error('Expected a staged upstream directory')
  if (realpathSync(stagedUpstream) === realpathSync(join(root, 'upstream'))) throw new Error('Database preparation requires an isolated staging directory')

  const snapshot = JSON.parse(readFileSync(join(root, 'upstream.lock.json'), 'utf8'))
  const migrations = Object.keys(snapshot.files)
    .filter((file) => /^server\/migrations\/v\d+\.\d+\.\d+-[a-z0-9-]+\.js$/.test(file))
    .sort()
  if (!migrations.length) throw new Error('Upstream lock did not include any known migration scripts')

  for (const relativePath of [...Object.values(patches), ...migrations]) {
    const file = join(stagedUpstream, relativePath)
    if (!lstatSync(file).isFile()) throw new Error(`Expected regular staged source: ${relativePath}`)
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex')
    if (hash !== snapshot.files[relativePath]?.[1]) throw new Error(`Staged database source differs from pinned upstream: ${relativePath}`)
  }

  // Keep the original lock installation intact. The staged SQLite dialect requires explicit injection.
  if (!isAbsolute(dialectModule)) throw new Error('Expected the pinned Sequelize SQLite dialect path')
  const installedSequelize = dirname(dirname(dirname(dirname(dialectModule))))
  const dialectFile = 'lib/dialects/sqlite/connection-manager.js'
  const installedVersion = JSON.parse(readFileSync(join(installedSequelize, 'package.json'), 'utf8')).version
  if (installedVersion !== '6.35.2' || dialectModule !== join(installedSequelize, dialectFile)) {
    throw new Error('Expected the SQLite connection manager from Sequelize 6.35.2')
  }
  const connectionManager = readFileSync(dialectModule, 'utf8')
  const defaultDialect = 'this.lib = this._loadDialectModule("sqlite3");'
  if (connectionManager.split(defaultDialect).length !== 2) throw new Error('Unexpected Sequelize SQLite default dialect')

  applyPatches(stagedUpstream, Object.keys(patches).map((name) => join(root, 'patches', `database-${name}.patch`)))
  copyFileSync(join(root, 'src', 'sqlite-compat.cjs'), join(stagedUpstream, 'server', 'sqlite-compat.cjs'))

  const registryEntries = migrations.map((file) => {
    const name = file.split('/').at(-1)
    const literal = JSON.stringify(name)
    return `  { name: ${literal}, ...require(${JSON.stringify(`./${name}`)}) }`
  })
  writeFileSync(join(stagedUpstream, 'server', 'migrations', 'registry.cjs'), `module.exports = [\n${registryEntries.join(',\n')}\n]\n`, { flag: 'wx' })

  const stagedSequelize = join(stagedUpstream, 'node_modules', 'sequelize')
  mkdirSync(dirname(stagedSequelize), { recursive: true })
  cpSync(installedSequelize, stagedSequelize, { recursive: true, errorOnExist: true, force: false })
  const injectedDialect = `this.lib = this.sequelize.config.dialectModule;
    if (!this.lib) throw new Error("SQLite dialectModule is required");`
  writeFileSync(join(stagedSequelize, dialectFile), connectionManager.replace(defaultDialect, injectedDialect))
}
