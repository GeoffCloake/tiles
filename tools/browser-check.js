// tools/browser-check.js
// End-to-end check of the game in headless Chromium (Playwright): local
// games (rules, rotations, game over, New Game), seeded replay, save/restore,
// turn timer, a full 2-player online match through sync.php (host + guest,
// reload, Play Again, forced mismatch) and an AI game.
//
// Dev-only; nothing in the game loads it.
//   php -S 127.0.0.1:8123 -t .          (from the repo root, PHP 8.x)
//   npm i -D playwright && npx playwright install chromium   (once)
//   node tools/browser-check.js [all|seed|restore|local|timer|online|ai] [port]
//
// It exposes the Game instance to the page by rewriting main.js in flight
// (window.__game); the source itself is unchanged.
const { chromium } = require('playwright');
const MODE = process.argv[2] || 'all';
const PORT = process.argv[3] || '8123';
const BASE = `http://127.0.0.1:${PORT}/index.html`;

let failures = 0;
const fail = (m) => { failures++; console.log('  FAIL: ' + m); };
const ok = (m) => console.log('  ok: ' + m);

async function newPage(browser, label) {
  const ctx = await browser.newContext();
  // Expose the Game instance for driving (test-only, not in the source).
  await ctx.route(/assets\/js\/main\.js/, async (route) => {
    const resp = await route.fetch();
    let body = await resp.text();
    body = body.replace('await game.initialize();', 'window.__game = game; await game.initialize();');
    await route.fulfill({ response: resp, body, headers: { ...resp.headers(), 'content-type': 'application/javascript' } });
  });
  const page = await ctx.newPage();
  page._errors = [];
  page.on('console', (m) => { if (m.type() === 'warning' && m.text().startsWith('[online]')) page._errors.push(`[${label}] ${m.text()}`); });
  page.on('pageerror', (e) => page._errors.push(`[${label}] pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Permissions policy violation: unload/.test(m.text())) page._errors.push(`[${label}] console: ${m.text()}`); });
  page.on('dialog', (d) => d.dismiss());
  await page.goto(BASE);
  await page.waitForFunction(() => !!window.__game?.setupManager);
  return page;
}

// In-page helpers installed once per page.
async function install(page) {
  await page.evaluate(() => {
    window.__t = {
      // Check every rule-valid cell in every rotation is accepted by isValidPlacement
      // and that rotateTile's highlight list matches the ruleset.
      checkRotations() {
        const g = window.__game, gs = g.gameState;
        const p = gs.getCurrentPlayer();
        const errs = [];
        const before = JSON.stringify(gs.state);
        for (const tile of p.tiles) {
          gs.selectTile(tile);
          for (let r = 0; r < 4; r++) {
            const expect = gs.ruleset.getValidMoves(gs, { ...tile, rotation: r }).map(m => `${m.x},${m.y}`).sort().join(' ');
            const viaGs = gs.getValidMoves(gs.selectedTile).map(m => `${m.x},${m.y}`).sort().join(' ');
            if (expect !== viaGs) errs.push(`rot ${r}: gs.getValidMoves differs`);
            for (const m of gs.ruleset.getValidMoves(gs, { ...tile, rotation: r })) {
              if (!gs.ruleset.isValidPlacement(gs, m, { ...tile, rotation: r })) errs.push(`rot ${r} ${m.x},${m.y} not placeable`);
              gs.scoringSystem.calculateScore(gs, m, { ...tile, rotation: r });
            }
            gs.rotateTile();
          }
        }
        gs.selectedTile = null; gs.currentRotation = 0;
        if (JSON.stringify(gs.state) !== before) errs.push('rules/scoring changed the state');
        return errs;
      },
      // Play one move for the current player by clicking the board. Returns 'placed' | 'skipped' | 'ended'.
      playOne() {
        const g = window.__game, gs = g.gameState;
        if (gs._ended) return 'ended';
        const p = gs.getCurrentPlayer();
        for (const tile of p.tiles) {
          for (let r = 0; r < 4; r++) {
            const moves = gs.ruleset.getValidMoves(gs, { ...tile, rotation: r });
            if (!moves.length) continue;
            const m = moves[Math.floor(moves.length / 2)];
            gs.selectTile(tile);
            for (let k = 0; k < r; k++) gs.rotateTile();
            const idx = m.y * gs.boardSize + m.x;
            document.querySelectorAll('#board .tile')[idx].click();
            return 'placed';
          }
        }
        document.getElementById('skip-turn').click();
        return 'skipped';
      },
      summary() {
        const gs = window.__game.gameState;
        return JSON.stringify({
          board: gs.boardState.map(r => r.map(c => c ? `${c.id}:${c.rotation || 0}:${c.claimed ? 1 : 0}:${c.backgroundColor || ''}` : '.')),
          players: gs.playerManager.players.map(p => ({ id: p.id, s: p.score, b: p.bonusScore, t: p.tiles.map(t => t.id) })),
          cur: gs.playerManager.currentPlayerIndex, ended: !!gs._ended,
        });
      },
    };
  });
}

function streetsConfig(extra = {}) {
  return {
    boardSize: 9, rackSize: 5, tileSet: 'streets', ruleset: 'basic',
    initialTiles: { type: 'arrangement', style: 'border-bonus' },
    enableTimer: false, timeLimit: 60,
    players: [{ name: 'A' }, { name: 'B' }],
    specialStartTiles: { count: 1, type: 'centreSquare' },
    ...extra,
  };
}

async function startLocal(page, cfg) {
  await page.evaluate((cfg) => {
    const g = window.__game;
    const base = g.setupManager.buildConfig(cfg.players.length);
    return g.startGame({ ...base, ...cfg, tournament: null });
  }, cfg);
  await install(page);
}

async function testLocal(browser) {
  console.log('LOCAL');
  for (const [name, cfg] of [
    ['streets border-bonus', streetsConfig()],
    ['streets random starters', streetsConfig({ initialTiles: { type: 'random', count: 5 }, specialStartTiles: null })],
    ['shapes', { boardSize: 7, rackSize: 5, tileSet: 'shapes', ruleset: 'basic', initialTiles: { type: 'random', count: 3 }, players: [{ name: 'A' }, { name: 'B' }], enableTimer: false }],
  ]) {
    const page = await newPage(browser, name);
    await startLocal(page, cfg);
    let rotErrs = [], n = 0, last;
    for (; n < 400; n++) {
      if (n % 5 === 0) rotErrs.push(...await page.evaluate(() => window.__t.checkRotations()));
      last = await page.evaluate(() => window.__t.playOne());
      if (last === 'ended') break;
      await page.waitForTimeout(5);
    }
    const ended = await page.evaluate(() => !!window.__game.gameState._ended);
    const modal = await page.evaluate(() => document.getElementById('game-end-modal').style.display);
    const scores = await page.evaluate(() => window.__game.gameState.playerManager.players.map(p => p.score));
    const claims = await page.evaluate(() => {
      const gs = window.__game.gameState;
      const claimed = gs.boardState.flat().filter(t => t?.claimed).length;
      const coloured = gs.boardState.flat().filter(t => t?.isBonusTile && t.claimed && t.backgroundColor).length;
      const keys = [...new Set(gs.playerManager.players.flatMap(p => Object.keys(p.tally)))].sort().join(',');
      return `claimed ${claimed}, connected ${coloured}, tally: ${keys}`;
    });
    console.log(`  info: ${name}: ${claims}`);
    ended && modal !== 'none' ? ok(`${name}: ended after ${n} turns, scores ${scores}`) : fail(`${name}: not ended (${n} turns)`);
    rotErrs.length ? fail(`${name}: rotation errors ${rotErrs.slice(0, 3)}`) : ok(`${name}: rotations consistent`);
    page._errors.length ? fail(`${name}: ${page._errors.slice(0, 3).join(' | ')}`) : ok(`${name}: no console errors`);

    // New Game starts clean
    await page.evaluate(() => { document.getElementById('game-end-modal').style.display = 'none'; return window.__game.newGame(); });
    const clean = await page.evaluate(() => {
      const gs = window.__game.gameState;
      return gs.playerManager.players.every(p => p.score === 0) && !gs._ended;
    });
    clean ? ok(`${name}: New Game clean`) : fail(`${name}: New Game not clean`);
    await page.context().close();
  }
}

async function testAI(browser) {
  console.log('AI');
  const page = await newPage(browser, 'ai');
  await startLocal(page, streetsConfig({ boardSize: 7, players: [{ name: 'N', ai: 'normal' }, { name: 'H', ai: 'hard' }] }));
  try {
    await page.waitForFunction(() => window.__game.gameState._ended, null, { timeout: 180000 });
    const scores = await page.evaluate(() => window.__game.gameState.playerManager.players.map(p => p.score));
    ok(`AI game ended, scores ${scores}`);
  } catch { fail('AI game did not end in 180s'); }
  page._errors.length ? fail(page._errors.slice(0, 3).join(' | ')) : ok('AI: no console errors');
  await page.context().close();
}

async function testTimer(browser) {
  console.log('TIMER');
  const page = await newPage(browser, 'timer');
  await startLocal(page, streetsConfig({ enableTimer: true, timeLimit: 3 }));
  const cur0 = await page.evaluate(() => window.__game.gameState.playerManager.currentPlayerIndex);
  await page.waitForTimeout(4200);
  const cur1 = await page.evaluate(() => window.__game.gameState.playerManager.currentPlayerIndex);
  cur1 !== cur0 ? ok('timer expiry passed the turn') : fail('timer expiry did not pass the turn');
  await page.evaluate(() => window.__t.playOne());
  await page.waitForTimeout(600);
  const txt = await page.evaluate(() => document.getElementById('turn-timer')?.textContent);
  /3s|2s/.test(txt) ? ok(`full turn after place (${txt})`) : fail(`timer after place shows "${txt}"`);
  await page.evaluate(() => document.getElementById('skip-turn').click());
  await page.waitForTimeout(300);
  const txt2 = await page.evaluate(() => document.getElementById('turn-timer')?.textContent);
  /3s/.test(txt2) ? ok(`full turn after skip (${txt2})`) : fail(`timer after skip shows "${txt2}"`);
  page._errors.length ? fail(page._errors.slice(0, 3).join(' | ')) : ok('timer: no console errors');
  await page.context().close();
}

async function waitSynced(host, guest, timeout = 8000) {
  const t0 = Date.now();
  let a, b;
  while (Date.now() - t0 < timeout) {
    a = await host.evaluate(() => window.__t.summary());
    b = await guest.evaluate(() => window.__t.summary());
    if (a === b) return true;
    await host.waitForTimeout(250);
  }
  return false;
}

async function testOnline(browser) {
  console.log('ONLINE');
  const host = await newPage(browser, 'host');
  // Host uses the setup form defaults; set streets border-bonus via the form selects if present.
  await host.evaluate(() => { document.getElementById('online-name').value = 'Hosty'; return window.__game.online.host(); });
  await host.waitForFunction(() => window.__game.online.code);
  const code = await host.evaluate(() => window.__game.online.code);
  const guest = await newPage(browser, 'guest');
  await guest.evaluate((code) => {
    document.getElementById('online-name').value = 'Guesty';
    document.getElementById('online-join-code').value = code;
    return window.__game.online.join();
  }, code);
  await host.waitForFunction(() => window.__game.online.roster.length >= 2, null, { timeout: 8000 });
  await host.evaluate(() => window.__game.online.startMatch());
  await guest.waitForFunction(() => window.__game.gameState && window.__game.online.status === 'playing', null, { timeout: 8000 });
  await install(host); await install(guest);
  const spy = (pg) => pg.evaluate(() => {
    const om = window.__game.online; const orig = om._replayMoves.bind(om);
    om._replays = { ok: 0, no: 0 };
    om._replayMoves = (...a) => { const r = orig(...a); om._replays[r ? 'ok' : 'no']++; return r; };
  });
  await spy(guest); await spy(host);
  (await waitSynced(host, guest)) ? ok(`room ${code}: start synced`) : fail('start not synced');

  let moves = 0, reloaded = false, desync = 0;
  for (let i = 0; i < 300; i++) {
    const ended = await host.evaluate(() => !!window.__game.gameState._ended);
    if (ended) break;
    const turn = await host.evaluate(() => window.__game.gameState.playerManager.currentPlayerIndex);
    const mover = turn === 0 ? host : guest;
    await mover.evaluate(() => window.__t.playOne());
    moves++;
    if (!(await waitSynced(host, guest))) { desync++; if (desync < 3) fail(`desync after move ${moves}`); }
    if (!reloaded && await guest.evaluate(() => Object.keys(window.__game.gameState.bestPaths || {}).length > 0)) {
      reloaded = true;
      const before = await guest.evaluate(() => JSON.stringify(window.__game.gameState.bestPaths || null));
      await guest.reload();
      await guest.waitForFunction(() => window.__game?.gameState && window.__game.online.status === 'playing', null, { timeout: 10000 });
      await install(guest); await spy(guest);
      const after = await guest.evaluate(() => JSON.stringify(window.__game.gameState.bestPaths || null));
      (await waitSynced(host, guest)) ? ok('guest reload resynced') : fail('guest reload did not resync');
      before === after ? ok(`guest path progress kept across reload: ${before}`) : console.log(`  note: guest path progress changed on reload: ${before} -> ${after}`);
    }
  }
  const rg = await guest.evaluate(() => window.__game.online._replays);
  const rh = await host.evaluate(() => window.__game.online._replays);
  (rg.no === 0 && rg.ok > 5 && rh.no === 0) ? ok(`moves replayed and verified (guest ${rg.ok}, host ${rh.ok}, fallbacks 0)`) : fail(`replay counts guest ${JSON.stringify(rg)} host ${JSON.stringify(rh)}`);
  const ended = await guest.evaluate(() => !!window.__game.gameState._ended);
  ended ? ok(`online game ended after ${moves} moves, both in sync`) : fail('online game did not end');
  await guest.waitForFunction(() => document.getElementById('game-end-modal').style.display !== 'none', null, { timeout: 8000 }).then(() => ok('guest saw game-end modal'), () => fail('guest no game-end modal'));

  // Play Again
  await host.evaluate(() => window.__game.online.restartMatch());
  const gotNew = await guest.waitForFunction(() => !window.__game.gameState._ended && document.getElementById('game-end-modal').style.display === 'none', null, { timeout: 10000 }).then(() => true, () => false);
  gotNew ? ok('guest reset on Play Again') : fail('guest did not reset on Play Again');
  await install(guest);
  (await waitSynced(host, guest)) ? ok('Play Again synced') : fail('Play Again not synced');
  // One move into the new game
  await host.evaluate(() => window.__t.playOne());
  (await waitSynced(host, guest)) ? ok('first move of rematch synced') : fail('rematch move not synced');

  // Forced mismatch: corrupt the non-mover's copy; the next remote move must
  // fail verification there and that device must adopt the pushed state.
  const t2 = await host.evaluate(() => window.__game.gameState.playerManager.currentPlayerIndex);
  const mover2 = t2 === 0 ? host : guest, other2 = t2 === 0 ? guest : host;
  await other2.evaluate(() => { window.__game.gameState.state.players[0].score += 1000; });
  const errsBefore = other2._errors.length;
  await mover2.evaluate(() => window.__t.playOne());
  (await waitSynced(host, guest)) ? ok('forced mismatch self-healed') : fail('forced mismatch not healed');
  const healedWarn = other2._errors.slice(errsBefore).some(e => e.includes('state differs'));
  healedWarn ? ok('mismatch was detected and logged') : fail('mismatch not detected');
  const sc = await host.evaluate(() => window.__game.gameState.state.players[0].score);
  sc < 1000 ? ok('corrupted copy replaced by the mover\'s state') : fail('corruption survived');
  other2._errors = other2._errors.filter(e => !e.includes('state differs'));

  const errs = [...host._errors, ...guest._errors];
  errs.length ? fail(errs.slice(0, 4).join(' | ')) : ok('online: no console errors');
  await host.context().close(); await guest.context().close();
}

async function testSeed(browser) {
  console.log('SEED');
  const page = await newPage(browser, 'seed');
  const cfg = streetsConfig({ seed: 12345, initialTiles: { type: 'random', count: 5 } });
  await startLocal(page, cfg);
  const a = await page.evaluate(() => window.__t.summary());
  await startLocal(page, cfg);
  const b = await page.evaluate(() => window.__t.summary());
  await startLocal(page, { ...cfg, seed: 999 });
  const c = await page.evaluate(() => window.__t.summary());
  a === b ? ok('same seed: identical racks and starter tiles') : fail('same seed differs');
  a !== c ? ok('different seed differs') : fail('different seed identical');
  // Same seed + same moves -> same game
  const play = async () => { await startLocal(page, cfg); for (let i = 0; i < 20; i++) await page.evaluate(() => window.__t.playOne()); return page.evaluate(() => window.__t.summary()); };
  (await play()) === (await play()) ? ok('same seed + same moves: identical after 20 moves') : fail('replay diverged');
  // Replay: same seed + config, then dispatch the logged moves -> identical state.
  await startLocal(page, cfg);
  for (let i = 0; i < 30; i++) await page.evaluate(() => window.__t.playOne());
  await page.evaluate(() => document.getElementById('skip-turn').click());
  const orig = await page.evaluate(() => ({ state: JSON.stringify(window.__game.gameState.state), log: window.__game.gameState.state.log }));
  await startLocal(page, cfg);
  const replayed = await page.evaluate((log) => {
    const gs = window.__game.gameState;
    for (const m of log) { const r = gs.dispatch(m); if (!r.ok) return 'rejected: ' + r.error; }
    return JSON.stringify(gs.state);
  }, orig.log);
  const strip = (j) => { const o = JSON.parse(j); delete o.gameId; return JSON.stringify(o); };
  replayed.startsWith('rejected') ? fail('replay ' + replayed)
    : strip(replayed) === strip(orig.state) ? ok(`replay of ${orig.log.length} logged moves gives identical state`) : fail('replay state differs');
  const rej = await page.evaluate(() => {
    const gs = window.__game.gameState, cur = gs.state.currentPlayerIndex;
    const other = gs.state.players[(cur + 1) % 2].tiles[0];
    const a = gs.dispatch({ type: 'place', player: (cur + 1) % 2, tileId: other.id, rotation: 0, x: 4, y: 4 });
    let ex = 0, ey = 0;
    outer: for (ey = 0; ey < gs.boardSize; ey++) for (ex = 0; ex < gs.boardSize; ex++) if (!gs.boardState[ey][ex]) break outer;
    const b = gs.dispatch({ type: 'place', player: cur, tileId: other.id, rotation: 0, x: ex, y: ey });
    let ox = 0, oy = 0;
    outer2: for (oy = 0; oy < gs.boardSize; oy++) for (ox = 0; ox < gs.boardSize; ox++) if (gs.boardState[oy][ox]) break outer2;
    const c = gs.dispatch({ type: 'place', player: cur, tileId: gs.state.players[cur].tiles[0].id, rotation: 0, x: ox, y: oy });
    return [a.error, b.error, c.error].join(' / ');
  });
  rej === 'Not your turn / Tile not in rack / Position already occupied' ? ok('bad moves rejected: ' + rej) : fail('bad move handling: ' + rej);
  page._errors.length ? fail(page._errors.slice(0, 3).join(' | ')) : ok('seed: no console errors');
  await page.context().close();
}

async function testRestore(browser) {
  console.log('RESTORE');
  const cfgs = [
    ['streets border-bonus', streetsConfig({ players: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] })],
    ['shapes', { boardSize: 7, rackSize: 5, tileSet: 'shapes', ruleset: 'basic', initialTiles: { type: 'random', count: 3 }, players: [{ name: 'A' }, { name: 'B' }], enableTimer: false }],
  ];
  for (const [name, cfg] of cfgs) {
    const a = await newPage(browser, 'restore-a');
    await startLocal(a, cfg);
    for (let i = 0; i < 15; i++) await a.evaluate(() => window.__t.playOne());
    const saved = await a.evaluate(() => window.__game.serializeGame());
    for (let i = 0; i < 15; i++) await a.evaluate(() => window.__t.playOne());
    const finalA = await a.evaluate(() => JSON.stringify(window.__game.gameState.state));

    const b = await newPage(browser, 'restore-b');
    const restored = await b.evaluate((json) => window.__game.restoreGame(json), saved);
    await install(b);
    const same = await b.evaluate((json) => JSON.stringify(window.__game.gameState.state) === JSON.stringify(JSON.parse(json)), saved);
    const cells = await b.evaluate(() => [...document.querySelectorAll('#board .tile canvas')].length);
    for (let i = 0; i < 15; i++) await b.evaluate(() => window.__t.playOne());
    const finalB = await b.evaluate(() => JSON.stringify(window.__game.gameState.state));
    restored && same ? ok(`${name}: restored mid-game state identical (${saved.length} bytes, ${cells} tiles drawn)`) : fail(`${name}: restore differs`);
    finalA === finalB ? ok(`${name}: 15 more moves after restore match the original game`) : fail(`${name}: diverged after restore`);
    const errs = [...a._errors, ...b._errors];
    errs.length ? fail(errs.slice(0, 3).join(' | ')) : ok(`${name}: restore no console errors`);
    await a.context().close(); await b.context().close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    if (MODE === 'seed' || MODE === 'all') await testSeed(browser);
    if (MODE === 'restore' || MODE === 'all') await testRestore(browser);
    if (MODE === 'local' || MODE === 'all') await testLocal(browser);
    if (MODE === 'timer' || MODE === 'all') await testTimer(browser);
    if (MODE === 'online' || MODE === 'all') await testOnline(browser);
    if (MODE === 'ai' || MODE === 'all') await testAI(browser);
  } catch (e) { fail('harness error: ' + e.stack); }
  await browser.close();
  console.log(failures ? `${failures} FAILURE(S)` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
})();
