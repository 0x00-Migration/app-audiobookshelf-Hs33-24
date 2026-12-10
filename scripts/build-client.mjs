import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stageClientNotices } from './verify-package-notices.mjs'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const buildRoot = join(projectRoot, '.dopame-build')
const output = join(buildRoot, 'client')
const nodeVersion = '24.22.3'
const npmVersion = '11.19.1'
const clientLockHash = '25d10d7e00b12e914a95180e2c2f36afd1f18db4dc0f756db136a32193ef2e5a'
export const clientPatches = [
  'client-folders.patch',
  'client-request-errors.patch',
  'client-playback-progress.patch',
  'client-desktop-tables.patch',
  'client-desktop-layout.patch',
  'client-study-loop.patch',
  'client-study-cards.patch',
  'client-study-schedule.patch',
  'client-study-review.patch',
  'client-chief-actions.patch'
]

async function entryAt(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

async function ensureDirectory(path) {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  if (!(await lstat(path)).isDirectory()) throw new Error(`Expected a directory at ${path}`)
}

function npm(args, cwd, env, capture = false) {
  const result = spawnSync('npm', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit'
  })
  if (result.error?.code === 'ENOENT') throw new Error(`npm ${npmVersion} must be on PATH`)
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm ${args[0]} failed (${result.signal ?? result.status})`)
  return result.stdout?.trim()
}

async function installClient(clientRoot, cacheDir, env) {
  const lock = await readFile(join(clientRoot, 'package-lock.json'))
  if (createHash('sha256').update(lock).digest('hex') !== clientLockHash) {
    throw new Error('Audiobookshelf client npm lock differs from the pinned snapshot')
  }
  if (npm(['--version'], clientRoot, env, true) !== npmVersion) {
    throw new Error(`Use npm ${npmVersion} from the Node ${nodeVersion} distribution`)
  }
  npm([
    'ci', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund', '--prefer-offline',
    '--registry=https://registry.npmjs.org', `--cache=${cacheDir}`
  ], clientRoot, env)
}

async function patchClient(clientRoot, env) {
  for (const patchName of clientPatches) {
    const result = spawnSync('patch', ['-p1', '--batch', '--forward', '--fuzz=0'], {
      cwd: clientRoot, env, input: await readFile(join(projectRoot, 'patches', patchName)),
      stdio: ['pipe', 'inherit', 'inherit']
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Could not apply Audiobookshelf client patch: ${patchName}`)
  }
}

async function requireAsset(dist, relativePath) {
  const asset = await entryAt(join(dist, relativePath))
  if (!asset?.isFile() || !asset.size) throw new Error(`Client generation did not produce ${relativePath}`)
}

export function renderChiefBootstrap(template, names, chiefError) {
  const errors = Object.fromEntries(['ABORTED_BEFORE_COMMIT', 'NOT_READY', 'OPERATION_FAILED'].map((code) => [code, chiefError(code)]))
  const placeholder = '__ABS_CHIEF_STARTUP_CONTRACT__'
  if (template.split(placeholder).length !== 2) throw new Error('Expected one action bootstrap contract placeholder')
  return template.replace(placeholder, JSON.stringify({ names, errors }))
}

async function prepareChiefBootstrap(clientRoot) {
  const config = JSON.parse(await readFile(join(projectRoot, 'acde.config.jsonc'), 'utf8'))
  const names = (config.actions ?? []).map(({ name }) => name)
  const path = join(clientRoot, 'static/chief-actions.js')
  if (names.length === 0) {
    await rm(path)
    return null
  }
  const { chiefError, makeChiefHandlers } = await import(pathToFileURL(join(clientRoot, 'utils/chiefActions.js')).href)
  const implemented = Object.keys(makeChiefHandlers())
  if (names.length !== implemented.length || new Set(names).size !== names.length ||
      !implemented.every((name) => names.includes(name))) {
    throw new Error('Audiobookshelf action declarations do not match the registered handlers')
  }
  const source = renderChiefBootstrap(await readFile(path, 'utf8'), names, chiefError)
  await rm(path)
  return source
}

function getPdfWorker(compilation) {
  // worker-loader builds the locked PDF.js worker separately from the app and its routes.
  const compilers = compilation.children.filter((child) => child.name === 'worker' &&
    Array.from(child.modules).some((module) => module.rawRequest?.endsWith('/node_modules/pdfjs-dist/es5/build/pdf.worker.js')))
  if (compilers.length !== 1) return undefined
  const assets = compilers[0].assets
  const files = Object.keys(assets).filter((file) => file.endsWith('.js'))
  if (files.length !== 1 || !/^[a-f0-9]{20}\.worker\.js$/.test(files[0])) return undefined
  return { filename: files[0], size: assets[files[0]].size() }
}

