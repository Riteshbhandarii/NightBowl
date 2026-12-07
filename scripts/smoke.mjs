/* ============================================================
   nightbowl smoke test

   Drives a real headless Chrome over the DevTools protocol and checks the
   things that break silently:

     - the scene throws during construction (renders a "scene error" panel,
       logs one line, and otherwise looks like a normal page)
     - a non-finite value leaks into a character rig (renders as a vanished
       or mangled person and throws nothing at all)
     - the intro never completes, so the site stays unusable
     - the director never fires, so the stall is a still life

   Usage:  node scripts/smoke.mjs [--url http://localhost:4321]
   Env:    CHROME_PATH   explicit browser binary
           SMOKE_FLAGS   extra Chrome flags (CI uses swiftshader)
   ============================================================ */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const URL_ = arg('--url', 'http://localhost:4321');
// Use Chrome's private DevToolsActivePort file, never a guessed shared port.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Navigation pins that do not currently sit on the object they label. Listing
// them keeps the check honest about what is broken instead of loosening it for
// everyone: anything not named here has to be on target at every viewport.
const PIN_DRIFT = {};
const fmtRect = (r) => `${Math.round(r.left)},${Math.round(r.top)}-${Math.round(r.right)},${Math.round(r.bottom)}`;

/* The navigation pins are DOM buttons re-positioned every frame from a point in
   the 3D scene. They can slide off the object they name, or land on top of each
   other so one is unclickable, and neither shows up as an error. Called from
   both viewport passes; the book must be closed, because the scene hides every
   pin while it is open. */
async function checkPins({ evaluate }, where) {
  let pinState = null;
  for (let i = 0; i < 24 && !pinState?.pins?.length; i++) {
    pinState = await evaluate('window.__nightbowl.auditPins()');
    if (!pinState?.pins?.length) await sleep(250);
  }
  const shownPins = (pinState?.pins || []).filter((pin) => pin.shown);
  check(`${where}: navigation pins are built`, (pinState?.pins || []).length > 0);
  check(`${where}: at least one pin is on screen`, shownPins.length > 0,
    `shown=${shownPins.map((pin) => pin.key).join(',') || 'none'}`);

  // A pin is anchored when its rect overlaps the screen-space box of the object
  // it labels. PIN_DRIFT lists the pins that do not manage that today, so the
  // ones that do cannot quietly join them.
  for (const pin of shownPins) {
    const known = PIN_DRIFT[pin.key];
    if (known) {
      // Failing when a listed pin comes back on target is deliberate: the entry
      // is now lying about the scene and has to go, or that pin is unprotected
      // forever. The message says exactly that rather than reporting a drift
      // that is no longer there.
      check(`${where}: ${pin.key} pin drift is unchanged`, !pin.onTarget,
        pin.onTarget
          ? `now on target — ${known} looks fixed, delete the ${pin.key} entry from PIN_DRIFT`
          : `still drifting, tracked by ${known}`);
    } else {
      check(`${where}: ${pin.key} pin sits on what it labels`, pin.onTarget,
        `pin=${fmtRect(pin.rect)} object=${pin.target ? fmtRect(pin.target) : 'off screen'}`);
    }
  }

  // Two pins on top of each other means one of them cannot be clicked.
  const collisions = [];
  for (let i = 0; i < shownPins.length; i++) {
    for (let j = i + 1; j < shownPins.length; j++) {
      const a = shownPins[i].rect, b = shownPins[j].rect;
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (overlapX > 0 && overlapY > 0) {
        collisions.push(`${shownPins[i].key}/${shownPins[j].key}`
          + ` ${Math.round(overlapX)}x${Math.round(overlapY)}px`);
      }
    }
  }
  check(`${where}: pins do not overlap each other`, collisions.length === 0, collisions.join(', '));

  // A hidden pin is only acceptable if its anchor really is outside the band the
  // scene draws pins in. Hiding one that is plainly on screen would mean a
  // section became unreachable from the 3D view.
  const wronglyHidden = (pinState?.pins || []).filter((pin) => {
    if (pin.shown) return false;
    const { x, y, behind } = pin.anchor;
    const w = pinState.viewport.width, h = pinState.viewport.height;
    return !(behind || x < 40 || x > w - 40 || y < 74 || y > h - 40);
  });
  check(`${where}: hidden pins are hidden because they are off screen`, wronglyHidden.length === 0,
    wronglyHidden.map((pin) => `${pin.key}@${Math.round(pin.anchor.x)},${Math.round(pin.anchor.y)}`).join(', '));
}

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
].filter(Boolean);

