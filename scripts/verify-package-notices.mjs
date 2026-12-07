import { constants, realpathSync } from 'node:fs'
import { copyFile, lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const names = ['LICENSE', 'NOTICE.txt']

export async function verifyNotices(source, destination) {
  for (const name of names) {
    const expected = await readFile(join(source, name))
    const path = join(destination, name)
    const entry = await lstat(path).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (!entry?.isFile() || !expected.length ||
        !(await readFile(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })).equals(expected)) {
      throw new Error(`Expected ${name} to be a regular, byte-identical build notice.`)
    }
  }
}

export async function stageClientNotices(source, destination) {
  for (const name of names) {
    await copyFile(join(source, name), join(destination, name), constants.COPYFILE_EXCL).catch((error) => {
      if (error.code !== 'EEXIST') throw error
    })
  }
  await verifyNotices(source, destination)
}

function isMainModule(entry = process.argv[1]) {
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

if (isMainModule()) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: bun or node scripts/verify-package-notices.mjs PACKAGE_DIRECTORY')
    await verifyNotices(projectRoot, join(resolve(process.argv[2]), 'web'))
    console.log('Verified byte-identical web/LICENSE and web/NOTICE.txt.')
  } catch (error) {
    console.error(`Audiobookshelf package notices: ${error.message}`)
    process.exitCode = 1
  }
}
