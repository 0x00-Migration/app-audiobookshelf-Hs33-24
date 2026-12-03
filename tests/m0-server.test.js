import { afterAll, beforeAll, expect, test } from 'bun:test'
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import paths from '../.dopame-build/server/server/utils/dopameLibraryPaths.js'
import upload from '../.dopame-build/server/server/utils/fileUploadMiddleware.js'

let fixture
let library
let sentinel

beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'abs-library-'))
  library = join(fixture, 'library')
  const outside = join(fixture, 'outside')
  sentinel = join(outside, 'test.txt')
  global.DopameLibraryRoot = library
  await mkdir(library)
  await mkdir(outside)
  await writeFile(sentinel, 'outside')
  await symlink(outside, join(library, 'linked-directory'), 'dir')
  await symlink(sentinel, join(library, 'linked-file'))
  await link(sentinel, join(library, 'hard-linked-file'))
})

afterAll(async () => {
  delete global.DopameLibraryRoot
  delete global.DopameTempRoot
  if (fixture) await rm(fixture, { recursive: true, force: true })
})

test('app path syntax and file lookup stay within the library', async () => {
  expect(await paths.inspectLibraryPath('.')).toBe(library)
  const realFolder = await paths.inspectLibraryPath('Audiobooks & notes/学习', 'create-directory')
  expect(realFolder).toBe(join(library, 'Audiobooks & notes', '学习'))
  expect(paths.relativeLibraryPath(realFolder)).toBe('Audiobooks & notes/学习')
  const file = join(realFolder, 'book.mp3')
  await writeFile(file, 'fixture')
  expect(await paths.inspectStoredPath(file, 'file')).toBe(file)
  expect(await paths.inspectLibraryPath('Audiobooks & notes/学习/missing', 'existing-or-missing')).toBe(join(realFolder, 'missing'))
  for (const path of ['', '/tmp', '../outside', 'Audiobooks & notes/../outside', 'a\\b', 'a//b', 'C:/Music']) {
    expect(await paths.inspectLibraryPath(path, 'create-directory')).toBeNull()
  }
  expect(await paths.inspectStoredPath(sentinel, 'file')).toBeNull()
})

test('linked entries cannot be listed, opened, or used as destination parents', async () => {
  expect(await paths.inspectLibraryPath('linked-directory')).toBeNull()
  expect(await paths.inspectLibraryPath('linked-directory/new', 'create-directory')).toBeNull()
  expect(await paths.inspectLibraryPath('linked-directory/missing', 'existing-or-missing')).toBeNull()
  expect(await paths.inspectLibraryPath('linked-file', 'file')).toBeNull()
  expect(await paths.inspectLibraryPath('hard-linked-file', 'file')).toBeNull()
})

test('startup removes leftover upload files from the private temp directory', async () => {
  const tmp = join(fixture, 'tmp')
  await mkdir(tmp)
  await writeFile(join(tmp, 'tmp-interrupted'), 'unfinished upload')
  await writeFile(join(tmp, 'other-data'), 'unrelated file')
  await mkdir(join(tmp, 'tmp-directory'))
  await symlink(sentinel, join(tmp, 'tmp-link'))
  global.DopameTempRoot = tmp

  await upload.sweepUploadTempFiles()

  expect((await readdir(tmp)).sort()).toEqual(['other-data', 'tmp-directory', 'tmp-link'])
  expect(await readFile(sentinel, 'utf8')).toBe('outside')
})
