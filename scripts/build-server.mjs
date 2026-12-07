import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareDatabase } from './prepare-database.mjs'

const project = fileURLToPath(new URL('../', import.meta.url))
const buildRoot = join(project, '.dopame-build')
const upstream = join(project, 'upstream')
const patches = join(project, 'patches')

async function publishServer(staging) {
  const lock = join(buildRoot, 'server.lock')
  const destination = join(buildRoot, 'server')
  const previous = join(buildRoot, `${basename(staging)}.previous`)
  try {
    await mkdir(lock, { mode: 0o700 })
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Audiobookshelf server staging is already being published.')
    throw error
  }
  try {
    const existing = await lstat(destination).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (existing && !existing.isDirectory()) throw new Error('The server staging destination must be a real directory.')
    if (existing) await rename(destination, previous)
    try {
      await rename(staging, destination)
    } catch (error) {
      if (existing) await rename(previous, destination)
      throw error
    }
    if (existing) await rm(previous, { recursive: true })
  } finally {
    await rmdir(lock)
  }
}

const verify = Bun.spawnSync([process.execPath, join(project, 'scripts', 'prepare.mjs')], {
  cwd: project,
  stdout: 'inherit',
  stderr: 'inherit'
})
if (verify.exitCode) throw new Error('Cannot stage an unverified Audiobookshelf snapshot.')

await mkdir(buildRoot, { recursive: true })
if (!(await lstat(buildRoot)).isDirectory()) throw new Error('The build directory must be a real directory.')
const staging = await mkdtemp(join(buildRoot, 'server-'))
try {
  await Promise.all([
    cp(join(upstream, 'server'), join(staging, 'server'), { recursive: true }),
    cp(join(upstream, 'package.json'), join(staging, 'package.json')),
    cp(join(project, 'src', 'abs-entry.cjs'), join(staging, 'abs-entry.cjs')),
    cp(join(project, 'src', 'study-maintenance-entry.cjs'), join(staging, 'study-maintenance-entry.cjs'))
  ])
  await Promise.all([
    cp(join(project, 'src', 'progress-order.cjs'), join(staging, 'server', 'progress-order.cjs')),
    cp(join(project, 'src', 'playback-lease.cjs'), join(staging, 'server', 'playback-lease.cjs')),
    cp(join(project, 'src', 'study-maintenance.cjs'), join(staging, 'server', 'study-maintenance.cjs')),
    cp(join(project, 'src', 'study-archive.cjs'), join(staging, 'server', 'study-archive.cjs')),
    cp(join(project, 'src', 'study-platform.cjs'), join(staging, 'server', 'study-platform.cjs')),
    cp(join(project, 'src', 'study-store.cjs'), join(staging, 'server', 'study-store.cjs')),
    cp(join(project, 'src', 'study-card-routes.cjs'), join(staging, 'server', 'study-card-routes.cjs')),
    cp(join(project, 'src', 'study-schedule.cjs'), join(staging, 'server', 'study-schedule.cjs')),
    cp(join(project, 'src', 'study-schedule-routes.cjs'), join(staging, 'server', 'study-schedule-routes.cjs')),
    cp(join(project, 'src', 'study-review.cjs'), join(staging, 'server', 'study-review.cjs')),
    cp(join(project, 'src', 'study-review-routes.cjs'), join(staging, 'server', 'study-review-routes.cjs'))
  ])
  for (const name of (await readdir(patches)).filter((name) => /^server-.*\.patch$/.test(name)).sort()) {
    const result = Bun.spawnSync(['patch', '-p1', '--batch', '--forward', '--fuzz=0'], {
      cwd: staging,
      stdin: await readFile(join(patches, name)),
      stdout: 'pipe',
      stderr: 'pipe'
    })
    if (result.exitCode) throw new Error(`Cannot apply ${name}.\n${result.stdout}${result.stderr}`)
  }
  await prepareDatabase({
    stagedUpstream: staging,
    dialectModule: join(project, 'node_modules', 'sequelize', 'lib', 'dialects', 'sqlite', 'connection-manager.js')
  })
  // Keep business modules out of the first, small private-socket entry point.
  const bundle = await Bun.build({
    entrypoints: [join(staging, 'abs-entry.cjs'), join(staging, 'study-maintenance-entry.cjs')],
    outdir: staging,
    naming: '[name].mjs',
    target: 'node',
    external: ['bun', 'bun:*']
  })
  if (!bundle.success) {
    for (const message of bundle.logs) console.error(message.message)
    throw new Error('Cannot bundle the Audiobookshelf service.')
  }
  await chmod(staging, 0o755)
  await publishServer(staging)
} finally {
  await rm(staging, { recursive: true, force: true })
}
