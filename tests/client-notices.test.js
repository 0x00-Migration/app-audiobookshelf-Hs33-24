import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { publishClient } from '../scripts/build-client.mjs'
import { verifyNotices } from '../scripts/verify-package-notices.mjs'

const source = fileURLToPath(new URL('../', import.meta.url))

test('client-only regeneration publishes both unchanged notices before replacing the old client', async () => {
  const root = await mkdtemp(join(tmpdir(), 'abs-client-notices-'))
  try {
    const client = join(root, 'client')
    const work = join(root, 'next')
    const dist = join(work, 'dist')
    await mkdir(client)
    await mkdir(dist, { recursive: true })
    await writeFile(join(client, 'index.html'), 'previous')
    await writeFile(join(dist, 'index.html'), 'generated')
    await writeFile(join(dist, 'NOTICE.txt'), 'unexpected generator output')
    await expect(publishClient(dist, work, client)).rejects.toThrow('NOTICE.txt')
    expect(await readFile(join(client, 'index.html'), 'utf8')).toBe('previous')

    await rm(join(dist, 'NOTICE.txt'))
    await publishClient(dist, work, client)
    expect(await readFile(join(client, 'index.html'), 'utf8')).toBe('generated')
    await verifyNotices(source, client)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('package verification rejects missing, changed, and symlinked notices', async () => {
  const root = await mkdtemp(join(tmpdir(), 'abs-package-notices-'))
  try {
    const web = join(root, 'web')
    await mkdir(web)
    await expect(verifyNotices(source, web)).rejects.toThrow('LICENSE')
    await writeFile(join(web, 'LICENSE'), await readFile(join(source, 'LICENSE')))
    await writeFile(join(web, 'NOTICE.txt'), 'unexpected archive member')
    await expect(verifyNotices(source, web)).rejects.toThrow('NOTICE.txt')
    await rm(join(web, 'NOTICE.txt'))
    await symlink(join(source, 'NOTICE.txt'), join(web, 'NOTICE.txt'))
    await expect(verifyNotices(source, web)).rejects.toThrow('NOTICE.txt')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('both Bun and Node CLI executions fail closed and verify a valid package', async () => {
  const root = await mkdtemp(join(tmpdir(), 'abs-package-notice-cli-'))
  try {
    const web = join(root, 'web')
    await mkdir(web)
    const script = join(source, 'scripts/verify-package-notices.mjs')
    const runtimes = [process.execPath, 'node']
    for (const runtime of runtimes) {
      const result = spawnSync(runtime, [script, root], { encoding: 'utf8' })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('Expected LICENSE')
    }
    for (const name of ['LICENSE', 'NOTICE.txt']) {
      await writeFile(join(web, name), await readFile(join(source, name)))
    }
    for (const runtime of runtimes) {
      const result = spawnSync(runtime, [script, root], { encoding: 'utf8' })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('Verified byte-identical')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