function findChrome() {
  for (const p of CANDIDATES) if (existsSync(p)) return p;
  throw new Error('No Chrome binary found. Set CHROME_PATH.');
}

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? '  — ' + detail : ''}`);
  if (!ok) failures.push(name + (detail ? ': ' + detail : ''));
};

async function session(flags, run) {
  let port = 0;
  const profile = mkdtempSync(join(tmpdir(), 'nightbowl-smoke-'));
  const chrome = spawn(findChrome(), [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,800',
    ...(process.env.SMOKE_FLAGS ? process.env.SMOKE_FLAGS.split(' ') : []),
    ...flags,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  // Keep Chrome's own output. If it fails to start, that output is the only
  // thing that says why, and discarding it turns a five minute fix into a
  // guessing game against CI.
  let chromeLog = '';
  const keep = (d) => { chromeLog = (chromeLog + d).slice(-4000); };
  chrome.stdout.on('data', keep);
  chrome.stderr.on('data', keep);
  let exited = null;
  chrome.on('exit', (code, sig) => { exited = `exit=${code} signal=${sig}`; });

  let target = null;
  for (let i = 0; i < 120 && !target && exited === null; i++) {
    await sleep(500);
    try {
      port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch { /* not up yet */ }
  }
  // A leftover browser from a previous run answers with a page already
  // navigated somewhere. Refuse it rather than measure the wrong thing.
  if (target && !/^(about:blank|chrome:\/\/new-tab-page)/.test(target.url || '')) {
    chrome.kill('SIGKILL');
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw new Error(`Port ${port} is already serving a different Chrome (target url ${target.url}).`
      + ' Close stray headless Chrome processes and run again.');
  }
  if (!target) {
    chrome.kill('SIGKILL');
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw new Error(
      `Chrome never exposed a debugging target on port ${port}`
      + (exited ? ` (process ${exited})` : ' (still running)')
      + (chromeLog ? `\n--- chrome output ---\n${chromeLog.trim()}` : '\n(no output captured)')
    );
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });

  let id = 0;
  const pending = new Map();
  const eventHandlers = new Map();
  const errors = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    for (const handler of eventHandlers.get(m.method) || []) handler(m.params);
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push(d.exception?.description || d.text);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const on = (method, handler) => {
    const handlers = eventHandlers.get(method) || [];
    handlers.push(handler);
    eventHandlers.set(method, handlers);
  };
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) {
      const detail = r.result.exceptionDetails;
      throw new Error(detail.exception?.description || detail.text);
    }
    return r.result?.result?.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');

  try {
    await run({ send, evaluate, on, errors });
  } finally {
    ws.close();
    chrome.kill('SIGKILL');
    // Chrome keeps writing to its profile for a moment after the signal, so give
    // it time and never let tidying up decide whether the run passed.
    await sleep(500);
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp dir */ }
  }
}

async function load({ send, evaluate }) {
  await evaluate(`(() => { try { sessionStorage.removeItem('nightbowl:seated-this-visit'); } catch {} })()`);
  await send('Page.navigate', { url: `${URL_}/?nbtest=1` });
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    // The Scene script executes before MenuBook appears later in the document.
    // Waiting only for the scene handle races the HTML parser on slower runs.
    if (await evaluate(`!!window.__nightbowl
      && document.readyState === 'complete'
      && !!document.getElementById('book')`)) return true;
    const msg = await evaluate(`document.getElementById('loading')?.textContent || ''`);
    if (/scene error/i.test(msg)) return false;
  }
  return false;
}

async function loadPage({ send, evaluate }, path, readySelector) {
  await send('Page.navigate', { url: new URL(path, URL_).href });
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (await evaluate(`document.readyState === 'complete'
      && !!document.querySelector(${JSON.stringify(readySelector)})`)) return true;
  }
  return false;
}

console.log(`\nnightbowl smoke test → ${URL_}\n`);

// ---- pass 0: the menu must not wait for the scene module ----
console.log('menu before scene');
await session(['--force-prefers-reduced-motion'], async (ctx) => {
  const { send, evaluate, on, errors } = ctx;
  let sceneRequestId = null;
  on('Fetch.requestPaused', ({ requestId }) => { sceneRequestId = requestId; });
  await send('Fetch.enable', {
    patterns: [{ urlPattern: '*Scene.astro*', requestStage: 'Request' }],
  });
  await send('Page.navigate', { url: `${URL_}/?nbtest=1&delayed-scene=1` });

  let menuParsed = false;
  for (let i = 0; i < 40 && !(sceneRequestId && menuParsed); i++) {
    await sleep(100);
    // The book's opening tag arrives before its inline controller. Let HTML
    // parsing finish while the scene request stays held, then interact.
    menuParsed = await evaluate(`document.readyState !== 'loading'
      && !!document.getElementById('book')
      && !!document.querySelector('.topbar [data-open="menu"]')`);
  }
  check('scene bundle is held before it executes', !!sceneRequestId);
  check('menu markup arrives while the scene bundle is held', menuParsed);

  if (sceneRequestId && menuParsed) {
    const opened = await evaluate(`(() => {
      const opener = document.querySelector('.topbar [data-open="menu"]');
      opener.focus();
      opener.click();
      const book = document.getElementById('book');
      return {
        open: book.classList.contains('open') && book.classList.contains('flipped'),
        active: document.querySelector('#tabs .active')?.dataset.tab,
        content: document.getElementById('pageLeft').textContent.trim().length
          + document.getElementById('pageRight').textContent.trim().length,
        openerText: opener.textContent.trim(),
      };
    })()`);
    // MenuBook moves focus on a 260ms timer (after the open transition starts).
    // A single read at 300ms left 40ms of slack, which a busy runner can miss,
    // so poll; a dialog that never takes focus still fails after 2s.
    opened.focused = false;
    for (let i = 0; i < 20 && !opened.focused; i++) {
      await sleep(100);
      opened.focused = await evaluate(`document.activeElement?.id === 'bookClose'`);
    }
    check('menu opens with content before the scene executes',
      opened.open && opened.active === 'menu' && opened.content > 0,
      JSON.stringify(opened));
    check('early menu moves focus into the dialog', opened.focused);

    const controls = await evaluate(`(() => {
      const page = document.getElementById('pageRight');
      const before = page.textContent.trim();
      page.querySelector('.pageflip-hint')?.click();
      const turned = page.textContent.trim() !== before;
      document.querySelector('#tabs [data-tab="bill"]').click();
      const tab = document.querySelector('#tabs .active')?.dataset.tab;
      const content = page.textContent.trim();
      const focusable = document.getElementById('book')
        .querySelectorAll('button, a[href], [tabindex]');
      focusable[focusable.length - 1].focus();
      document.getElementById('book').dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Tab', bubbles: true, cancelable: true,
      }));
      return {
        turned,
        tab,
        content: content.length,
        focusWrapped: document.activeElement?.id === 'bookClose',
      };
    })()`);
    check('early menu tabs and page turn work',
      controls.turned && controls.tab === 'bill' && controls.content > 0,
      JSON.stringify(controls));
    check('early menu traps keyboard focus', controls.focusWrapped);

    const closed = await evaluate(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return {
        closed: !document.getElementById('book').classList.contains('open'),
        focusRestored: document.activeElement === document.querySelector('.topbar [data-open="menu"]'),
      };
    })()`);
    check('early menu closes and restores focus', closed.closed && closed.focusRestored,
      JSON.stringify(closed));

    await evaluate(`document.querySelector('.topbar [data-open="menu"]').click()`);
    await send('Fetch.continueRequest', { requestId: sceneRequestId });
    await send('Fetch.disable');
    let booted = false;
    for (let i = 0; i < 40 && !booted; i++) {
      await sleep(500);
      booted = await evaluate(`!!window.__nightbowl`);
    }
    check('scene still initialises after the early menu interaction', booted);
    let synced = null;
    for (let i = 0; i < 20 && !synced?.pinsHidden; i++) {
      await sleep(100);
      synced = await evaluate(`(() => {
        const pins = window.__nightbowl?.auditPins().pins || [];
        return {
          bookOpen: document.getElementById('book').classList.contains('open'),
          pinsHidden: pins.length > 0 && pins.every((pin) => !pin.shown),
        };
      })()`);
    }
    check('late scene boot inherits the open book state', synced.bookOpen && synced.pinsHidden,
      JSON.stringify(synced));
    await evaluate(`document.getElementById('bookClose').click()`);
    let pinsVisible = false;
    for (let i = 0; i < 20 && !pinsVisible; i++) {
      await sleep(100);
      pinsVisible = await evaluate(`window.__nightbowl.auditPins().pins.some((pin) => pin.shown)`);
    }
    check('scene observes early controller close events', pinsVisible);
    check('early menu path has no uncaught exceptions', errors.length === 0,
      errors.slice(0, 2).join(' | '));
  }
});

