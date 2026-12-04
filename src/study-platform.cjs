const {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync
} = require('node:fs')
const { basename, dirname, isAbsolute, join } = require('node:path')

const GENERATION = 'user.audiobookshelf.study_generation'
const MAINTENANCE_LOCK = '.study-maintenance.lock'
const INIT_LOCK = '.study-init.lock'
const AT_CLOEXEC = constants.O_CLOEXEC ?? 0o2000000
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | AT_CLOEXEC
const FILE_FLAGS = constants.O_NOFOLLOW | constants.O_NONBLOCK | AT_CLOEXEC

class StudyError extends Error {
  constructor(code, errno) {
    super(code)
    this.code = code
    if (errno !== undefined) this.errno = errno
  }
}

function unavailable(errno) {
  return new StudyError('STUDY_UNAVAILABLE', errno)
}

let linux
function getLinux() {
  if (linux) return linux
  if (process.platform !== 'linux' || !process.versions.bun || process.getuid() !== process.geteuid()) throw unavailable()

  try {
    const { dlopen, FFIType, ptr, read } = require('bun:ffi')
    const { i32, i64, ptr: pointer, u32, u64 } = FFIType
    const library = dlopen('libc.so.6', {
      openat: { args: [i32, pointer, i32, u32], returns: i32 },
      flock: { args: [i32, i32], returns: i32 },
      fcntl: { args: [i32, i32, i32], returns: i32 },
      fgetxattr: { args: [i32, pointer, pointer, u64], returns: i64 },
      fsetxattr: { args: [i32, pointer, pointer, u64, i32], returns: i32 },
      renameat2: { args: [i32, pointer, i32, pointer, u32], returns: i32 },
      __errno_location: { args: [], returns: pointer }
    })
    const errnoPointer = library.symbols.__errno_location()
    linux = {
      library,
      ptr,
      errno: () => read.i32(errnoPointer, 0),
      uid: process.getuid()
    }
    return linux
  } catch {
    throw unavailable()
  }
}

function callNative(name, ...args) {
  const state = getLinux()
  const result = Number(state.library.symbols[name](...args))
  // Capture errno immediately after the synchronous libc call, on the same thread.
  return { result, errno: result < 0 ? state.errno() : undefined }
}

function requireSuccess({ result, errno }) {
  if (result < 0) throw unavailable(errno)
  return result
}

function absoluteParts(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw unavailable()
  const parts = path.split('/').filter(Boolean)
  if (parts.some((part) => part === '.' || part === '..')) throw unavailable()
  return parts
}

function namedChild(fd, name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) throw unavailable()
  return `/proc/self/fd/${fd}/${name}`
}

function openAt(parent, name, flags, mode = 0) {
  namedChild(parent, name)
  const { ptr } = getLinux()
  const cName = Buffer.from(name + '\0')
  return requireSuccess(callNative('openat', parent, ptr(cName), flags, mode))
}

function fileInfo(fd) {
  return fstatSync(fd, { bigint: true })
}

function pathInfo(path) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false })
}

function sameFile(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino)
}

function bits(st, mask) {
  return Number(st.mode) & mask
}

function ensureCurrent(fd, path) {
  const info = fileInfo(fd)
  if (!sameFile(info, pathInfo(path))) throw unavailable()
  return info
}

function assertDirectory(st, uid, uidOwned, privateOnly) {
  if (!st.isDirectory() || (Number(st.uid) !== uid && (uidOwned || Number(st.uid) !== 0))) throw unavailable()
  if (bits(st, 0o022) && (uidOwned || !bits(st, 0o1000))) throw unavailable()
  if (uidOwned && (bits(st, 0o700) !== 0o700 || (privateOnly && bits(st, 0o077)))) throw unavailable()
}

function handleDirectory(fd, path, assertCurrent) {
  let closed = false
  return {
    fd, path,
    child(name) {
      if (closed) throw unavailable()
      return namedChild(fd, name)
    },
    assertCurrent() {
      if (closed) throw unavailable()
      return assertCurrent()
    },
    close() {
      if (closed) return
      closed = true
      closeSync(fd)
    }
  }
}

function wrapFileSystem(work) {
  try {
    return work()
  } catch (error) {
    if (error instanceof StudyError) throw error
    throw unavailable()
  }
}

