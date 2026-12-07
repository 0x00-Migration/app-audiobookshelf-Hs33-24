const Path = require('node:path')

let studyHost

function startStudyCards(root) {
  if (process.platform !== 'linux') return null

  try {
    const studyPlatform = require('./server/study-platform.cjs')
    const studyDatabase = require('./server/study-store.cjs')
    const directory = studyPlatform.openDataRoot(root)
    try {
      // Retain the lock even if the study database fails validation later.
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
  global.DopameStudyStore = startStudyCards(process.env.ACDE_APP_DATA)

  const Server = require('./server/Server')
  const server = new Server('dopame', directories.config, directories.metadata)
  return server.start(listener, clientRouter)
}
