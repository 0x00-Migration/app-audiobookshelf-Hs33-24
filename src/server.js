import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initializeAppData } from './app-data.js'
import startAudiobookshelf from '../.dopame-build/server/abs-entry.cjs'
import studyPlatform from './study-platform.cjs'
import studyDatabase from './study-store.cjs'
import studyMaintenance from './study-maintenance.cjs'

const webRoot = fileURLToPath(new URL('../web/', import.meta.url))
let studyHost

function startStudyCards(root) {
  if (process.platform !== 'linux') return null

  try {
    const directory = studyPlatform.openDataRoot(root)
    try {
      // Retain the lock even if the card database fails validation later.
      studyHost = { directory, lock: studyPlatform.acquireLock(directory) }
    } catch (error) {
      directory.close()
      throw error
    }
    return studyDatabase.openStudyStore(studyHost.directory)
  } catch (error) {
    if (error.code === 'STUDY_BUSY') throw error
    process.stderr.write('Study cards are unavailable for this data root.\n')
    return null
  }
}

async function verifyMediaExecutable(path) {
  const info = await lstat(path)
  if (!info.isFile() || (info.mode & 0o111) === 0) throw new Error('A packaged media executable is missing.')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const header = Buffer.alloc(20)
    const { bytesRead } = await file.read(header)
    const isLinuxX64 = bytesRead === header.length && header.readUInt32BE() === 0x7f454c46 &&
      header[4] === 2 && header[5] === 1 && header.readUInt16LE(18) === 62
    if (!isLinuxX64) throw new Error('A packaged media executable has the wrong format.')
  } finally {
    await file.close()
  }
}

async function start() {
  if (globalThis[Symbol.for('acde.listen')] !== 'acde-listen-channel/1' || !process.versions.bun) {
    throw new Error('The Bun app runtime is required.')
  }
  process.umask(0o077)
  const directories = await initializeAppData(process.env.ACDE_APP_DATA)
  const studyStore = startStudyCards(process.env.ACDE_APP_DATA)
  if (!(await lstat(join(webRoot, 'index.html'))).isFile()) {
    throw new Error('The packaged Audiobookshelf client is missing.')
  }

  const ffmpeg = join(webRoot, 'media-tools', 'ffmpeg')
  const ffprobe = join(webRoot, 'media-tools', 'ffprobe')
  await Promise.all([verifyMediaExecutable(ffmpeg), verifyMediaExecutable(ffprobe)])
  await startAudiobookshelf({ directories, webRoot, ffmpeg, ffprobe, studyStore })
}

async function run() {
  if (process.argv[2] === 'study-maintenance') {
    if (globalThis[Symbol.for('acde.listen')] || !process.versions.bun) {
      process.stderr.write('Study maintenance requires an offline Bun invocation.\n')
      process.exitCode = 64
      return
    }
    process.umask(0o077)
    const { default: MigrationManager } = await import('../.dopame-build/server/server/managers/MigrationManager.js')
    const { default: { version: sourceAppVersion } } = await import('../.dopame-build/server/package.json')
    process.exitCode = await studyMaintenance.runStudyMaintenance(process.argv.slice(3), {
      sourceAppVersion,
      inspectMain: (path) => MigrationManager.inspect(path, sourceAppVersion, { checkIntegrity: true })
    })
    return
  }

  await start()
}

run().catch((error) => {
  if (error.code === 'STUDY_BUSY') {
    process.stderr.write('STUDY_MAINTENANCE_BUSY\n')
    process.exit(75)
  }
  process.stderr.write('Audiobookshelf could not start. Verify the packaged client, media tools, and private app data.\n')
  process.exit(1)
})