// Walk from the real filesystem root. Every child is opened relative to its
// checked parent; name/inode checks fence off using a detached former root.
function openPrivateDirectory(input, { allowLegacyMode = false } = {}) {
  return wrapFileSystem(() => {
    const { uid } = getLinux()
    const parts = absoluteParts(input)
    if (!parts.length) throw unavailable()
    let current = '/'
    let protectedAncestor = false
    let fd = openSync(current, DIR_FLAGS)
    try {
      const anchor = ensureCurrent(fd, current)
      // A private bwrap mount namespace can map its read-only "/" to the
      // overflow UID. Only this non-writable kernel root is an exception.
      if (Number(anchor.uid) === 65534 && !bits(anchor, 0o222)) {
        if (!anchor.isDirectory()) throw unavailable()
      } else {
        assertDirectory(anchor, uid, false, false)
      }
      for (const [index, part] of parts.entries()) {
        const last = index === parts.length - 1
        const child = openAt(fd, part, DIR_FLAGS)
        closeSync(fd)
        fd = child
        current = join(current, part)
        const st = ensureCurrent(fd, current)
        assertDirectory(st, uid, last, last && !(allowLegacyMode && protectedAncestor))
        if (!last && Number(st.uid) === uid && bits(st, 0o177) === 0o100) protectedAncestor = true
      }
      const privateOnly = !(allowLegacyMode && protectedAncestor)
      return handleDirectory(fd, current, () => {
        const st = ensureCurrent(fd, current)
        assertDirectory(st, uid, true, privateOnly)
        return st
      })
    } catch (error) {
      closeSync(fd)
      throw error
    }
  })
}

function openDataRoot(input) {
  const rootDir = openPrivateDirectory(input, { allowLegacyMode: true })
  let configDir
  let backupsDir
  try {
    configDir = openPrivateDirectory(join(rootDir.path, 'config'), { allowLegacyMode: true })
    backupsDir = openPrivateDirectory(join(rootDir.path, 'backups'))
    const handle = {
      root: rootDir.path, config: configDir.path, backups: backupsDir.path,
      rootDir, configDir, backupsDir,
      assertCurrent() {
        return wrapFileSystem(() => {
          rootDir.assertCurrent()
          configDir.assertCurrent()
          backupsDir.assertCurrent()
        })
      },
      close() {
        backupsDir.close()
        configDir.close()
        rootDir.close()
      }
    }
    handle.assertCurrent()
    return handle
  } catch (error) {
    backupsDir?.close()
    configDir?.close()
    rootDir.close()
    throw error
  }
}

function assertFile(st, mode) {
  if (!st.isFile() || Number(st.uid) !== getLinux().uid || st.nlink !== 1n || bits(st, 0o7777) !== mode) throw unavailable()
}

function checkFileAt(dir, fd, name, mode) {
  dir.assertCurrent()
  const st = ensureCurrent(fd, dir.child(name))
  assertFile(st, mode)
  return st
}

function acquireLock(handle, exclusive = false, name = MAINTENANCE_LOCK) {
  if (name !== MAINTENANCE_LOCK && name !== INIT_LOCK) throw unavailable()
  return wrapFileSystem(() => {
    handle.assertCurrent()
    const dir = handle.configDir
    const fd = openAt(dir.fd, name, constants.O_RDWR | constants.O_CREAT | FILE_FLAGS, 0o600)
    try {
      checkFileAt(dir, fd, name, 0o600)
      if (!(requireSuccess(callNative('fcntl', fd, 1, 0)) & 1)) throw unavailable()
      const lock = callNative('flock', fd, (exclusive ? 2 : 1) | 4)
      if (lock.result < 0 && lock.errno === 11) throw new StudyError('STUDY_BUSY', lock.errno)
      requireSuccess(lock)
      checkFileAt(dir, fd, name, 0o600)
    } catch (error) {
      closeSync(fd)
      throw error
    }
    let closed = false
    return {
      close() {
        if (closed) return
        closed = true
        closeSync(fd)
      }
    }
  })
}

// The parent descriptor is live for the lifetime of this handle, including any
// SQLite connection opened through anchoredPath.
function openCheckedFile(path, { write = false, mode = 0o600 } = {}) {
  return wrapFileSystem(() => {
    absoluteParts(path)
    const parent = dirname(path)
    const dir = openPrivateDirectory(parent, { allowLegacyMode: basename(parent) === 'config' })
    const name = basename(path)
    let fd
    try {
      fd = openAt(dir.fd, name, FILE_FLAGS | (write ? constants.O_RDWR : constants.O_RDONLY))
      checkFileAt(dir, fd, name, mode)
      let closed = false
      return {
        fd, path: join(dir.path, name), anchoredPath: dir.child(name),
        assertCurrent() {
          if (closed) throw unavailable()
          return wrapFileSystem(() => checkFileAt(dir, fd, name, mode))
        },
        close() {
          if (closed) return
          closed = true
          closeSync(fd)
          dir.close()
        }
      }
    } catch (error) {
      if (fd !== undefined) closeSync(fd)
      dir.close()
      throw error
    }
  })
}

