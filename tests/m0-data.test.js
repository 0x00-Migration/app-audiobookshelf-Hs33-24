import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initializeAppData } from '../src/app-data.js'

const names = ['config', 'metadata', 'library', 'tmp', 'backups']
let fixture

beforeEach(async () => {
  fixture = await mkdtemp(join(await realpath(tmpdir()), 'abs-m0-data-'))
})

afterEach(async () => {
  if (fixture) await rm(fixture, { recursive: true, force: true })
})

test('creates the five private directories at a new app root', async () => {
  const root = join(fixture, 'new-app')
  const directories = await initializeAppData(root)
  expect(directories).toEqual(Object.fromEntries(names.map(name => [name, join(root, name)])))
  for (const path of [root, ...Object.values(directories)]) {
    const info = await lstat(path)
    expect(info.isDirectory()).toBe(true)
    expect(info.mode & 0o777).toBe(0o700)
  }
})

test('preserves an existing directory mode and data over repeated initialization', async () => {
  const root = join(fixture, 'existing-app')
  await mkdir(root, { mode: 0o750 })
  await chmod(root, 0o750)
  const library = join(root, 'library')
  await mkdir(library, { mode: 0o700 })
  const book = join(library, 'keep-me')
  await writeFile(book, 'existing data')
  const first = await initializeAppData(root)
  expect(await initializeAppData(root)).toEqual(first)
  expect(await readFile(book, 'utf8')).toBe('existing data')
  expect((await lstat(root)).mode & 0o777).toBe(0o750)
  expect((await lstat(library)).mode & 0o777).toBe(0o700)
})

test('preserves a host-provisioned 0755 root under a private ancestor', async () => {
  const root = join(fixture, 'host-app')
  await mkdir(root, { mode: 0o755 })
  await chmod(root, 0o755)
  expect((await lstat(root)).mode & 0o777).toBe(0o755)
  const existing = join(root, 'existing')
  await writeFile(existing, 'retained data')

  const directories = await initializeAppData(root)
  expect((await lstat(root)).mode & 0o777).toBe(0o755)
  expect(await readFile(existing, 'utf8')).toBe('retained data')
  for (const directory of Object.values(directories)) {
    expect((await lstat(directory)).mode & 0o777).toBe(0o700)
  }
})