// ---- pass 1: the normal path ----
console.log('normal load');
await session([], async (ctx) => {
  const { send, evaluate, errors } = ctx;
  const booted = await load(ctx);
  check('scene initialises', booted, booted ? '' : 'scene error panel or no handle');
  if (!booted) return;

  const before = await evaluate('window.__nightbowl.selfCheck()');
  check('cook, diners and walkers exist',
    before.cook && before.diners === 3 && before.visitor && before.walkers >= 2,
    `cook=${before.cook} diners=${before.diners} visitor=${before.visitor} walkers=${before.walkers}`);
  check('night street stays sparse but visibly alive',
    before.streetLife.trees === 2
      && before.streetLife.birds === 2
      && before.streetLife.walkers === 2
      && before.streetLife.longHair >= 1
      && before.streetLife.coats === 2,
    JSON.stringify(before.streetLife));
  check('visitor is not an autonomous diner', !before.visitorAutonomous);
  check('each speaking character has a distinct mouth phase',
    before.mouthPhases.length === 4 && new Set(before.mouthPhases).size === 4,
    JSON.stringify(before.mouthPhases));
  check('each NPC keeps a distinct action tempo',
    before.actionTempos.length === 4
      && new Set(before.actionTempos).size === 4
      && before.actionTempos.every((tempo) => tempo >= 0.82 && tempo <= 1.18),
    JSON.stringify(before.actionTempos));
  const seatGaps = before.seatXs.slice(1).map((x, i) => Number((x - before.seatXs[i]).toFixed(2)));
  check('counter seats break the mechanical one-metre grid',
    seatGaps.length === 3 && new Set(seatGaps).size === 3
      && seatGaps.some((gap) => gap < 1) && seatGaps.some((gap) => gap > 1.4),
    JSON.stringify({ seats: before.seatXs, gaps: seatGaps }));
  check('each diner owns a reachable bowl, chopsticks and cup',
    before.dinerStations.length === 3 && before.dinerStations.every((station) =>
      Math.abs(station.seatX - station.bowlX) < 0.01
      && station.bowlZ >= 0.85
      && station.hasHeldChopsticks
      && station.hasCup),
    JSON.stringify(before.dinerStations));
  check('diner props match what their hands are doing',
    before.dinerActions.every((state) =>
      state.action === 'eat'
        ? state.heldChopsticks && !state.restingChopsticks && !state.heldCup
        : state.action === 'drink'
          ? state.heldCup && !state.counterCup && !state.heldChopsticks
          : state.restingChopsticks && state.counterCup && !state.heldChopsticks && !state.heldCup),
    JSON.stringify(before.dinerActions));
  check('cook works at the pot with real props',
    before.cookStationOffset >= 0.3 && before.cookStationOffset <= 0.6
      && before.cookHasWorkingProps
      && before.pot.scale <= 0.6 && before.pot.y <= 1.03,
    JSON.stringify(before.pot));
  check('three detailed ramen bowls exist',
    before.ramenBowls === 3 && before.heroBowls === 1
      && before.ramenIngredients.every((parts) => parts.length === 8),
    `bowls=${before.ramenBowls} hero=${before.heroBowls}`);
  check('steam uses curling ribbons', before.steamSources === 4 && before.steamStyle,
    `sources=${before.steamSources} ribbons=${before.steamStyle}`);
  check('lanterns vary in spacing, height, colour and intensity',
    before.lanterns.length === 3
      && before.lanterns[1].x !== 0
      && Math.abs(before.lanterns[0].x + before.lanterns[2].x) > 0.1
      && new Set(before.lanterns.map((lantern) => lantern.y)).size === 3
      && new Set(before.lanterns.map((lantern) => lantern.color)).size === 3
      && Math.max(...before.lanterns.map((lantern) => lantern.intensity))
        - Math.min(...before.lanterns.map((lantern) => lantern.intensity)) >= 0.6,
    JSON.stringify(before.lanterns));
  const composition = before.counterComposition;
  check('counter run is offset with a bright, cluttered working end',
    composition.runs.every((run) => run.x < -0.15 && run.x + run.width / 2 < 2.9)
      && composition.potX < -2 && composition.cookX < -1.5
      && composition.condiments.every((jar) => jar.x < -2 && jar.y > 1.09)
      && Math.abs(before.lanterns[0].x - composition.potX) < 0.3
      && before.lanterns[0].intensity > before.lanterns[2].intensity,
    JSON.stringify(composition));
  check('stools vary in height, colour and rotation',
    before.stoolStyles.length === 4
      && new Set(before.stoolStyles.map((stool) => stool.topY)).size >= 3
      && new Set(before.stoolStyles.map((stool) => stool.color)).size === 4
      && new Set(before.stoolStyles.map((stool) => stool.rotation)).size === 4,
    JSON.stringify(before.stoolStyles));
  check('ramen detail stays inside the scene budget', before.renderCalls <= 250 && before.triangles <= 50000,
    `calls=${before.renderCalls} triangles=${before.triangles}`);
  check('no non-finite values in any rig', before.nonFinite === 0, `count=${before.nonFinite}`);
  check('starts in first person', before.phase === 'street', `phase=${before.phase}`);
  check('nav pins hidden before sitting',
    (await evaluate(`document.getElementById('pins').style.display`)) === 'none');
  const seatTarget = await evaluate(`(() => {
    const el = document.querySelector('.seat-pin');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height, text: el.textContent.trim(), aria: el.getAttribute('aria-label'),
      x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  check('the glowing chair has a wordless finger-sized seat target',
    seatTarget && seatTarget.width >= 112 && seatTarget.height >= 132
      && seatTarget.text === '' && !!seatTarget.aria,
    JSON.stringify(seatTarget));
  check('top bar nav is live before sitting',
    (await evaluate(`document.querySelectorAll('.topbar [data-open]').length`)) === 5);
  check('home chrome has no duplicate wordmark or theme switch',
    await evaluate(`!document.querySelector('.wordmark') && !document.getElementById('themeBtn')`));

  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: seatTarget.x, y: seatTarget.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: seatTarget.x, y: seatTarget.y, button: 'left', clickCount: 1 });
  let seated = false;
  for (let i = 0; i < 40 && !seated; i++) {
    await sleep(500);
    seated = (await evaluate('window.__nightbowl.selfCheck()')).phase === 'seated';
  }
  check('sitting down completes', seated);

  const after = await evaluate('window.__nightbowl.selfCheck()');
  check('no non-finite values after the intro', after.nonFinite === 0, `count=${after.nonFinite}`);
  check('nav pins appear once seated',
    (await evaluate(`document.getElementById('pins').style.display`)) === '');
  check('seat target is gone', !(await evaluate(`!!document.querySelector('.seat-pin')`)));
  check('you are shown at the counter', await evaluate(`!!document.querySelector('.you-pin')`));

  // Force one bowl empty and observe the entire causal loop. This catches the
  // old screensaver behaviour where arms moved forever but food and cook state
  // never changed.
  check('test can empty a diner bowl', await evaluate('window.__nightbowl.testEmptyBowl(0)'));
  let sawService = false, sawLift = false, sawFilledCarry = false, serviceDone = false;
  let sawSafeCarryPose = false, unsafeCarryPose = null;
  for (let i = 0; i < 40 && !serviceDone; i++) {
    await sleep(250);
    const state = await evaluate('window.__nightbowl.selfCheck()');
    // Read the latched audit rather than sampling for a transient: under a slow
    // software renderer the carry phase can pass entirely between two polls.
    sawService ||= state.serviceAudit?.started || (!!state.service?.active && state.cookAction === 'serve');
    sawLift ||= !!state.serviceAudit?.lifted;
    sawFilledCarry ||= !!state.serviceAudit?.filledCarry;
    const carryPose = state.service?.carryPose;
    if (carryPose?.carrying) {
      const safe = carryPose.handSeparation >= 0.25 && carryPose.faceClearance >= 0.07;
      sawSafeCarryPose ||= safe;
      if (!safe) unsafeCarryPose = carryPose;
    }
    serviceDone = !state.service
      && state.dinerActions[0].fill > 0.95
      && !state.dinerActions[0].needsService
      && state.dinerActions[0].bowlVisible;
  }
  check('cook reacts to an empty bowl', sawService);
  check('cook takes the empty bowl off the counter', sawLift);
  check('the bowl refilled is the one in the cook\'s hands, seat left empty', sawFilledCarry);
  check('cook carries the bowl below his face with uncrossed hands',
    sawSafeCarryPose && !unsafeCarryPose, JSON.stringify(unsafeCarryPose));
  check('cook returns a full bowl and diner resumes', serviceDone,
    JSON.stringify((await evaluate('window.__nightbowl.selfCheck()')).dinerActions[0]));

  const beforeTurnover = await evaluate('window.__nightbowl.selfCheck().customerGenerations[1]');
  const turnoverTriggered = await evaluate('window.__nightbowl.testTurnover(1)');
  check('a diner can finish their second meal', turnoverTriggered);
  const turnoverPhases = new Set();
  let replacementSeated = false;
  let sawClearedSeat = false;
  let sawWelcomeWithoutSeatBowl = false;
  let sawForwardStepOut = false;
  let sawForwardLeave = false;
  let calmDepartureTiming = false;
  let calmArrivalTiming = false;
  for (let i = 0; i < 140 && !replacementSeated; i++) {
    await sleep(250);
    const state = await evaluate('window.__nightbowl.selfCheck()');
    if (state.turnover?.phase) turnoverPhases.add(state.turnover.phase);
    if (state.turnover?.phase === 'stepOut') calmDepartureTiming ||= state.turnover.duration >= 2.4;
    if (state.turnover?.phase === 'leave') calmDepartureTiming &&= state.turnover.duration >= 4;
    if (state.turnover?.phase === 'arrive') calmArrivalTiming ||= state.turnover.duration >= 4;
    if (state.turnover?.phase === 'stepIn') calmArrivalTiming &&= state.turnover.duration >= 2.4;
    if (state.turnover?.phase === 'stepOut'
      && state.turnover.z > state.turnover.stageZ + 0.02) {
      sawForwardStepOut ||= state.turnover.facingZ > 0.8;
    }
    if (state.turnover?.phase === 'leave'
      && Math.abs(state.turnover.x - state.turnover.seatX) > 0.05) {
      const exitDirection = Math.sign(state.turnover.entryX - state.turnover.seatX);
      sawForwardLeave ||= state.turnover.facingX * exitDirection > 0.8;
    }
    if (state.turnover?.phase === 'vacant') sawClearedSeat ||= !state.turnover.seatBowlVisible;
    if (state.turnover?.phase === 'welcome') {
      sawWelcomeWithoutSeatBowl ||= !state.turnover.seatBowlVisible && state.turnover.carryBowlVisible;
    }
    replacementSeated = !state.turnover
      && state.customerGenerations[1] > beforeTurnover
      && state.dinerActions[1].action === 'eat'
      && state.dinerActions[1].fill > 0.95;
  }
  check('finished diner stands and walks away',
    ['stand', 'stepOut', 'leave', 'clear'].every((phase) => turnoverPhases.has(phase)),
    [...turnoverPhases].join(','));
  check('departing diner turns before walking outward and toward the exit',
    sawForwardStepOut && sawForwardLeave,
    `stepOut=${sawForwardStepOut} leave=${sawForwardLeave}`);
  check('customer arrival and departure use the calm walking pace',
    calmDepartureTiming && calmArrivalTiming,
    `departure=${calmDepartureTiming} arrival=${calmArrivalTiming}`);
  check('cook clears the finished bowl and the stool stays vacant',
    turnoverPhases.has('vacant') && sawClearedSeat,
    [...turnoverPhases].join(','));
  check('cook carries a fresh bowl only after the replacement sits', sawWelcomeWithoutSeatBowl,
    [...turnoverPhases].join(','));
  check('a different customer walks in, sits, and starts eating',
    replacementSeated && ['arrive', 'stepIn', 'sit', 'welcome'].every((phase) => turnoverPhases.has(phase)),
    [...turnoverPhases].join(','));

  // The director is on a randomised timer, and it deliberately stays quiet while
  // the counter is busy: a customer leaving or arriving, the cook refilling a
  // bowl, or the cook owing the visitor a walk. The turnover just above leaves
  // the room busy for most of a minute, so a fixed wall-clock window measured
  // how long that took on this machine, not whether anyone talks. Count only
  // the scene time during which the director was free to act. Its longest
  // silence while free is a full beat plus the 11-21s rest before the next one
  // (about 30s), so 40s of free time with no bubble means it is broken. The
  // wall-clock cap still fails a director that is never allowed to act.
  const DIRECTOR_FREE_BUDGET = 40; // scene seconds
  const DIRECTOR_WALL_CAP = 240_000; // ms: back-to-back turnovers and refills can hold it for ~2 minutes
  const talk = { spoke: false, free: 0, blockedBy: {} };
  let lastTalkSample = null;
  for (const startedAt = Date.now(); !talk.spoke && talk.free < DIRECTOR_FREE_BUDGET
    && Date.now() - startedAt < DIRECTOR_WALL_CAP;) {
    await sleep(250);
    const sample = await evaluate(`(() => {
      const state = window.__nightbowl.selfCheck(), order = state.visitorOrder;
      const blocker = state.phase !== 'seated' ? 'not seated'
        : state.turnover ? 'turnover'
        : state.service ? 'service'
        : order.status === 'serving' || order.clearing ? 'visitor service'
        : order.status === 'queued' || order.clearQueued ? 'visitor queued'
        : null;
      return { spoke: document.querySelectorAll('.say').length > 0, blocker, time: state.sceneTime };
    })()`);
    talk.spoke = sample.spoke;
    if (lastTalkSample) {
      const dt = Math.max(0, sample.time - lastTalkSample.time);
      if (!sample.blocker && !lastTalkSample.blocker) talk.free += dt;
      else {
        const why = sample.blocker || lastTalkSample.blocker;
        talk.blockedBy[why] = (talk.blockedBy[why] || 0) + dt;
      }
    }
    lastTalkSample = sample;
  }
  const blockedSummary = Object.entries(talk.blockedBy).map(([why, s]) => `${why} ${s.toFixed(1)}s`).join(', ') || 'none';
  check('the NPCs talk to each other', talk.spoke, talk.spoke ? ''
    : `no speech bubble after ${talk.free.toFixed(1)}s of free scene time (budget ${DIRECTOR_FREE_BUDGET}s); blocked by: ${blockedSummary}`);

  check('no uncaught exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
});

// ---- pass 2: reduced motion must skip the intro entirely ----
console.log('\nprefers-reduced-motion');
await session(['--force-prefers-reduced-motion'], async (ctx) => {
  const { evaluate, errors } = ctx;
  const booted = await load(ctx);
  check('scene initialises', booted);
  if (!booted) return;
  const st = await evaluate('window.__nightbowl.selfCheck()');
  check('skips straight to seated', st.phase === 'seated', `phase=${st.phase}`);
  check('no non-finite values in any rig', st.nonFinite === 0, `count=${st.nonFinite}`);
  check('no seat prompt', !(await evaluate(`!!document.querySelector('.seat-pin')`)));
  check('nav pins are visible immediately',
    (await evaluate(`document.getElementById('pins').style.display`)) !== 'none');
  check('no uncaught exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
});

// ---- pass 3: the book must fill large screens without escaping small ones ----
console.log('\nbook layout');
await session(['--force-prefers-reduced-motion'], async (ctx) => {
  const { send, evaluate, errors } = ctx;
  const viewports = [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'compact desktop', width: 1024, height: 768 },
    { name: 'mobile', width: 390, height: 844 },
  ];

  for (const viewport of viewports) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: viewport.name === 'mobile',
    });
    const booted = await load(ctx);
    check(`${viewport.name}: scene initialises`, booted);
    if (!booted) continue;

    // Before the book opens: the scene hides every pin while it is open.
    await checkPins(ctx, viewport.name);

    await evaluate(`document.dispatchEvent(new CustomEvent('nb:open', { detail: 'menu' }))`);
    await sleep(100);
    const layout = await evaluate(`(() => {
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const book = document.getElementById('book');
      const close = document.getElementById('bookClose');
      return {
        url: location.href,
        missing: [!book && 'book', !close && 'bookClose'].filter(Boolean),
        viewport: { width: innerWidth, height: innerHeight },
        book: rect(book),
        close: rect(close),
        tabs: [...document.querySelectorAll('#tabs button')].map(rect),
        horizontalOverflow: document.documentElement.scrollWidth - innerWidth,
        pages: [...document.querySelectorAll('.book-inner .page')]
          .filter((el) => getComputedStyle(el).display !== 'none')
          .map((el) => ({ client: el.clientHeight, scroll: el.scrollHeight })),
      };
    })()`);
    const contained = (r) => r.left >= -0.5 && r.top >= -0.5
      && r.right <= layout.viewport.width + 0.5 && r.bottom <= layout.viewport.height + 0.5;

    check(`${viewport.name}: book UI exists`, layout.missing.length === 0,
      layout.missing.length ? `${layout.url}: missing ${layout.missing.join(', ')}` : '');
    if (layout.missing.length) continue;

    check(`${viewport.name}: book stays in viewport`, contained(layout.book),
      `${Math.round(layout.book.width)}x${Math.round(layout.book.height)}`);
    check(`${viewport.name}: controls stay reachable`,
      contained(layout.close) && layout.tabs.every(contained));
    if (viewport.name !== 'mobile') {
      check(`${viewport.name}: tabs stay off the page`,
        layout.tabs.every((tab) => tab.left >= layout.book.right - 0.5),
        `bookRight=${Math.round(layout.book.right)} tabLeft=${Math.round(Math.min(...layout.tabs.map((tab) => tab.left)))}`);
    }
    check(`${viewport.name}: no horizontal page overflow`, layout.horizontalOverflow <= 0.5,
      `overflow=${layout.horizontalOverflow}`);

    const sections = ['menu', 'guide', 'log', 'bill'];
    for (const section of sections) {
      await evaluate(`document.querySelector('#tabs [data-tab="${section}"]').click()`);
      await sleep(20);
      const state = await evaluate(`(() => {
        const active = document.querySelector('#tabs button.active')?.dataset.tab;
        const visible = [...document.querySelectorAll('.book-inner .page')]
          .filter((el) => getComputedStyle(el).display !== 'none');
        return {
          active,
          text: visible.map((el) => el.textContent.trim()).join('|'),
          pages: visible.map((el) => ({ client: el.clientHeight, scroll: el.scrollHeight })),
          horizontalOverflow: document.documentElement.scrollWidth - innerWidth,
        };
      })()`);
      check(`${viewport.name}: ${section} tab activates`,
        state.active === section && state.text.length > 0, `active=${state.active}`);
      check(`${viewport.name}: ${section} has no horizontal overflow`,
        state.horizontalOverflow <= 0.5, `overflow=${state.horizontalOverflow}`);
      if (viewport.name === 'desktop') {
        check(`desktop: ${section} pages fit without scrolling`,
          state.pages.every((p) => p.scroll <= p.client + 1), JSON.stringify(state.pages));
      }

      if (section === 'menu') {
        const turned = await evaluate(`(() => {
          const page = document.getElementById('pageRight');
          const before = page.textContent.trim();
          const control = page.querySelector('.pageflip-hint');
          if (!control) return { found: false, changed: false, pages: [] };
          control.click();
          const visible = [...document.querySelectorAll('.book-inner .page')]
            .filter((el) => getComputedStyle(el).display !== 'none');
          return {
            found: true,
            changed: page.textContent.trim() !== before,
            pages: visible.map((el) => ({ client: el.clientHeight, scroll: el.scrollHeight })),
          };
        })()`);
        check(`${viewport.name}: menu page-turn changes the spread`, turned.found && turned.changed);
        if (viewport.name === 'desktop') {
          check('desktop: turned menu pages fit without scrolling',
            turned.pages.every((p) => p.scroll <= p.client + 1), JSON.stringify(turned.pages));
        }
      }
    }

    if (viewport.name === 'desktop') {
      check('desktop: book commands the viewport', layout.book.width >= 1170 && layout.book.height >= 770,
        `${Math.round(layout.book.width)}x${Math.round(layout.book.height)}`);
    }
    if (viewport.name === 'mobile') {
      check('mobile: book remains full-screen',
        Math.abs(layout.book.width - layout.viewport.width) <= 1
          && Math.abs(layout.book.height - layout.viewport.height) <= 1,
        `${Math.round(layout.book.width)}x${Math.round(layout.book.height)}`);
    }
  }

  check('book layout: no uncaught exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
});

// ---- pass 4: the Kitchen Log is a real, responsive content surface ----
console.log('\nkitchen log');
await session([], async (ctx) => {
  const { send, evaluate, errors } = ctx;
  for (const viewport of [
    { name: 'desktop', width: 1280, height: 800, mobile: false },
    { name: 'mobile', width: 390, height: 844, mobile: true },
  ]) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: viewport.mobile,
    });
    const loaded = await loadPage(ctx, '/log/', '.log-index');
    check(`${viewport.name}: Kitchen Log index loads`, loaded);
    if (!loaded) continue;
    const log = await evaluate(`(() => ({
      title: document.querySelector('h1')?.textContent.trim(),
      entries: document.querySelectorAll('.log-index > li').length,
      drafts: document.querySelectorAll('.log-index > li.draft').length,
      linkedDrafts: document.querySelectorAll('.log-index > li.draft h2 a').length,
      linkedPublished: document.querySelectorAll('.log-index > li:not(.draft) h2 a').length,
      homeLink: document.querySelector('.reading-header a[href="/"]')?.textContent.trim(),
      horizontalOverflow: document.documentElement.scrollWidth - innerWidth,
    }))()`);
    check(`${viewport.name}: Kitchen Log has its own index`,
      log.title === 'Kitchen Log' && log.entries > 0 && !!log.homeLink,
      `title=${log.title} entries=${log.entries}`);
    // Draft routes are covered by check:build and check:launch; owner posts may all be published.
    check(`${viewport.name}: drafts are teasers, published posts are links`,
      log.linkedDrafts === 0 && log.linkedPublished === log.entries - log.drafts,
      `drafts=${log.drafts} linkedDrafts=${log.linkedDrafts} published=${log.entries - log.drafts} linkedPublished=${log.linkedPublished}`);
    check(`${viewport.name}: Kitchen Log has no horizontal overflow`,
      log.horizontalOverflow <= 0.5, `overflow=${log.horizontalOverflow}`);
  }
  check('Kitchen Log: no uncaught exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
});

// ---- pass 5: cover the viewport shapes that routinely break fixed 3D shells ----
console.log('\ncross-device matrix');
await session(['--force-prefers-reduced-motion'], async (ctx) => {
  const { send, evaluate, errors } = ctx;
  const devices = [
    { name: 'small phone portrait', width: 320, height: 568, touch: true },
    { name: 'large phone portrait', width: 430, height: 932, touch: true },
    { name: 'phone landscape', width: 844, height: 390, touch: true },
    { name: 'very narrow phone', width: 280, height: 653, touch: true },
    { name: 'tablet portrait', width: 768, height: 1024, touch: true },
    { name: 'tablet landscape', width: 1024, height: 768, touch: true },
    { name: 'small laptop', width: 1366, height: 768, touch: false },
    { name: 'wide monitor', width: 1920, height: 1080, touch: false },
  ];

  for (const device of devices) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: device.width,
      height: device.height,
      deviceScaleFactor: device.touch ? 2 : 1,
      mobile: device.touch,
    });
    await send('Emulation.setTouchEmulationEnabled', {
      enabled: device.touch,
      maxTouchPoints: device.touch ? 5 : 1,
    });
    const booted = await load(ctx);
    check(`${device.name}: scene initialises`, booted);
    if (!booted) continue;

    const shell = await evaluate(`(() => {
      const rect = (element) => {
        const r = element?.getBoundingClientRect();
        return r && { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      };
      const primary = getComputedStyle(document.querySelector('.menu-toggle')).display !== 'none'
        ? document.querySelector('.menu-toggle')
        : document.querySelector('.nav');
      return {
        primary: rect(primary),
        overflowX: document.documentElement.scrollWidth - innerWidth,
        overflowY: document.documentElement.scrollHeight - innerHeight,
        touchAction: getComputedStyle(document.getElementById('scene')).touchAction,
      };
    })()`);
    const contained = (rect) => rect && rect.left >= -0.5 && rect.top >= -0.5
      && rect.right <= device.width + 0.5 && rect.bottom <= device.height + 0.5;
    check(`${device.name}: primary controls remain reachable`,
      contained(shell.primary), JSON.stringify(shell));
    // The home page scrolls vertically into the portfolio; it must never scroll sideways.
    check(`${device.name}: shell has no sideways overflow`,
      shell.overflowX <= 0.5, `x=${shell.overflowX} y=${shell.overflowY}`);
    if (device.touch) {
      check(`${device.name}: canvas owns touch gestures (dragging looks around, never scrolls)`, shell.touchAction === 'none', shell.touchAction);
    }

    if (device.name === 'phone landscape') {
      const sceneCost = await evaluate(`(() => {
        const state = window.__nightbowl.selfCheck();
        return { calls: state.renderCalls, triangles: state.triangles };
      })()`);
      check(`${device.name}: visible geometry stays inside the 50,000 triangle budget`,
        sceneCost.triangles <= 50000,
        `calls=${sceneCost.calls} triangles=${sceneCost.triangles}`);
    }

    await checkPins(ctx, device.name);

    await evaluate(`document.dispatchEvent(new CustomEvent('nb:open', { detail: 'menu' }))`);
    await sleep(30);
    const bookUi = await evaluate(`(() => {
      const rect = (element) => {
        const r = element?.getBoundingClientRect();
        return r && { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      };
      return {
        close: rect(document.getElementById('bookClose')),
        tabs: [...document.querySelectorAll('#tabs button')].map(rect),
        overflowX: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);
    check(`${device.name}: book controls remain reachable`,
      contained(bookUi.close) && bookUi.tabs.every(contained));
    check(`${device.name}: book creates no horizontal overflow`, bookUi.overflowX <= 0.5);
    await evaluate(`document.getElementById('bookClose').click()`);

    if (device.touch) {
      const gesture = await evaluate(`(() => {
        const canvas = document.getElementById('scene');
        const before = window.__nightbowl.selfCheck().camera;
        const fire = (type, id, x, y) => canvas.dispatchEvent(new PointerEvent(type, {
          pointerId: id, pointerType: 'touch', clientX: x, clientY: y,
          bubbles: true, cancelable: true, isPrimary: id === 1,
        }));
        const scrollBefore = { x: scrollX, y: scrollY };
        fire('pointerdown', 1, 120, 180);
        fire('pointermove', 1, 175, 200);
        fire('pointerup', 1, 175, 200);
        const afterDrag = window.__nightbowl.selfCheck().camera;
        fire('pointerdown', 1, 110, 210);
        fire('pointerdown', 2, 210, 210);
        fire('pointermove', 1, 70, 210);
        fire('pointermove', 2, 250, 210);
        fire('pointerup', 1, 70, 210);
        fire('pointerup', 2, 250, 210);
        const afterPinch = window.__nightbowl.selfCheck().camera;
        fire('pointerdown', 1, 200, 210);
        fire('pointermove', 1, -2000, 210);
        fire('pointerup', 1, -2000, 210);
        const atMaxOrbit = window.__nightbowl.selfCheck().camera;
        fire('pointerdown', 1, 200, 210);
        fire('pointermove', 1, 2400, 210);
        fire('pointerup', 1, 2400, 210);
        const atMinOrbit = window.__nightbowl.selfCheck().camera;
        return {
          dragged: Math.abs(afterDrag.azimuth - before.azimuth) > 0.01,
          pinched: Math.abs(afterPinch.radius - afterDrag.radius) > 0.05,
          stayedPut: scrollX === scrollBefore.x && scrollY === scrollBefore.y,
          orbitClamped:
            Math.abs(atMaxOrbit.azimuth - atMaxOrbit.limits.azimuthMax) < 0.0001
            && Math.abs(atMinOrbit.azimuth - atMinOrbit.limits.azimuthMin) < 0.0001,
        };
      })()`);
      check(`${device.name}: drag rotates the camera`, gesture.dragged);
      check(`${device.name}: pinch zooms the camera`, gesture.pinched);
      check(`${device.name}: orbit stays on the built frontage`, gesture.orbitClamped);
      check(`${device.name}: gestures do not scroll the page`, gesture.stayedPut);
    }
  }
  check('cross-device matrix: no uncaught exceptions', errors.length === 0,
    errors.slice(0, 2).join(' | '));
});

// ---- pass 6: weak or disabled WebGL must leave the content UI usable ----
// Software-rendered CI frames are slow, so scroll effects land late: wait for them.
async function settle(evaluate, expression, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await evaluate(expression)) return true;
    await sleep(150);
  }
  return false;
}

// ---- the home page scrolls past the stall into the portfolio ----
console.log('\nhome scrolls past the stall');
await session(['--force-prefers-reduced-motion'], async (ctx) => {
  const { send, evaluate, errors } = ctx;
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  check('desktop: scene loads', await load(ctx));
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 720, y: 450, deltaX: 0, deltaY: 600 });
  check('desktop: mouse wheel over the stall scrolls the page', await settle(evaluate, 'window.scrollY > 0'),
    `scrollY=${await evaluate('window.scrollY')}`);
  await evaluate(`document.getElementById('contact').scrollIntoView()`);
  await settle(evaluate, `document.body.classList.contains('past-hero')`);
  const past = await evaluate(`({ past: document.body.classList.contains('past-hero'),
    pill: getComputedStyle(document.getElementById('sceneMotionControl')).pointerEvents })`);
  check('desktop: leaving the stall pauses it and hides its controls', past.past && past.pill === 'none', JSON.stringify(past));

  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  check('phone: scene loads', await load(ctx));
  // Synthesized touch pans never scroll in the hosted runner's GPU-less Chrome, on any
  // element, so there the gestures cannot be measured; the canvas's touch-action is
  // still asserted in the device matrix above.
  if (/swiftshader/i.test(process.env.SMOKE_FLAGS || '')) {
    console.log('  skip  phone: touch-swipe scrolling is not measurable on the software renderer');
  } else {
    await send('Input.synthesizeScrollGesture', { x: 195, y: 420, yDistance: -380, gestureSourceType: 'touch', speed: 800 });
    await sleep(1200);
    check('phone: dragging on the stall looks around without scrolling the page', await evaluate('window.scrollY') === 0,
      `scrollY=${await evaluate('window.scrollY')}`);
    const stripY = await evaluate(`Math.round(document.querySelector('.home-peek').getBoundingClientRect().top + 30)`);
    let swiped = false;
    for (let attempt = 0; attempt < 2 && !swiped; attempt++) {
      await send('Input.synthesizeScrollGesture', { x: 60, y: stripY, yDistance: -380, gestureSourceType: 'touch', speed: 800 });
      swiped = await settle(evaluate, 'window.scrollY > 0', 4000);
    }
    check('phone: swiping the strip under the stall scrolls into the portfolio', swiped, `scrollY=${await evaluate('window.scrollY')}`);
  }
  check('home scroll has no uncaught exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
});

// ---- the live home page: the walk-in plays first, then the page scrolls ----
console.log('\nlive intro walks in before the page scrolls');
await session([], async (ctx) => {
  const { send, evaluate, errors } = ctx;
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(() => { try { sessionStorage.removeItem('nightbowl:seated-this-visit'); } catch {} })()`);
  await send('Page.navigate', { url: `${URL_}/` });
  let locked = false;
  for (let i = 0; i < 40 && !locked; i++) {
    await sleep(100);
    locked = await evaluate(`document.body.classList.contains('intro-lock')`);
  }
  check('live: the page holds still while the visitor walks in', locked);
  check('live: no controls sit over the stall', await evaluate(`getComputedStyle(document.querySelector('.topbar')).display === 'none'
    && getComputedStyle(document.getElementById('sceneMotionControl')).display === 'none'`));
  let released = false;
  const started = Date.now();
  while (!released && Date.now() - started < 20000) {  // slow software-rendered runners take longer
    await sleep(250);
    released = !(await evaluate(`document.body.classList.contains('intro-lock')`));
  }
  check('live: the walk-in finishes and the page unlocks', released, `${Date.now() - started}ms`);
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 720, y: 450, deltaX: 0, deltaY: 600 });
  check('live: after the walk-in the page scrolls into the portfolio', await settle(evaluate, 'window.scrollY > 0'));
  check('live intro has no uncaught exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
});

console.log('\nWebGL fallback');
await session(['--disable-webgl', '--disable-gpu'], async (ctx) => {
  const { send, evaluate, errors } = ctx;
  await send('Page.navigate', { url: `${URL_}/?fallback=1` });
  let failed = false;
  for (let i = 0; i < 30 && !failed; i++) {
    await sleep(250);
    failed = await evaluate(`document.getElementById('loading')?.classList.contains('failed') || false`);
  }
  check('disabled WebGL shows the fallback', failed);
  const fallback = await evaluate(`({
    canvasHidden: document.getElementById('scene')?.hidden || false,
    message: document.getElementById('loading')?.textContent?.trim() || '',
    navVisible: !!document.querySelector('[data-open="menu"]'),
  })`);
  check('fallback hides the dead canvas and explains the failure',
    fallback.canvasHidden && fallback.message.length > 5, fallback.message);
  check('fallback keeps content navigation available', fallback.navVisible);
  await evaluate(`document.querySelector('[data-open="menu"]').click()`);
  await sleep(50);
  check('menu still opens without WebGL',
    await evaluate(`document.getElementById('book')?.classList.contains('open') || false`));
  await evaluate(`document.getElementById('bookClose')?.click()`);
  await sleep(300);
  await evaluate(`document.getElementById('work').scrollIntoView()`);
  await sleep(300);
  check('fallback still shows the portfolio sections', await evaluate(`(() => {
    const h = document.getElementById('work-title').getBoundingClientRect();
    return !!document.elementFromPoint(h.x + 4, h.y + h.height / 2)?.closest('.home');
  })()`));
  check('fallback has no uncaught exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
});

// ---- pass 7: repeatable throttled-load budget (FCP is the supported paint metric) ----
console.log('\nthrottled 4G load');

// Menu usability is independent of WebGL and uses the same product budget on
// hardware and software renderers.
const USABLE_BUDGET = 2500;

await session(['--force-prefers-reduced-motion'], async (ctx) => {
  const { send, evaluate, errors } = ctx;
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 150,
    downloadThroughput: 1.6 * 1024 * 1024 / 8,
    uploadThroughput: 750 * 1024 / 8,
    connectionType: 'cellular4g',
  });
  await send('Page.navigate', { url: `${URL_}/?nbtest=1&throttled=1` });
  let measurement;
  let usableAt = 0;
  // 250ms, deliberately. Each sample calls elementFromPoint, which forces a
  // style and layout flush; polling at 50ms measurably slowed the very load
  // being timed on a software-rendered runner (2748ms became 4089ms). The
  // probe has to stay cheap enough not to be part of what it measures.
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    measurement = await evaluate(`(() => ({
      fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime || 0,
      sceneReady: !!window.__nightbowl,
      elapsed: performance.now(),
      navigationOnTop: (() => {
        const button = document.querySelector('[data-open="menu"]');
        if (!button) return false;
        const rect = button.getBoundingClientRect();
        const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return top === button || button.contains(top);
      })(),
      sameOriginBytes: performance.getEntriesByType('resource')
        .filter((entry) => new URL(entry.name).origin === location.origin)
        .reduce((sum, entry) => sum + (entry.transferSize || 0), 0),
    }))()`);
    if (!usableAt && measurement.navigationOnTop) {
      const opened = await evaluate(`(() => {
        document.querySelector('[data-open="menu"]')?.click();
        return document.getElementById('book')?.classList.contains('open') || false;
      })()`);
      if (opened) usableAt = measurement.elapsed;
    }
    if (measurement.fcp && measurement.sceneReady && usableAt) break;
  }
  check('4G: first contentful paint stays under 2.5s',
    measurement?.fcp > 0 && measurement.fcp <= 2500,
    `FCP=${Math.round(measurement?.fcp || 0)}ms`);
  check(`4G: menu content is usable inside ${USABLE_BUDGET}ms`,
    usableAt > 0 && usableAt <= USABLE_BUDGET,
    `usable=${Math.round(usableAt)}ms budget=${USABLE_BUDGET}ms`);
  check('4G: interactive scene is ready inside 6s',
    measurement?.sceneReady && measurement.elapsed <= 6000,
    `ready=${measurement?.sceneReady} elapsed=${Math.round(measurement?.elapsed || 0)}ms`);
  check('4G: first-party transfer stays under 250 KiB',
    measurement?.sameOriginBytes > 0 && measurement.sameOriginBytes <= 250 * 1024,
    `transfer=${(measurement?.sameOriginBytes / 1024 || 0).toFixed(1)} KiB`);
  check('4G: no uncaught exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
});

// ---- pass 8: the walk-in must take the same wall-clock time on a slow machine ----
//
// The intro is driven by performance.now(), not by accumulated frame deltas,
// precisely so a slow machine drops frames instead of stretching the animation.
// dt is capped at 0.05s, so a frame-counted version of the same move would take
// 6.0 / (fps * 0.05) seconds — 150 seconds at the 0.8fps the CI runner manages.
//
// CPU throttling alone does not prove this: the intro is cheap enough that 6x
// throttling barely moves the frame rate on a machine with a GPU (measured
// 30.0fps at 1x, 30.1fps at 6x). So each frame is also deliberately starved by
// burning 80ms on the main thread, and there is a separate check that the
// starvation really bit, so this cannot pass by failing to load the machine.
//
// Frame rates measured for this check span 0.8fps to 30fps and worst frames
// 48ms to 5110ms. docs/ci.md carries the full table.
console.log('\nwalk-in intro is wall-clock driven');

const INTRO_NOMINAL_MS = 6000; // BEAT.walk + BEAT.sit + BEAT.hold + BEAT.pull in src/lib/scene.js

// A wall-clock animation finishes on the first frame at or after its deadline,
// so it can only ever overshoot by about one frame. That, not a percentage, is
// the right bound: the CI runner draws this intro at 0.8fps with single frames
// over four seconds long, where any fixed percentage is either meaningless or
// permanently red. The extra 750ms covers the poll interval and, in the starved
// trial, the 80ms this test itself burns after each frame.
const INTRO_POLL_SLACK_MS = 750;

for (const trial of [
  { name: 'unthrottled', rate: 1, hogMs: 0 },
  { name: '6x CPU throttle', rate: 6, hogMs: 0 },
  { name: '6x CPU throttle with starved frames', rate: 6, hogMs: 80 },
]) {
  await session([], async (ctx) => {
    const { send, evaluate } = ctx;
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    const booted = await load(ctx);
    check(`intro ${trial.name}: scene initialises`, booted);
    if (!booted) return;
    await send('Emulation.setCPUThrottlingRate', { rate: trial.rate });
    await sleep(600);

    const run = await evaluate(`(async () => {
      const api = window.__nightbowl;
      const hog = ${trial.hogMs};
      const seatPin = document.querySelector('.seat-pin');
      if (!seatPin) return { error: 'no seat prompt to click' };
      let frames = 0, worst = 0, last = performance.now();
      let running = true;
      const tick = () => {
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
        frames++;
        if (hog) { const end = performance.now() + hog; while (performance.now() < end); }
        if (running) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      const t0 = performance.now();
      seatPin.click();
      await new Promise((done) => {
        const poll = () => {
          if (api.selfCheck().phase === 'seated') return done();
          if (performance.now() - t0 > 30000) return done();
          setTimeout(poll, 16);
        };
        poll();
      });
      const ms = performance.now() - t0;
      running = false;
      return { ms, fps: frames / (ms / 1000), worst, phase: api.selfCheck().phase };
    })()`);

    if (run.error) { check(`intro ${trial.name}: can be started`, false, run.error); return; }
    const overshoot = run.ms - INTRO_NOMINAL_MS;
    const allowed = run.worst + INTRO_POLL_SLACK_MS;
    // What the same move would have taken driven by accumulated frame deltas
    // instead, given dt is capped at 0.05s. This is the number the measurement
    // has to be nowhere near.
    const ifFrameCounted = INTRO_NOMINAL_MS / Math.max(run.fps * 0.05, 1e-6);
    const detail = `${Math.round(run.ms)}ms vs ${INTRO_NOMINAL_MS}ms nominal`
      + ` at ${run.fps.toFixed(1)}fps, worst frame ${Math.round(run.worst)}ms`
      + ` — overshoot ${Math.round(overshoot)}ms, one frame allows ${Math.round(allowed)}ms,`
      + ` frame-counted would be ${Math.round(ifFrameCounted)}ms`;
    check(`intro ${trial.name}: completes`, run.phase === 'seated', `phase=${run.phase} ${detail}`);
    check(`intro ${trial.name}: overshoots by at most one frame`,
      overshoot <= allowed && overshoot >= -allowed, detail);
    if (trial.hogMs) {
      // Without this the previous check proves nothing: it has to be shown that
      // the frame rate really did collapse during the run being measured.
      check('intro starvation actually slowed the frames down', run.worst >= 60,
        `worst frame ${Math.round(run.worst)}ms at ${run.fps.toFixed(1)}fps`);
    }
  });
}

console.log('');
if (failures.length) {
  console.error(`${failures.length} check(s) failed:`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log('all checks passed\n');
