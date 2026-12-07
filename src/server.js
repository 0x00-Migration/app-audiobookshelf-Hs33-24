import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { initializeAppData } from './app-data.js'

const webRoot = fileURLToPath(new URL('../web/', import.meta.url))
const mediaRoot = fileURLToPath(new URL('./.dopame-build/media-tools/', import.meta.url))
const serviceUrl = new URL('./.dopame-build/server/abs-entry.mjs', import.meta.url)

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

function createClientRouter(webRoot) {
  const clientRouter = express.Router()
  // Media executables are used by the backend and have no Express route.
  clientRouter.use((req, res, next) => {
    let path
    try {
      path = posix.normalize(decodeURIComponent(req.path))
    } catch {
      return res.sendStatus(400)
    }
    if (path === '/media-tools' || path.startsWith('/media-tools/')) return res.sendStatus(404)
    next()
  })

  clientRouter.use(express.static(webRoot))

  // Client dynamic routes
  const dynamicRoutes = [
    '/item/:id',
    '/author/:id',
    '/audiobook/:id/chapters',
    '/audiobook/:id/edit',
    '/audiobook/:id/manage',
    '/library/:library',
    '/library/:library/search',
    '/library/:library/bookshelf/:id?',
    '/library/:library/authors',
    '/library/:library/narrators',
    '/library/:library/stats',
    '/library/:library/series/:id?',
    '/library/:library/podcast/search',
    '/library/:library/podcast/latest',
    '/library/:library/podcast/download-queue',
    '/config/users/:id',
    '/config/users/:id/sessions',
    '/config/item-metadata-utils/:id',
    '/collection/:id',
    '/playlist/:id',
    '/share/:slug'
  ]
  dynamicRoutes.forEach((route) => clientRouter.get(route, (req, res) => res.sendFile(join(webRoot, 'index.html'))))

  return clientRouter
}

async function startService(listener, clientRouter) {
  const directories = await initializeAppData(process.env.ACDE_APP_DATA)
  const ffmpeg = join(mediaRoot, 'ffmpeg')
  const ffprobe = join(mediaRoot, 'ffprobe')
  await Promise.all([verifyMediaExecutable(ffmpeg), verifyMediaExecutable(ffprobe)])
  const { default: startAudiobookshelf } = await import(serviceUrl.href)
  return startAudiobookshelf({ directories, webRoot, ffmpeg, ffprobe, listener, clientRouter })
}

function startupFailed(error) {
  if (error?.code === 'STUDY_BUSY') {
    process.stderr.write('STUDY_MAINTENANCE_BUSY\n')
    process.exit(75)
  }
  process.stderr.write('Audiobookshelf could not start. Verify the packaged client, media tools, and private app data.\n')
  process.exit(1)
}

async function start() {
  if (globalThis[Symbol.for('acde.listen')] !== 'acde-listen-channel/1' || !process.versions.bun) {
    throw new Error('The Bun app runtime is required.')
  }
  process.umask(0o077)
  const clientRouter = createClientRouter(webRoot)
  const starting = express()
  starting.disable('x-powered-by')
  let handler = starting
  let initializing = false
  const listener = createServer((req, res) => handler(req, res))
  const warm = () => {
    if (initializing) return
    initializing = true
    startService(listener, clientRouter).then((router) => { handler = router }, startupFailed)
  }
  starting.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': "frame-ancestors 'self'", 'Referrer-Policy': 'no-referrer' })
    // Flush the first document before loading the service and checking private data.
    res.once('finish', warm)
    next()
  })
  starting.use(clientRouter)
  starting.use((req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Retry-After': '1' }).status(503).json({ ready: false })
  })
  // The packager maps this one logical port to the app's private Unix socket.
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(3000, '127.0.0.1', () => {
      listener.off('error', reject)
      resolve()
    })
  })
  process.stdout.write('Audiobookshelf private listener ready.\n')
}

async function run() {
  if (process.argv[2] !== 'study-maintenance') return start()
  if (globalThis[Symbol.for('acde.listen')] || !process.versions.bun) {
    process.stderr.write('Study maintenance requires an offline Bun invocation.\n')
    process.exitCode = 64
    return
  }

  process.umask(0o077)
  const packaged = new URL('./study-maintenance-entry.mjs', serviceUrl)
  const maintenanceUrl = await lstat(packaged).then(() => packaged, (error) => {
    if (error.code !== 'ENOENT') throw error
    return new URL('../.dopame-build/server/study-maintenance-entry.mjs', import.meta.url)
  })
  const { default: maintainStudyData } = await import(maintenanceUrl.href)
  process.exitCode = await maintainStudyData(process.argv.slice(3))
}

run().catch(startupFailed)
