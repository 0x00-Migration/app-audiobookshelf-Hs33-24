import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initializeAppData } from './app-data.js'
import startAudiobookshelf from '../.dopame-build/server/abs-entry.cjs'

const webRoot = fileURLToPath(new URL('../web/', import.meta.url))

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
  if (!(await lstat(join(webRoot, 'index.html'))).isFile()) {
    throw new Error('The packaged Audiobookshelf client is missing.')
  }

  const ffmpeg = join(webRoot, 'media-tools', 'ffmpeg')
  const ffprobe = join(webRoot, 'media-tools', 'ffprobe')
  await Promise.all([verifyMediaExecutable(ffmpeg), verifyMediaExecutable(ffprobe)])
  await startAudiobookshelf({ directories, webRoot, ffmpeg, ffprobe })
}

start().catch(() => {
  process.stderr.write('Audiobookshelf could not start. Verify the packaged client, media tools, and private app data.\n')
  process.exit(1)
})
