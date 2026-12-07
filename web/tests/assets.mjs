import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createRequire } from 'node:module'
import { brotliDecompressSync } from 'node:zlib'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const [candidate, baseline, output] = process.argv.slice(2)
const hashes = {}
const checks = []

function get(source, path, encoding = 'br') {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, source), { headers: { 'Accept-Encoding': encoding } }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ headers: res.headers, status: res.statusCode, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

const sha = (body) => createHash('sha256').update(body).digest('hex')
const decode = (response) => response.headers['content-encoding'] === 'br' ? brotliDecompressSync(response.body) : response.body
const manifest = await get(candidate, '/kibitz.wasm.parts.json')
assert.equal(manifest.status, 200)
assert.equal(manifest.headers['content-encoding'], 'br')
const { parts, total } = JSON.parse(decode(manifest))
assert.equal(parts.length, 6)
hashes['kibitz.wasm.parts.json'] = { raw: sha(decode(manifest)), br: sha(manifest.body) }
const rawParts = []
for (const [index, part] of parts.entries()) {
  assert.equal(part.name, `kibitz.wasm.part${index}`)
  const asset = await get(candidate, `/${part.name}`)
  assert.equal(asset.status, 200)
  assert.equal(asset.headers['content-encoding'], 'br')
  assert.equal(Number(asset.headers['content-length']), asset.body.length)
  const raw = decode(asset)
  assert.equal(raw.length, part.size)
  hashes[part.name] = { raw: sha(raw), br: sha(asset.body) }
  rawParts.push(raw)
}
const whole = await get(candidate, '/kibitz.wasm')
assert.equal(whole.headers['content-encoding'], 'br')
assert.equal(decode(whole).length, total)
assert.deepEqual(decode(whole), Buffer.concat(rawParts))
assert.ok(WebAssembly.validate(decode(whole)))
hashes['kibitz.wasm'] = { raw: sha(decode(whole)), br: sha(whole.body) }
checks.push('six Brotli parts match whole WASM byte-for-byte')

for (const name of ['/', '/app.js', '/service-worker.js']) {
  const asset = await get(candidate, name)
  hashes[name === '/' ? 'index.html' : name.slice(1)] = { raw: sha(decode(asset)), br: sha(asset.body) }
}

const staleApp = await get(baseline, '/app.js')
const alteredPart = Buffer.from(rawParts[0])
alteredPart[alteredPart.length - 1] ^= 1 // Same length, different SHA-256.

