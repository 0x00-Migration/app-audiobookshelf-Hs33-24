const Path = require('node:path')
const http = require('node:http')
const express = require('express')

function createClientRouter(webRoot) {
  const clientRouter = express.Router()
  // Media executables are used by the backend and have no Express route.
  clientRouter.use((req, res, next) => {
    let path
    try {
      path = Path.posix.normalize(decodeURIComponent(req.path))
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
  dynamicRoutes.forEach((route) => clientRouter.get(route, (req, res) => res.sendFile(Path.join(webRoot, 'index.html'))))

  return clientRouter
}

module.exports = async function startAudiobookshelf({ directories, webRoot, ffmpeg, ffprobe, studyStore = null }) {
  process.env.NODE_ENV = 'production'
  process.env.BACKUP_PATH = directories.backups
  process.env.FFMPEG_PATH = ffmpeg
  process.env.FFPROBE_PATH = ffprobe
  process.env.SKIP_BINARIES_CHECK = '1'
  delete process.env.NUSQLITE3_PATH
  delete process.env.USE_X_ACCEL

  global.appRoot = Path.dirname(webRoot)
  global.DopameWebRoot = webRoot
  global.DopameLibraryRoot = directories.library
  global.DopameTempRoot = directories.tmp
  global.DopameStudyStore = studyStore

  const clientRouter = createClientRouter(webRoot)
  const starting = express()
  starting.disable('x-powered-by')
  starting.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': "frame-ancestors 'self'", 'Referrer-Policy': 'no-referrer' })
    next()
  })
  starting.use(clientRouter)
  starting.use((req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Retry-After': '1' }).status(503).json({ ready: false })
  })

  let handleRequest = starting
  const listener = http.createServer((req, res) => handleRequest(req, res))
  // The acdev preload remaps this single logical port to the private app socket.
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(3000, '127.0.0.1', () => {
      listener.off('error', reject)
      resolve()
    })
  })
  process.stdout.write('Audiobookshelf private listener ready.\n')

  // Load the database and business modules only after the Nuxt entry can be served.
  const Server = require('./server/Server')
  const server = new Server('dopame', directories.config, directories.metadata)
  handleRequest = await server.start(listener, clientRouter)
}