async function inlineChiefBootstrap(dist, parse, bootstrap) {
  if (/<\/script/i.test(bootstrap)) throw new Error('Audiobookshelf action bootstrap contains a script end tag')
  const files = await readdir(dist, { recursive: true })
  const charset = /<meta\b[^>]*\bcharset="utf-8"[^>]*>/i
  for (const relativePath of files.filter((file) => file.endsWith('.html'))) {
    const path = join(dist, relativePath)
    const source = await readFile(path, 'utf8')
    const inline = bootstrap === null
      ? source
      : source.replace(charset, (tag) => `${tag}<script data-audiobookshelf-chief>${bootstrap}</script>`)
    const page = parse(inline)
    const referrer = page.querySelector('head meta[name="referrer"]')
    if (referrer?.getAttribute('content') !== 'no-referrer') {
      throw new Error(`Audiobookshelf ${relativePath} lost its referrer policy`)
    }
    if (bootstrap === null) {
      if (page.querySelector('script[data-audiobookshelf-chief]')) {
        throw new Error(`Audiobookshelf ${relativePath} exposed disabled actions`)
      }
    } else {
      const first = page.querySelector('script')
      if (!first?.hasAttribute('data-audiobookshelf-chief') || first.parentNode !== page.querySelector('head') ||
          first.rawText !== bootstrap) {
        throw new Error(`Audiobookshelf ${relativePath} lost its startup script`)
      }
      await writeFile(path, inline)
    }
  }
}

async function verifyDist(dist, parse, pdfWorker) {
  await Promise.all([
    'index.html', '200.html', 'login/index.html', 'upload/index.html',
    'favicon.ico', 'ios_icon.png', 'icon.svg', 'fonts/MaterialSymbolsRounded.woff2'
  ].map((asset) => requireAsset(dist, asset)))

  const page = parse(await readFile(join(dist, 'index.html'), 'utf8'))
  if (page.querySelector('title')?.textContent !== 'Audiobookshelf' || !page.querySelector('#__nuxt') ||
      page.querySelector('base')?.getAttribute('href') !== '/') {
    throw new Error('Generated Audiobookshelf index has an unexpected Nuxt shell or router base')
  }
  const scripts = page.querySelectorAll('script[src]').map((script) => script.getAttribute('src'))
  const styles = page.querySelectorAll('link[rel=stylesheet]').map((link) => link.getAttribute('href'))
  const compiledFiles = await readdir(join(dist, '_nuxt'), { recursive: true })
  if (!pdfWorker || !compiledFiles.includes(pdfWorker.filename)) throw new Error('The generated PDF worker has no matching child compilation')
  const workerFile = await lstat(join(dist, '_nuxt', pdfWorker.filename))
  if (!workerFile.isFile() || workerFile.size <= 0 || workerFile.size !== pdfWorker.size) {
    throw new Error('The generated PDF worker differs from its compilation asset')
  }
  const bundles = compiledFiles.filter((file) => /\.(js|css)$/.test(file) && file !== pdfWorker.filename)
  if (scripts.length !== 1 || styles.length !== 1 || bundles.length !== 2 ||
      !bundles.includes(scripts[0].slice('/_nuxt/'.length)) || !bundles.includes(styles[0].slice('/_nuxt/'.length))) {
    throw new Error(`Expected one app JS and CSS bundle at the root, found ${scripts.length} script links, ${styles.length} stylesheet links and ${bundles.length} bundles`)
  }
  for (const url of [...scripts, ...styles]) {
    if (!/^\/_nuxt\/(?:[\w-]+\/)*[\w-]+\.(?:js|css)$/.test(url)) {
      throw new Error('Generated JS and CSS must use paths under /_nuxt/')
    }
    await requireAsset(dist, url.slice(1))
  }
}