function openGenerationFile(path, { write = false } = {}) {
  const file = openCheckedFile(path, { write })
  const { ptr } = getLinux()
  const attr = Buffer.from(GENERATION + '\0')
  return {
    assertCurrent: file.assertCurrent,
    close: file.close,
    read() {
      return wrapFileSystem(() => {
        file.assertCurrent()
        const bytes = Buffer.alloc(16)
        const read = callNative('fgetxattr', file.fd, ptr(attr), ptr(bytes), bytes.length)
        if (read.result < 0 && read.errno === 61) {
          file.assertCurrent()
          return null  // ENODATA
        }
        if (requireSuccess(read) !== bytes.length) throw unavailable()
        file.assertCurrent()
        return bytes.toString('hex')
      })
    },
    bind(hex) {
      return wrapFileSystem(() => {
        if (!write || typeof hex !== 'string' || !/^[0-9a-f]{32}$/.test(hex)) throw unavailable()
        file.assertCurrent()
        const bytes = Buffer.from(hex, 'hex')
        requireSuccess(callNative('fsetxattr', file.fd, ptr(attr), ptr(bytes), bytes.length, 1)) // XATTR_CREATE
        fsyncSync(file.fd)
        file.assertCurrent()
      })
    }
  }
}

function readGeneration(path) {
  const file = openGenerationFile(path)
  try { return file.read() } finally { file.close() }
}

function bindGeneration(path, hex) {
  const file = openGenerationFile(path, { write: true })
  try { file.bind(hex) } finally { file.close() }
}

function openHoldingParent(path, legacyRestoreParent = false) {
  absoluteParts(path)
  const parent = dirname(path)
  return openPrivateDirectory(parent, { allowLegacyMode: basename(parent) === 'config' || legacyRestoreParent })
}

function publishNoReplace(from, to) {
  return wrapFileSystem(() => {
    const fromName = basename(from), toName = basename(to)
    // An existing platform app-data parent may be 0755 under a private home.
    // Permit that case only for the maintenance command's new sibling roots.
    const legacyRestoreParent = dirname(from) === dirname(to) &&
      /^\.study-staging-[A-Za-z0-9]{6}$/.test(fromName) && /^\.study-restore-[A-Za-z0-9_-]{1,64}$/.test(toName)
    const sourceDir = openHoldingParent(from, legacyRestoreParent)
    let targetDir
    const { ptr } = getLinux()
    try {
      targetDir = openHoldingParent(to, legacyRestoreParent)
      const st = pathInfo(sourceDir.child(fromName))
      if (!st) throw unavailable()
      if (st.isDirectory()) assertDirectory(st, getLinux().uid, true, true)
      else assertFile(st, 0o600)
      sourceDir.assertCurrent()
      targetDir.assertCurrent()
      const fromString = Buffer.from(fromName + '\0'), toString = Buffer.from(toName + '\0')
      requireSuccess(callNative('renameat2', sourceDir.fd, ptr(fromString), targetDir.fd, ptr(toString), 1))
      targetDir.assertCurrent()
      if (!sameFile(st, pathInfo(targetDir.child(toName)))) throw unavailable()
      fsyncSync(targetDir.fd)
      if (sourceDir.path !== targetDir.path) fsyncSync(sourceDir.fd)
    } finally {
      targetDir?.close()
      sourceDir.close()
    }
  })
}

function syncDirectory(path) {
  return wrapFileSystem(() => {
    const dir = openPrivateDirectory(path, { allowLegacyMode: basename(path) === 'config' })
    try { dir.assertCurrent(); fsyncSync(dir.fd) } finally { dir.close() }
  })
}

module.exports = {
  StudyError, openPrivateDirectory, openDataRoot, acquireLock, openCheckedFile,
  openGenerationFile, readGeneration, bindGeneration, publishNoReplace, syncDirectory,
  MAINTENANCE_LOCK, INIT_LOCK
}
