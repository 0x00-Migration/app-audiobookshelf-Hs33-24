const Path = require('node:path')

module.exports = async function startAudiobookshelf({ directories, webRoot, ffmpeg, ffprobe, listener, clientRouter }) {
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

  const Server = require('./server/Server')
  const server = new Server('dopame', directories.config, directories.metadata)
  return server.start(listener, clientRouter)
}