async function generateClient(clientRoot, dist, env, bootstrap) {
  const cwd = process.cwd()
  const requireClient = createRequire(join(clientRoot, 'package.json'))
  let nuxt
  let pdfWorker
  try {
    process.chdir(clientRoot)
    Object.assign(process.env, env, {
      NODE_ENV: 'production', NUXT_TELEMETRY_DISABLED: '1', ROUTER_BASE_PATH: ''
    })
    const config = requireClient('./nuxt.config.js')
    const { Builder, Generator, Nuxt } = requireClient('nuxt')
    const { optimize } = requireClient('webpack')
    const { parse } = requireClient('node-html-parser')
    nuxt = new Nuxt({
      ...config,
      plugins: bootstrap === null
        ? config.plugins.filter((plugin) => plugin !== '@/plugins/chief-actions.client.js')
        : config.plugins,
      rootDir: clientRoot,
      buildDir: join(clientRoot, '.nuxt'),
      build: {
        ...config.build,
        extractCSS: true,
        // Webpack 4 has no per-chunk content hash map when all routes share the entry chunk.
        filenames: { ...config.build.filenames, chunk: '[name].js', css: 'css/[hash:7].css' },
        extend(webpack, { isClient }) {
          if (!isClient) return
          // Dopame loads the document's scripts, but its dynamic script loader stalls on Nuxt's route chunks.
          webpack.optimization.splitChunks = false
          webpack.optimization.runtimeChunk = false
          webpack.plugins.push(new optimize.LimitChunkCountPlugin({ maxChunks: 1 }))
        }
      },
      generate: { ...config.generate, dir: dist, fallback: '200.html' },
      _build: true,
      _export: true,
      _ready: false
    })
    nuxt.hook('build:compiled', ({ name, stats }) => {
      if (name === 'client') pdfWorker = getPdfWorker(stats.compilation)
    })
    // The Nuxt CLI starts a listener before generation. Generator renders this SPA in process.
    const { errors } = await new Generator(nuxt, new Builder(nuxt)).generate()
    if (errors.length) throw new Error(`Nuxt failed to generate ${errors.length} page(s)`)
    await inlineChiefBootstrap(dist, parse, bootstrap)
    await verifyDist(dist, parse, pdfWorker)
  } finally {
    try {
      await nuxt?.close()
    } finally {
      process.chdir(cwd)
    }
  }
}

export async function publishClient(dist, workDir, destination = output) {
  await stageClientNotices(projectRoot, dist)
  const outputRoot = dirname(destination)
  const lock = join(outputRoot, 'client.lock')
  const backup = join(outputRoot, `${basename(workDir)}.previous`)
  await mkdir(lock)
  try {
    const current = await entryAt(destination)
    if (current && !current.isDirectory()) throw new Error(`Expected an output directory at ${destination}`)
    if (current) await rename(destination, backup)
    try {
      await rename(dist, destination)
    } catch (error) {
      if (current) await rename(backup, destination)
      throw error
    }
    if (current) await rm(backup, { recursive: true })
  } finally {
    await rmdir(lock)
  }
}

async function buildClient() {
  if (process.versions.node !== nodeVersion) throw new Error(`Use Node ${nodeVersion} to build the Audiobookshelf client`)
  await ensureDirectory(buildRoot)
  const workDir = await mkdtemp(join(buildRoot, '.client-'))
  try {
    const clientRoot = join(workDir, 'src')
    const dist = join(workDir, 'dist')
    const home = join(workDir, 'home')
    const temp = join(workDir, 'tmp')
    const cacheDir = join(buildRoot, 'npm-cache')
    const userNpmConfig = join(workDir, 'npm-user.conf')
    const globalNpmConfig = join(workDir, 'npm-global.conf')
    await Promise.all([
      cp(join(projectRoot, 'upstream', 'client'), clientRoot, { recursive: true, force: false, errorOnExist: true }),
      mkdir(home), mkdir(temp), ensureDirectory(cacheDir), writeFile(userNpmConfig, ''), writeFile(globalNpmConfig, '')
    ])
    const env = {
      PATH: process.env.PATH ?? '', HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp, CI: 'true',
      NPM_CONFIG_USERCONFIG: userNpmConfig, NPM_CONFIG_GLOBALCONFIG: globalNpmConfig
    }
    await patchClient(clientRoot, env)
    const bootstrap = await prepareChiefBootstrap(clientRoot)
    await installClient(clientRoot, cacheDir, env)
    await generateClient(clientRoot, dist, env, bootstrap)
    await publishClient(dist, workDir)
    console.log('Generated Audiobookshelf SPA in .dopame-build/client/')
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    await buildClient()
  } catch (error) {
    console.error(`Audiobookshelf client build: ${error.message}`)
    process.exitCode = 1
  }
}