test('rejects an exposed 0755 app root and preserves its contents and mode', async () => {
  const parent = await mkdtemp(join(await realpath('/tmp'), 'abs-m0-exposed-'))
  try {
    await chmod(parent, 0o755)
    const root = join(parent, 'host-app')
    await mkdir(root, { mode: 0o755 })
    await chmod(root, 0o755)
    const existing = join(root, 'existing')
    await writeFile(existing, 'retained data')
    await expect(initializeAppData(root)).rejects.toThrow(/directory is unsafe or inaccessible/)
    expect((await lstat(root)).mode & 0o777).toBe(0o755)
    expect(await readdir(root)).toEqual(['existing'])
    expect(await readFile(existing, 'utf8')).toBe('retained data')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test.each([0o750, 0o755])(
  'rejects an existing managed directory accessible by other accounts (mode %i)',
  async (mode) => {
    const root = join(fixture, 'private-app')
    const library = join(root, 'library')
    await mkdir(root, { mode: 0o700 })
    await mkdir(library, { mode: 0o700 })
    await chmod(library, mode)
    const existing = join(library, 'existing')
    await writeFile(existing, 'retained data')
    await expect(initializeAppData(root)).rejects.toThrow(/directory is unsafe or inaccessible/)
    expect((await lstat(library)).mode & 0o777).toBe(mode)
    expect(await readdir(root)).toEqual(['library'])
    expect(await readFile(existing, 'utf8')).toBe('retained data')
  }
)

test('concurrent initialization returns the same directories', async () => {
  const root = join(fixture, 'concurrent-app')
  const results = await Promise.all(Array.from({ length: 8 }, () => initializeAppData(root)))
  for (const result of results) expect(result).toEqual(results[0])
  expect((await readdir(root)).sort()).toEqual([...names].sort())
})

test.each([undefined, null, '', '.', 'relative', '/', '/tmp/path/../escape', '/tmp/path/./here', '/tmp/with\0nul'])(
  'rejects invalid root %p',
  async (root) => {
    await expect(initializeAppData(root)).rejects.toThrow(/app data root/)
  }
)

test('does not create an unprovisioned parent', async () => {
  await expect(initializeAppData(join(fixture, 'unprovisioned', 'app'))).rejects.toThrow(/parent directory is missing/)
  expect(await readdir(fixture)).toEqual([])
})

test('rejects a symbolic link as the root, including a dangling link', async () => {
  const outside = join(fixture, 'outside')
  const root = join(fixture, 'root-link')
  await mkdir(outside, { mode: 0o700 })
  await symlink(outside, root)
  await expect(initializeAppData(root)).rejects.toThrow(/directory is unsafe/)
  expect(await readdir(outside)).toEqual([])

  const dangling = join(fixture, 'dangling')
  await symlink(join(fixture, 'absent'), dangling)
  await expect(initializeAppData(dangling)).rejects.toThrow(/directory is unsafe/)
  expect(await readdir(fixture)).not.toContain('absent')
})

test('rejects linked ancestors before attempting to create an app root', async () => {
  const outside = join(fixture, 'outside')
  const link = join(fixture, 'linked-parent')
  await mkdir(outside, { mode: 0o700 })
  await symlink(outside, link)
  await expect(initializeAppData(join(link, 'app'))).rejects.toThrow(/parent directory is unsafe/)
  expect(await readdir(outside)).toEqual([])
})

test('rejects a linked managed directory before creating siblings', async () => {
  const root = join(fixture, 'app')
  const outside = join(fixture, 'outside')
  await mkdir(root, { mode: 0o700 })
  await mkdir(outside, { mode: 0o700 })
  await symlink(outside, join(root, 'library'))
  await expect(initializeAppData(root)).rejects.toThrow(/directory is unsafe/)
  expect(await readdir(root)).toEqual(['library'])
  expect(await readdir(outside)).toEqual([])
})

test('rejects non-directory conflicts without erasing them or reporting private paths', async () => {
  const root = join(fixture, 'private-identifier')
  await writeFile(root, 'retain root conflict')
  try {
    await initializeAppData(root)
    throw new Error('Expected a non-directory conflict')
  } catch (error) {
    expect(error.message).toMatch(/directory is unsafe/)
    expect(error.message).not.toContain(fixture)
  }
  expect(await readFile(root, 'utf8')).toBe('retain root conflict')
})

test('retries after a managed-directory conflict is moved by its owner', async () => {
  const root = join(fixture, 'app')
  await mkdir(root, { mode: 0o700 })
  const conflict = join(root, 'metadata')
  await writeFile(conflict, 'retain directory conflict')
  await expect(initializeAppData(root)).rejects.toThrow(/directory is unsafe/)
  expect(await readdir(root)).toEqual(['metadata'])
  expect(await readFile(conflict, 'utf8')).toBe('retain directory conflict')
  const preserved = join(root, 'metadata-before-retry')
  await rename(conflict, preserved)
  expect((await initializeAppData(root)).metadata).toBe(conflict)
  expect(await readFile(preserved, 'utf8')).toBe('retain directory conflict')
})

test('rejects a non-sticky parent and a managed directory writable by others', async () => {
  const unsafeParent = join(fixture, 'unsafe-parent')
  await mkdir(unsafeParent, { mode: 0o700 })
  await chmod(unsafeParent, 0o777)
  await expect(initializeAppData(join(unsafeParent, 'app'))).rejects.toThrow(/parent directory is unsafe/)
  expect(await readdir(unsafeParent)).toEqual([])

  const root = join(fixture, 'app')
  const metadata = join(root, 'metadata')
  await mkdir(root, { mode: 0o700 })
  await mkdir(metadata, { mode: 0o700 })
  await chmod(metadata, 0o772)
  await expect(initializeAppData(root)).rejects.toThrow(/directory is unsafe/)
  expect((await lstat(metadata)).mode & 0o777).toBe(0o772)
})

test.each([0o400, 0o500, 0o300, 0o600])(
  'rejects a managed directory missing owner permissions (mode %i)',
  async (mode) => {
    const root = join(fixture, 'restricted-child')
    const metadata = join(root, 'metadata')
    const retained = join(metadata, 'existing')
    await mkdir(root, { mode: 0o700 })
    await mkdir(metadata, { mode: 0o700 })
    await writeFile(retained, 'retained data')
    await chmod(metadata, mode)
    try {
      await expect(initializeAppData(root)).rejects.toThrow(/directory is unsafe or inaccessible/)
      expect((await lstat(metadata)).mode & 0o777).toBe(mode)
      expect(await readdir(root)).toEqual(['metadata'])
    } finally {
      await chmod(metadata, 0o700)
    }
    expect(await readFile(retained, 'utf8')).toBe('retained data')
  }
)

test('rejects an existing app root without owner-write permission', async () => {
  const root = join(fixture, 'restricted-root')
  await mkdir(root, { mode: 0o700 })
  await chmod(root, 0o500)
  try {
    await expect(initializeAppData(root)).rejects.toThrow(/directory is unsafe or inaccessible/)
    expect((await lstat(root)).mode & 0o777).toBe(0o500)
    expect(await readdir(root)).toEqual([])
  } finally {
    await chmod(root, 0o700)
  }
})

test('initializes on the native temporary path and standard macOS aliases', async () => {
  const native = await realpath(tmpdir())
  const parents = process.platform === 'darwin' ? [native, '/tmp', '/var/tmp'] : [native]
  for (const parent of parents) {
    const temporary = await mkdtemp(join(parent, 'abs-m0-native-'))
    try {
      const canonical = await realpath(temporary)
      const directories = await initializeAppData(temporary)
      expect(directories.config).toBe(join(canonical, 'config'))
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }
})
