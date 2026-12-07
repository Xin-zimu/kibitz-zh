import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const { chromium } = createRequire(import.meta.url)('playwright-core')

const base = new URL(process.argv[2] || 'http://127.0.0.1:28181/')
const output = process.argv[3]
const filter = new Set(process.argv.slice(4))
const browserArgs = { channel: 'chrome', headless: true }
const clients = await Promise.all([chromium.launch(browserArgs), chromium.launch(browserArgs)])
const results = []

async function open(browser, name, url = base.href, watchSocket = false) {
  const httpCredentials = process.env.KIBITZ_TEST_USER && process.env.KIBITZ_TEST_PASSWORD
    ? { username: process.env.KIBITZ_TEST_USER, password: process.env.KIBITZ_TEST_PASSWORD } : undefined
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 }, httpCredentials })
  let socket
  if (watchSocket) {
    await page.routeWebSocket(/\/ws(?:\?|$)/, (client) => {
      socket = { client, server: client.connectToServer() }
    })
  }
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (entry) => {
    if (entry.type() === 'error') errors.push(entry.text().split(/[?#]/)[0])
  })
  page.on('dialog', (dialog) => dialog.accept())
  await page.addInitScript(() => {
    const events = []
    window.acceptanceEvents = events
    let handler
    Object.defineProperty(window, 'kibitzOnEvent', {
      get: () => (payload) => {
        const event = JSON.parse(payload)
        // Keep invite phrases and QR data out of the test event log.
        events.push(event.type === 'session.created' ? { type: event.type, self: event.self } : event)
        return handler(payload)
      },
      set: (value) => { handler = value },
    })
  })
  await page.goto(url)
  await page.waitForFunction(() => !document.querySelector('#btn-create').disabled)
  if (name) await page.locator('#display-name').fill(name)
  return { page, errors, drop: async () => {
    const { client, server } = socket
    const close = { code: 1011, reason: 'acceptance transport drop' }
    await Promise.all([client.close(close), server.close(close)])
  } }
}

function card(page, game) {
  return page.locator('#game-picker .game-card').filter({ has: page.getByText(game, { exact: true }) })
}

async function invite(watchSocket = false) {
  const a = await open(clients[0], 'acceptance-a')
  await a.page.locator('#btn-create').click()
  await a.page.locator('#view-lobby').waitFor({ state: 'visible' })
  const link = await a.page.locator('#lobby-url').inputValue()
  const b = await open(clients[1], 'acceptance-b', link, watchSocket)
  await b.page.locator('#btn-join').click()
  await Promise.all([a, b].map(({ page }) => page.locator('#game-picker').waitFor({ state: 'visible' })))
  a.self = (await event(a.page, 'session.created')).self
  b.self = (await event(b.page, 'session.joined')).self
  return [a, b]
}

async function event(page, type, match = {}, after = 0) {
  let handle
  try {
    handle = await page.waitForFunction(({ type, match, after }) => window.acceptanceEvents.slice(after).find(
      (item) => item.type === type && Object.entries(match).every(([key, value]) => JSON.stringify(item[key]) === JSON.stringify(value)),
    ), { type, match, after })
  } catch (error) {
    const observed = await page.evaluate((from) => window.acceptanceEvents.slice(from).slice(-8).map((item) => ({
      type: item.type, turnId: item.turnId, phase: item.phase, outcome: item.outcome,
      handCounts: item.handCounts, stockCount: item.stockCount, message: item.type === 'error' ? item.message : undefined,
    })), after)
    throw new Error(`Waiting for ${type} ${JSON.stringify(match)}. Observed ${JSON.stringify(observed)}`, { cause: error })
  }
  return handle.jsonValue()
}

const cursor = (page) => page.evaluate(() => window.acceptanceEvents.length)
const latest = (page, type) => page.evaluate((name) => window.acceptanceEvents.findLast((item) => item.type === name), type)
const command = (page, payload) => page.evaluate((data) => window.kibitz_send(JSON.stringify(data)), payload)

async function start(game, pane, players) {
  await card(players[0].page, game).locator('.start-btn').click()
  for (const { page } of players) {
    await card(page, game).and(page.locator('.clickable')).click()
    await page.locator(pane).waitFor({ state: 'visible' })
  }
}

async function solo(mode) {
  const client = await open(clients[0])
  await client.page.locator(mode === 'bot' ? '#btn-solo' : '#btn-hotseat').click()
  await client.page.locator('#game-picker').waitFor({ state: 'visible' })
  return client
}

async function run(name, test) {
  if (filter.size && !filter.has(name)) return
  const pagesBefore = new Set(clients.flatMap((browser) => browser.contexts().flatMap((context) => context.pages())))
  try {
    const checks = await test()
    results.push({ name, result: 'pass', checks })
    console.log(`PASS ${name}`)
  } catch (error) {
    // Playwright errors can contain the current URL, including the invite hash.
    const message = error.message.replace(/https?:\/\/[^\s"']+/g, '[URL]').slice(0, 900)
    const location = error.stack?.match(/acceptance\.mjs:(\d+):\d+/)?.[1]
    results.push({ name, result: 'fail', error: message, line: location })
    console.error(`FAIL ${name} ${location ?? ''} ${message}`)
  } finally {
    const contexts = clients.flatMap((browser) => browser.contexts())
    await Promise.all(contexts.filter((context) => context.pages().every((page) => !pagesBefore.has(page))).map((context) => context.close()))
  }
}

async function reject(page, type, payload) {
  const before = await latest(page, type)
  const after = await cursor(page)
  await command(page, payload)
  assert.ok((await event(page, 'error', {}, after)).message)
  assert.deepEqual(await latest(page, type), before)
}

async function synchronized(players, type, match, fields, after) {
  const states = await Promise.all(players.map(({ page }, i) => event(page, type, match, after?.[i])))
  for (const field of fields) assert.deepEqual(states[0][field], states[1][field], `${type}.${field}`)
  return states
}

function turnPage(players, state) {
  const player = players.find(({ self }) => self === state.turnId)
  assert.ok(player, `No browser owns turn ${state.turnId}`)
  return player.page
}

const chess = {
  name: '国际象棋', pane: '#game-chess', type: 'chess.state', first: 'whiteId',
  fields: ['fen', 'turnId', 'outcome', 'history'],
  illegal: { type: 'chess.move', uci: 'e2e5' },
  async move(page, _state, ply) {
    const [from, to] = [['f2', 'f3'], ['e7', 'e5'], ['g2', 'g4'], ['d8', 'h4']][ply]
    await page.locator(`#board [data-sq="${from}"]`).click()
    await page.locator(`#board [data-sq="${to}"]`).click()
  },
  plies: 4, outcome: '0-1',
}

const backgammon = {
  name: '双陆棋', pane: '#game-bg', type: 'bg.state', first: 'whiteId',
  fields: ['points', 'barW', 'barB', 'offW', 'offB', 'dice', 'turnId', 'phase', 'outcome', 'history'],
  illegal: { type: 'bg.move', hops: [[24, 1]] },
  async prepare(page, state) {
    let rolled = state
    if (state.phase === 'rolling') {
      const after = await cursor(page)
      await page.locator('#bg-roll').click()
      rolled = await event(page, this.type, { phase: 'moving' }, after)
    }
    assert.ok(rolled.dice.every((die) => die >= 1 && die <= 6))
    assert.equal(rolled.turnId, state.turnId)
    return rolled
  },
  async move(page, state) {
    const global = (point) => state.turnId === state.whiteId ? point : 25 - point
    for (const [from, to] of state.legal[0]) {
      await page.locator(`#bg-board [data-point="${global(from)}"]`).click()
      await page.locator(`#bg-board [data-point="${global(to)}"]`).click()
    }
  },
  resign: '#bg-resign',
}

const xiangqi = {
  name: '象棋', pane: '#game-xiangqi', type: 'xiangqi.state',
  fields: ['board', 'turnId', 'outcome', 'history', 'inCheck'],
  illegal: { type: 'xiangqi.move', frm: 27, to: 28 }, // Opening pawn cannot move sideways.
  async move(page, state, ply) {
    const [from, to] = ply ? [54, 45] : [27, 36] // Advance each flank pawn one rank.
    const self = (await latest(page, 'session.joined'))?.self || (await latest(page, 'session.created')).self
    const index = (sq) => self === state.p2Id
      ? Math.floor(sq / 9) * 9 + 8 - sq % 9
      : (9 - Math.floor(sq / 9)) * 9 + sq % 9
    const cells = page.locator('#xiangqi-board .xq-cell')
    await cells.nth(index(from)).click()
    await cells.nth(index(to)).click()
  },
  resign: '#xiangqi-resign',
}

const checkers = {
  name: '跳棋', pane: '#game-checkers', type: 'checkers.state',
  fields: ['board', 'turnId', 'outcome', 'history'],
  illegal: { type: 'checkers.move', path: [8, 16] }, // Opening man cannot skip to an empty square.
  async move(page, state) {
    const path = state.legal.find((move) => move.length === 2)
    assert.ok(path)
    for (const square of path) await page.locator(`#checkers-board [data-sq="${square}"]`).click()
  },
  resign: '#checkers-resign',
}

const reversi = {
  name: '黑白棋', pane: '#game-reversi', type: 'reversi.state',
  fields: ['board', 'turnId', 'outcome', 'history', 'black', 'white'],
  illegal: { type: 'reversi.place', sq: 0 }, // An opening corner brackets no opponent disc.
  async move(page, state) {
    const square = state.legal[0]
    const cell = page.locator('#reversi-board .rv-cell').nth(square)
    assert.match(await cell.getAttribute('class'), /\blegal\b/)
    await cell.click()
  },
  resign: '#reversi-resign',
}

async function validateBoard(game) {
  const players = await invite()
  await start(game.name, game.pane, players)
  const [initial] = await synchronized(players, game.type, { playing: true, ...(game.prepare ? { phase: 'moving' } : {}) }, game.fields)
  await reject(turnPage(players, initial), game.type, game.illegal)
  let state = initial
  for (let ply = 0; ply < (game.plies || 2); ply++) {
    const mover = turnPage(players, state)
    state = await latest(mover, game.type)
    if (game.prepare) state = await game.prepare(mover, state)
    const before = await Promise.all(players.map(({ page }) => cursor(page)))
    await game.move(mover, state, ply)
    const ending = game.outcome && ply === game.plies - 1
    const expected = ending ? { outcome: game.outcome } : {
      turnId: state.turnId === state[game.first || 'p1Id'] ? (state.blackId || state.p2Id) : state[game.first || 'p1Id'],
    }
    const [next] = await synchronized(players, game.type, expected, game.fields, before)
    assert.ok(next.history.length > (state.history?.length || 0))
    if (game === reversi) assert.equal(next.black + next.white, state.black + state.white + 1)
    state = next
  }
  if (game.resign) {
    const before = await Promise.all(players.map(({ page }) => cursor(page)))
    await players[0].page.locator(game.resign).click()
    const outcome = await players[0].page.waitForFunction(({ type, from }) => window.acceptanceEvents.slice(from).find((e) => e.type === type && e.outcome)?.outcome,
      { type: game.type, from: before[0] }).then((handle) => handle.jsonValue())
    assert.match(outcome, /wins/i)
    await synchronized(players, game.type, { outcome }, game.fields, before)
  } else {
    assert.equal(state.method, 'Checkmate')
  }
  for (const { errors } of players) assert.deepEqual(errors, [])

  for (const mode of ['hotseat', 'bot']) {
    const client = await solo(mode)
    await start(game.name, game.pane, [client])
    let local = await event(client.page, game.type, { playing: true, ...(game.prepare ? { phase: 'moving' } : {}) })
    if (game.prepare && mode === 'bot' && local.turnId === local.blackId) {
      local = await event(client.page, game.type, { phase: 'rolling', turnId: local.whiteId })
    }
    for (let ply = 0; ply < (mode === 'hotseat' ? 2 : 1); ply++) {
      if (game.prepare) local = await game.prepare(client.page, local)
      await game.move(client.page, local, ply)
      const min = mode === 'bot' ? (local.history?.length || 0) + 2 : ply + 1
      await client.page.waitForFunction(({ type, min }) => (window.acceptanceEvents.findLast((e) => e.type === type)?.history?.length || 0) >= min,
        { type: game.type, min })
      local = await latest(client.page, game.type)
    }
    assert.deepEqual(client.errors, [])
    await client.page.context().close()
  }
  return ['illegal move rejected', 'legal play and synchronized turn change on two Chrome clients',
    game.resign ? 'resignation synchronized' : 'Fool’s Mate synchronized', 'hotseat and bot play']
}

async function validateGin() {
  const players = await invite(true)
  const type = 'gin.state'
  const fields = ['phase', 'turnId', 'handCounts', 'discard', 'stockCount', 'scores', 'outcome']
  await start('金拉米', '#game-gin', players)
  const [a, b] = await synchronized(players, type, { phase: 'upcard-offer' }, fields)
  assert.deepEqual(a.handCounts, [10, 10])
  assert.equal(a.stockCount, 31)
  assert.equal(new Set([...a.hand, ...b.hand, ...a.discard]).size, 21)
  assert.ok(!a.oppHand?.length && !b.oppHand?.length)
  let state = a
  for (let pass = 0; pass < 2; pass++) {
    const before = await Promise.all(players.map(({ page }) => cursor(page)))
    await turnPage(players, state).getByRole('button', { name: '跳过', exact: true }).click()
    const target = state.turnId === state.p1Id ? state.p2Id : state.p1Id
    ;[state] = await synchronized(players, type, { phase: pass ? 'draw' : 'upcard-offer', turnId: target }, fields, before)
  }
  const beforeDraw = await Promise.all(players.map(({ page }) => cursor(page)))
  const drawer = turnPage(players, state)
  await drawer.getByRole('button', { name: '摸牌堆', exact: true }).click()
  const drawn = await synchronized(players, type, { phase: 'discard', stockCount: 30 }, fields, beforeDraw)
  assert.equal(drawn.find((item) => item.hand?.length === 11)?.handCounts.reduce((sum, n) => sum + n, 0), 21)
  await reject(drawer, type, { type: 'gin.drawStock' })
  const beforeDiscard = await Promise.all(players.map(({ page }) => cursor(page)))
  await drawer.locator('#gin-board .gin-hand button.gin-card').first().click()
  await drawer.getByRole('button', { name: '弃牌', exact: true }).click()
  const nextTurn = state.turnId === state.p1Id ? state.p2Id : state.p1Id
  const [discarded] = await synchronized(players, type, { phase: 'draw', turnId: nextTurn, handCounts: [10, 10] }, fields, beforeDiscard)
  assert.equal(discarded.discard.length, 2)

  const receiver = turnPage(players, discarded)
  await receiver.locator('#gin-board .gin-pile button.gin-card').click()
  await synchronized(players, type, { phase: 'discard', stockCount: 30 }, fields, beforeDiscard)
  const guest = players[1].page
  const afterDrop = await cursor(guest)
  await players[1].drop()
  await event(guest, 'session.reconnecting', {}, afterDrop)
  await event(guest, 'session.resumed', {}, afterDrop)
  const beforeResume = await Promise.all(players.map(({ page }) => cursor(page)))
  const hand = await latest(receiver, type)
  const cardNumber = hand.hand.find((number) => number !== discarded.discard.at(-1))
  const cardText = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'][cardNumber % 13] + ['♠', '♥', '♦', '♣'][Math.floor(cardNumber / 13)]
  await receiver.locator('#gin-board .gin-hand button.gin-card').filter({ hasText: cardText }).click()
  await receiver.getByRole('button', { name: '弃牌', exact: true }).click()
  await synchronized(players, type, { phase: 'draw', stockCount: 30, handCounts: [10, 10] }, fields, beforeResume)
  for (const { errors } of players) assert.deepEqual(errors.filter((error) => !error.includes('ERR_INTERNET_DISCONNECTED')), [])
  for (const mode of ['hotseat', 'bot']) {
    const local = await solo(mode)
    assert.equal(await card(local.page, '金拉米').locator('.start-btn').count(), 0)
  }
  return ['invite and separate Chrome instances', '10 private cards each and common upcard', 'two opening passes',
    'stock draw and discard, then discard-pile draw', 'reconnect and continue the same hand', 'network-only mode']
}

try {
  for (const game of [chess, backgammon, xiangqi, checkers, reversi]) {
    await run(game.type.split('.')[0], () => validateBoard(game))
  }
  await run('gin', validateGin)
  const basicGames = [
    ['connect4', '四子棋', '#game-c4', '#c4-board [data-col="%"]', [3, 4, 3, 4]],
    ['gomoku', '五子棋', '#game-gomoku', '#gomoku-board button', [112, 113, 127, 128]],
    ['hex', '六角棋', '#game-hex', '#hex-board button', [60, 61, 71, 72]],
    ['dots', '点格棋', '#game-dots', '#dots-board .dots-edge.h', [0, 1, 2, 3]],
    ['weiqi', '围棋', '#game-weiqi', '#weiqi-board button', [60, 61, 71, 72]],
  ]
  for (const [id, title, pane, selector, moves] of basicGames) {
    await run(id, async () => {
      const client = await solo('hotseat')
      const { page, errors } = client
      await start(title, pane, [client])
      const type = `${id}.state`
      let state = await event(page, type, { playing: true })
      for (const [index, square] of moves.entries()) {
        const cell = selector.includes('%') ? page.locator(selector.replace('%', square)).first() : page.locator(selector).nth(square)
        const after = await cursor(page)
        await cell.click()
        const turnId = state.turnId === state.p1Id ? state.p2Id : state.p1Id
        state = await event(page, type, { turnId }, after)
        assert.equal(state.history.length, index + 1)
      }
      assert.deepEqual(errors, [])
      return ['four legal moves with alternating turns in hotseat']
    })
  }
  await run('battleship-bot', async () => {
    const a = await solo('bot')
    await start('海战棋', '#game-bs', [a])
    await a.page.locator('#bs-randomize').click()
    await a.page.locator('#bs-confirm').click()
    const shooting = await event(a.page, 'battleship.state', { phase: 'shooting' })
    assert.deepEqual(shooting.committed, [true, true])
    await a.page.locator('#bs-their button:not([disabled])').first().click()
    await a.page.waitForFunction(() => window.acceptanceEvents.findLast((e) => e.type === 'battleship.state')?.history?.length >= 2)
    assert.deepEqual(a.errors, [])
    return ['fleet commitments on both sides', 'human shot and bot response']
  })

  await run('party-picker', async () => {
    const { page, errors } = await solo('bot')
    await card(page, '五子棋派对').getByRole('button', { name: '2', exact: true }).click()
    await card(page, '五子棋派对').and(page.locator('.clickable')).click()
    await page.locator('#gomokup-board').waitFor({ state: 'visible' })
    await page.locator('#gomokup-board button').first().click()
    await page.waitForFunction(() => document.querySelectorAll('#gomokup-board .gp-stone').length >= 2)
    await page.locator('#btn-back').click()
    await page.locator('#game-picker').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#game-picker .game-card').count(), 1, 'unregistered games remained in the Party picker')
    await page.locator('#btn-leave').click()
    await page.locator('#btn-solo:enabled').waitFor()
    await page.locator('#btn-solo').click()
    await start('海战棋', '#game-bs', [{ page }])
    assert.deepEqual(errors, [])
    return ['human move and bot response', 'only registered games after returning to the Party picker', 'Battleship available after leaving Party']
  })

  await run('battleship-network', async () => {
    const players = await invite()
    await start('海战棋', '#game-bs', players)
    const type = 'battleship.state'
    const fields = ['phase', 'turnId', 'committed', 'reveals', 'sunk', 'outcome', 'history']
    for (const { page } of players) {
      await page.locator('#bs-randomize').click()
      await page.locator('#bs-confirm').click()
    }
    let [state] = await synchronized(players, type, { phase: 'shooting', committed: [true, true] }, fields)
    for (let shot = 0; shot < 2; shot++) {
      const mover = turnPage(players, state)
      const before = await Promise.all(players.map(({ page }) => cursor(page)))
      await mover.locator('#bs-their button').nth(shot).click()
      const last = await mover.waitForFunction(({ type, from, count }) => window.acceptanceEvents.slice(from)
        .find((e) => e.type === type && e.history?.length === count),
      { type, from: before[players.findIndex(({ page }) => page === mover)], count: shot + 1 }).then((handle) => handle.jsonValue())
      ;[state] = await synchronized(players, type, { history: last.history }, fields, before)
    }
    await players[0].page.locator('#bs-resign').click()
    await synchronized(players, type, { phase: 'over' }, fields)
    for (const { errors } of players) assert.deepEqual(errors, [])
    const local = await solo('hotseat')
    assert.equal(await card(local.page, '海战棋').locator('.start-btn').count(), 0)
    return ['both fleets placed and committed', 'two shots and matching public state', 'resignation synchronized', 'hotseat unavailable']
  })

  await run('chat', async () => {
    const [a, b] = await invite()
    for (const [sender, receiver, message] of [[a, b, 'alpha to bravo'], [b, a, 'bravo to alpha']]) {
      await command(sender.page, { type: 'chat.say', text: message })
      await event(receiver.page, 'chat.msg', { text: message })
    }
    assert.deepEqual([...a.errors, ...b.errors], [])
    return ['encrypted chat delivery in both directions']
  })

  await run('party-network', async () => {
    const players = await invite()
    const [a, b] = players
    await start('五子棋派对', '#game-gomokup', players)
    await b.page.getByRole('button', { name: '入座', exact: true }).click()
    await a.page.getByRole('button', { name: '开始游戏 ▶', exact: true }).click()
    const type = 'gomokup.state'
    const fields = ['board', 'seats', 'turnId', 'winnerId', 'outcome', 'history']
    let [state] = await synchronized(players, type, { playing: true, lobby: false }, fields)
    for (const [index, square] of [112, 113].entries()) {
      const before = await Promise.all(players.map(({ page }) => cursor(page)))
      const mover = turnPage(players, state)
      await mover.locator('#gomokup-board button').nth(square).click()
      const target = state.seats.find((id) => id !== state.turnId)
      ;[state] = await synchronized(players, type, { turnId: target }, fields, before)
      assert.equal(state.history.length, index + 1)
    }
    for (const { errors } of players) assert.deepEqual(errors, [])
    return ['two invited participants claim seats and begin', 'two legal moves and matching boards']
  })
} finally {
  await Promise.all(clients.map((browser) => browser.close()))
  if (output) await writeFile(output, JSON.stringify({ origin: base.origin, results }, null, 2) + '\n')
}

if (!results.length || results.some((result) => result.result === 'fail')) process.exitCode = 1