let fixture = 'baseline'
const credentials = { username: 'isolated-test', password: 'local-fixture-only' }
const authorization = 'Basic ' + Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')
const hits = []
const privateRequests = []
const proxy = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname
  hits.push(path)
  const isPrivate = fixture === 'baseline' || fixture === 'protected'
  if (fixture === 'protected') privateRequests.push({ path, authorized: req.headers.authorization === authorization })
  if (isPrivate && req.headers.authorization !== authorization && path !== '/service-worker.js') {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="isolated test"', 'Cache-Control': 'private, no-store' }).end()
    return
  }
  try {
    if (fixture === 'fallback' && path === '/kibitz.wasm.parts.json') {
      res.writeHead(404).end()
      return
    }
    if (fixture === 'mixed-parts' && path === '/kibitz.wasm.part0') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': alteredPart.length }).end(alteredPart)
      return
    }
    const upstream = fixture === 'mixed-shell' && path === '/app.js' ? staleApp
      : await get(fixture === 'baseline' ? baseline : candidate, req.url, req.headers['accept-encoding'] || 'br')
    const { headers, status, body } = upstream
    if (fixture === 'protected') headers['cache-control'] = 'private, no-store'
    res.writeHead(status, headers).end(body)
  } catch {
    res.writeHead(502).end()
  }
})
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${proxy.address().port}/`
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const ready = (page) => page.waitForFunction(() => !document.querySelector('#btn-solo').disabled, {}, { timeout: 15000 })
const controlled = (page) => page.waitForFunction(() => !!navigator.serviceWorker.controller, {}, { timeout: 15000 })

try {
  const privatePage = await browser.newPage({ httpCredentials: credentials })
  await privatePage.goto(url)
  await ready(privatePage)
  await controlled(privatePage)
  await privatePage.evaluate(() => fetch('/app.js'))
  await privatePage.waitForFunction(async () => (await caches.open('kibitz-shell-v12')).match('/app.js').then(Boolean))
  await privatePage.context().setOffline(true)
  assert.equal(await privatePage.evaluate(() => fetch('/app.js').then((res) => res.status)), 200)
  await privatePage.context().setOffline(false)
  checks.push('previous worker warmed with an authenticated app.js')

  fixture = 'protected'
  await privatePage.reload()
  try {
    await privatePage.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.includes('?release='), {}, { timeout: 15000 })
  } catch (error) {
    const state = await privatePage.evaluate(async () => ({
      assets: document.querySelector('script[src="app.js"]')?.outerHTML,
      cache: await caches.keys(), secure: window.isSecureContext,
      workers: (await navigator.serviceWorker.getRegistrations()).map((reg) => [reg.installing?.scriptURL, reg.waiting?.scriptURL, reg.active?.scriptURL]),
    }))
    throw new Error(`Candidate worker did not take control: ${JSON.stringify({ state, privateRequests })}`, { cause: error })
  }
  await privatePage.waitForFunction(async () => {
    return !(await caches.keys()).includes('kibitz-shell-v12')
  })
  await privatePage.reload()
  await ready(privatePage)
  await Promise.all(['/', '/app.js', '/kibitz.wasm', '/kibitz.wasm.parts.json', ...parts.map((part) => '/' + part.name)]
    .map((path) => privatePage.evaluate((p) => fetch(p).then((res) => res.arrayBuffer()), path)))
  const cached = await privatePage.evaluate(async () => Object.fromEntries(await Promise.all((await caches.keys()).map(async (name) =>
    [name, (await (await caches.open(name)).keys()).map((entry) => new URL(entry.url).pathname)]))))
  assert.ok(Object.values(cached).every((entries) => !entries.length), JSON.stringify(cached))
  await privatePage.context().setOffline(true)
  assert.equal(await privatePage.evaluate(() => fetch('/app.js').then(() => 'served', () => 'blocked')), 'blocked')
  await privatePage.context().close()
  checks.push('deploy evicts warmed legacy cache and protected assets remain unavailable offline')

  for (const path of ['/', '/app.js', '/kibitz.wasm', '/kibitz.wasm.parts.json', '/kibitz.wasm.part0', '/service-worker.js/']) {
    assert.equal((await get(url, path)).status, 401, path)
  }
  assert.equal((await get(url, '/service-worker.js')).status, 200)
  checks.push('anonymous requests cannot access warmed protected content; exact worker path is exempt')

  fixture = 'fallback'
  hits.length = 0
  const fallback = await browser.newPage({ serviceWorkers: 'block' })
  await fallback.goto(url)
  await ready(fallback)
  assert.ok(hits.includes('/kibitz.wasm.parts.json') && hits.includes('/kibitz.wasm'))
  assert.ok(!hits.some((path) => /\.part\d+$/.test(path)))
  await fallback.context().close()
  checks.push('HTTP 404 manifest triggers validated whole-WASM boot in Chrome')

  fixture = 'mixed-shell'
  const mixedShell = await browser.newPage({ serviceWorkers: 'block' })
  const integrityFailure = mixedShell.waitForEvent('console', { predicate: (msg) => /integrity/i.test(msg.text()) })
  await mixedShell.goto(url)
  await integrityFailure
  assert.equal(await mixedShell.locator('#btn-solo').isDisabled(), true)
  await mixedShell.context().close()
  checks.push('stale app.js is blocked by HTML integrity')

  fixture = 'mixed-parts'
  const mixedParts = await browser.newPage({ serviceWorkers: 'block' })
  await mixedParts.goto(url)
  await mixedParts.locator('#btn-core-retry').waitFor()
  assert.match(await mixedParts.locator('#home-status').textContent(), /SHA-256 mismatch/)
  assert.equal(await mixedParts.locator('#btn-solo').isDisabled(), true)
  await mixedParts.context().close()
  checks.push('same-length stale WASM part is blocked by whole-core SHA-256')
} finally {
  await browser.close()
  proxy.close()
  if (output) await writeFile(output, JSON.stringify({ checks, hashes }, null, 2) + '\n')
}

console.log(checks.join('\n'))
