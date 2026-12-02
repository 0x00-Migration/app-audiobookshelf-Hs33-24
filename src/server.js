import { createServer } from 'node:http'
import { initializeAppData } from './app-data.js'

const startupPage = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Audiobookshelf</title>
  <style>
    body { margin: 3rem 1.5rem; font-family: system-ui, sans-serif; line-height: 1.6; }
    main { max-width: 38rem; margin: 0 auto; }
  </style>
</head>
<body><main>
  <h1>Audiobookshelf</h1>
  <p>应用私有数据目录已就绪。</p>
  <p>当前构建用于验证 Dopame OS 宿主入口。书库管理与播放功能仍在移植中。</p>
</main></body>
</html>`

async function start() {
  // The paired acdev 0.1.3 preload installs this marker for each supported transport.
  if (globalThis[Symbol.for('acde.listen')] !== 'acde-listen-channel/1') {
    throw new Error('The app runtime is required.')
  }
  await initializeAppData(process.env.ACDE_APP_DATA)

  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' })
      response.end()
      return
    }

    const path = request.url.split('?', 1)[0]
    if (path === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
      })
      response.end(startupPage)
      return
    }
    if (path === '/status') {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ stage: 'host-initialization', privateDataReady: true }))
      return
    }
    response.writeHead(404)
    response.end()
  })

  server.on('error', () => {
    process.stderr.write('Audiobookshelf could not start its local service.\n')
    process.exitCode = 1
  })
  server.listen(3000, '127.0.0.1')
}

start().catch(() => {
  process.stderr.write('Audiobookshelf could not initialize the app environment.\n')
  process.exitCode = 1
})
