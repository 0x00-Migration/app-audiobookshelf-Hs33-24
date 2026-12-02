import { access, constants, lstat, mkdir, readlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const directoryNames = ['config', 'metadata', 'library', 'tmp', 'backups']
const macSystemAliases = new Map([
  ['/tmp', '/private/tmp'],
  ['/var', '/private/var']
])

class AppDataError extends Error {}

async function inspectDirectory(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function verifyParentDirectory(info, uid) {
  const sharedWritable = (info.mode & 0o022) !== 0
  const sticky = (info.mode & 0o1000) !== 0
  if (!info.isDirectory() || (info.uid !== 0 && info.uid !== uid) || (sharedWritable && !sticky)) {
    throw new AppDataError('An app data parent directory is unsafe.')
  }
}

async function verifyPrivateDirectory(path, info, uid, restrictedByParent) {
  const hasOwnerAccess = (info?.mode & 0o700) === 0o700
  const otherAccessMask = restrictedByParent ? 0o022 : 0o077
  const hasUnsafeAccess = (info?.mode & otherAccessMask) !== 0
  if (!info?.isDirectory() || info.uid !== uid || !hasOwnerAccess || hasUnsafeAccess) {
    throw new AppDataError('An app data directory is unsafe or inaccessible.')
  }
  try {
    await access(path, constants.R_OK | constants.W_OK | constants.X_OK)
  } catch {
    throw new AppDataError('An app data directory is unsafe or inaccessible.')
  }
}

async function ensurePrivateDirectory(path, uid, restrictedByParent = false) {
  if (!await inspectDirectory(path)) {
    try {
      await mkdir(path, { mode: 0o700 })
    } catch (error) {
      // A simultaneous initialization can create the directory first.
      if (error.code !== 'EEXIST') throw error
    }
  }
  await verifyPrivateDirectory(path, await inspectDirectory(path), uid, restrictedByParent)
}

async function findAppDataRoot(parts, uid) {
  const top = '/' + parts[0]
  if (process.platform === 'darwin' && macSystemAliases.has(top)) {
    const info = await inspectDirectory(top)
    if (info?.isSymbolicLink()) {
      const target = macSystemAliases.get(top)
      const destination = await readlink(top)
      if (info.uid !== 0 || (destination !== target && destination !== target.slice(1))) {
        throw new AppDataError('An app data parent directory is unsafe.')
      }
      parts = [...target.slice(1).split('/'), ...parts.slice(1)]
    }
  }

  let current = '/'
  let hasPrivateAncestor = false
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    const info = await inspectDirectory(current)
    if (!info) throw new AppDataError('An app data parent directory is missing.')
    verifyParentDirectory(info, uid)
    const ownerCanTraverse = (info.mode & 0o100) !== 0
    const blocksOtherUsers = (info.mode & 0o077) === 0
    if (info.uid === uid && ownerCanTraverse && blocksOtherUsers) {
      hasPrivateAncestor = true
    }
  }
  return { path: join(current, parts.at(-1)), hasPrivateAncestor }
}

// The runtime supplies an app-owned path. Its final component may be absent.
// Safety depends on the current user retaining control of the private tree.
export async function initializeAppData(root) {
  if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0')) {
    throw new AppDataError('The app data root must be an absolute path.')
  }
  const parts = root.split('/').filter(Boolean)
  if (!parts.length || parts.some(part => part === '.' || part === '..')) {
    throw new AppDataError('The app data root is invalid.')
  }
  const uid = process.geteuid?.()
  if (typeof uid !== 'number' || process.getuid?.() !== uid) {
    throw new AppDataError('The app data owner could not be verified.')
  }

  try {
    const { path, hasPrivateAncestor } = await findAppDataRoot(parts, uid)
    // A host-provisioned root may have broader mode bits inside a private
    // ancestor. The five application-managed directories always stay private.
    await ensurePrivateDirectory(path, uid, hasPrivateAncestor)

    const directories = Object.fromEntries(directoryNames.map(name => [name, join(path, name)]))
    const paths = Object.values(directories)
    // Check existing children before creating any missing siblings.
    for (const child of paths) {
      const info = await inspectDirectory(child)
      if (info) await verifyPrivateDirectory(child, info, uid, false)
    }
    for (const child of paths) {
      await ensurePrivateDirectory(child, uid)
    }
    return directories
  } catch (error) {
    if (error instanceof AppDataError) throw error
    // Filesystem errors can contain the user's full private path.
    throw new AppDataError('Could not initialize Audiobookshelf app data.')
  }
}
