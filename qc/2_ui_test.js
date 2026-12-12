// UI QC: drives the app in headless Chromium (Playwright) against the local emulators.
// Never touches the live project: every page load that talks to Firebase uses ?emulator=1.
//
//   npx firebase-tools emulators:start --only auth,database --project demo-skistatus
//   python3 -m http.server 8000 --bind 127.0.0.1
//   node qc/2_ui_test.js [screenshot-dir]        (needs: npm i playwright, somewhere on NODE_PATH)
//
// Clock note: the app takes "now" from the server (device clock + Firebase's offset). So
// pages load on the real clock, and the test moves the clock afterwards with
// setClock(); loading a page on a fake clock is itself one of the tests (section 8).
const { chromium, devices } = require('playwright');
const fs = require('fs');
const http = require('http');
const path = require('path');

const PROJECT = 'demo-skistatus';
const NS = `${PROJECT}-default-rtdb`;
const AUTH = 'http://127.0.0.1:9099';
const DB = 'http://127.0.0.1:9000';
const APP = 'http://localhost:8000/?emulator=1';
const SHOTS = process.argv[2] || null;
const RULES = fs.readFileSync(path.join(__dirname, '..', 'database.rules.json'), 'utf8');
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true };

let passed = 0, failed = 0;
function check(label, ok, detail = '') {
    if (ok) { passed++; console.log(`PASS  ${label}`); }
    else { failed++; console.log(`FAIL  ${label} ${detail}`); }
}

const denverDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver' }).format(d);
const denverHour = (d) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', hour: '2-digit', hourCycle: 'h23' }).format(d));
// The instant at which Jackson's clock reads `date` `hh:mm` (handles MST and MDT).
function denverInstant(date, hh, mm) {
    for (const utcOffset of [7, 6]) {
        const d = new Date(`${date}T00:00:00Z`);
        d.setUTCHours(hh + utcOffset, mm, 0, 0);
        if (denverDate(d) === date && denverHour(d) === hh) return d;
    }
    throw new Error('no such Jackson time');
}
// The board's day: Jackson's date until 17:00 on Jackson's clock, tomorrow's date from then on.
const addDays = (date, n) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const boardDate = (d) => (denverHour(d) >= 17 ? addDays(denverDate(d), 1) : denverDate(d));
const owner = { Authorization: 'Bearer owner' };
const ownerPut = (p, body) => fetch(`${DB}/${p}.json?ns=${NS}`, { method: 'PUT', headers: owner, body: JSON.stringify(body) });
const dbGet = async (p) => (await fetch(`${DB}/${p}.json?ns=${NS}`, { headers: owner })).json();
const setRules = (text) => fetch(`${DB}/.settings/rules.json?ns=${NS}`, { method: 'PUT', headers: owner, body: text });
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }); };
const boardNames = (page) => page.$$eval('.column .user-name', (els) => els.map((e) => e.textContent));

// Move the page's clock, then nudge the app to look at it (as if the tab came back).
async function setClock(page, date) {
    await page.clock.setFixedTime(date);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
}

function watchConsole(page, sink) {
    page.on('console', (m) => { if (m.type() === 'error') sink.push(m.text() + (m.location() && m.location().url && !m.text().includes(m.location().url) ? ` [${m.location().url}]` : '')); });
    page.on('pageerror', (e) => sink.push('pageerror: ' + e.message));
}

// Every visible button / input / checkbox label must be at least 44px in both directions.
async function smallTapTargets(page) {
    return page.evaluate(() => {
        const out = [];
        for (const el of document.querySelectorAll('button, input:not([type=checkbox]), label.checkbox-option')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;       // not displayed
            if (r.width < 44 || r.height < 44) out.push(`${el.id || el.className || el.tagName} ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
        return out;
    });
}

// The guided install/setup flow opens by itself on a first visit. Contexts that test the
// board itself start as someone who has already dismissed it; section 10 tests the flow.
const skipIntro = (context) => context.addInitScript(() => {
    try {
        localStorage.setItem('skistatus.onboard', JSON.stringify({ exited: true }));
        // ...and who has already seen today's "your dot changes" demo (section 7 tests the demo itself)
        if (!sessionStorage.getItem('qcDemo')) localStorage.setItem('skistatus.demoDay', JSON.stringify(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver' }).format(new Date(Date.now() + 7 * 3600000))));      // the board day: rolls over at 17:00 Jackson time
    } catch (e) { /* opaque origin */ }
});

// Change your own status by one step. Since build 2026-12-11b that is the dot's job: with a
// status set, the whole name area (blank stretch included) opens the note field instead.
async function tapRow(page, touch = false) {
    if (touch) await page.tap('#status-dot'); else await page.click('#status-dot');
}

// A point in the blank stretch of your own name cell, clear of the letters.
async function blankNameSpot(page) {
    const spot = await page.evaluate(() => {
        const name = document.querySelector('#me-card .user-name').getBoundingClientRect(), text = document.querySelector('#me-card .me-name-text').getBoundingClientRect();
        return { x: Math.max(text.right + 8, name.right - 4), y: name.top + name.height / 2, room: name.right - text.right };
    });
    if (spot.room < 10) throw new Error('no empty stretch after the name to tap');
    return spot;
}

// Tap your own dot until it shows the wanted status (it cycles skiing -> later -> working).
async function dotTo(page, want) {
    await page.waitForSelector('#settings-btn', { state: 'visible' });      // sign-in state has loaded
    await page.waitForSelector('#me-card:not(.demo)');                       // not mid-demo
    for (let i = 0; i < 4; i++) {
        if (await page.$eval('#status-dot .status-indicator', (d, w) => d.classList.contains(w), want)) return;
        await page.click('#status-dot');
    }
    throw new Error('dot never reached ' + want);
}

// Google sign-in through the auth emulator's stand-in account page.
async function googleSignIn(page, button = '#google-btn', existingEmail = null, displayName = null) {
    const [popup] = await Promise.all([page.waitForEvent('popup', { timeout: 10000 }), page.click(button)]);
    await popup.waitForLoadState();
    const relayReady = async () => {
        const r = page.frames().find((f) => f.url().includes('/emulator/auth/iframe'));
        if (!r) throw new Error('auth relay iframe missing');
        await r.waitForFunction(() => typeof gapi !== 'undefined' && gapi.iframes && gapi.iframes.getContext, null, { timeout: 30000 });
    };
    if (existingEmail) {
        // Pick an account that already exists (same person on another device).
        await popup.waitForSelector(`text=${existingEmail}`, { timeout: 10000 });
        await relayReady();
        for (let attempt = 0; attempt < 6 && !popup.isClosed(); attempt++) {
            await popup.waitForTimeout(500);
            await popup.click(`text=${existingEmail}`, { timeout: 3000 }).catch(() => {});
            await popup.waitForEvent('close', { timeout: 3000 }).catch(() => {});
        }
        if (!popup.isClosed()) throw new Error('emulator sign-in popup did not close (existing account)');
        return;
    }
    await popup.click('text=Add new account', { timeout: 10000 });
    await popup.click('#autogen-button', { timeout: 10000 });
    await popup.waitForFunction(() => document.querySelector('#email-input').value.includes('@'));
    if (displayName) await popup.fill('#display-name-input', displayName);
    // The popup hands its result to a relay iframe in the opener, which only works once
    // that iframe has finished loading. A person takes far longer than that to pick an
    // account; a script has to wait for it explicitly.
    const relay = page.frames().find((f) => f.url().includes('/emulator/auth/iframe'));
    if (!relay) throw new Error('auth relay iframe missing');
    await relay.waitForFunction(() => typeof gapi !== 'undefined' && gapi.iframes && gapi.iframes.getContext, null, { timeout: 30000 });
    for (let attempt = 0; attempt < 6 && !popup.isClosed(); attempt++) {
        await popup.waitForTimeout(500);
        await popup.click('#sign-in', { timeout: 3000 }).catch(() => {});
        await popup.waitForEvent('close', { timeout: 3000 }).catch(() => {});
    }
    if (!popup.isClosed()) throw new Error('emulator sign-in popup did not close: ' + await popup.evaluate(() => document.body.innerText.slice(0, 300)));
}

(async () => {
    const REAL = new Date();
    // "today" throughout is the board day the suite starts in (after 17:00 that is tomorrow's date).
    const today = boardDate(REAL);
    const yesterday = addDays(today, -1);
    const tomorrow = addDays(today, 1);
    const NOON07 = denverInstant(today, 12, 7);

    // ---- seed (owner token bypasses rules; emulator only)
    await setRules(RULES);
    await ownerPut('', null);
    await fetch(`${AUTH}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
    const ts = REAL.getTime() - 5 * 60000;
    await ownerPut('', {
        names: { marko: 'seed1', 'wolfgang von trapp-x': 'seed2', alice: 'seed3', ghost: 'seed4', zoe: 'seed6' },
        statuses: {
            seed1: { name: 'Marko', status: 'skiing', backcountry: true, date: today, updatedAt: ts },
            seed2: { name: 'Wolfgang von Trapp-X', status: 'later', laterTime: '13:30', backcountry: false, date: today, updatedAt: ts },
            seed3: { name: 'Alice', status: 'working', backcountry: false, date: today, updatedAt: ts },
            seed4: { name: 'Ghost', status: 'skiing', backcountry: false, date: yesterday, updatedAt: ts - 86400000 },
            // impostor: shows "Marko" but does not hold the name (could only exist via old/bad data)
            seed5: { name: 'Marko', status: 'working', backcountry: false, date: today, updatedAt: ts },
            seed6: { name: 'Zoe', status: 'later', backcountry: false, date: today, updatedAt: ts },
        },
    });

    // Full Chromium ("new headless"), not the default headless shell: in the shell the
    // sign-in relay iframe often never finishes loading once the popup is open, which
    // stalls the popup flow. That is a test-browser quirk, not app behaviour.
    // --disable-quic: HTTP/3 (UDP) is unreliable on some networks and only adds noise here.
    const browser = await chromium.launch({ channel: 'chromium', args: ['--disable-quic'] });

    // Every page load fetches the Firebase SDK (three never-changing, versioned files) from
    // Google's CDN, and on a poor connection a few percent of those fetches fail, which
    // leaves a blank page and stops the suite. The suite measures the app, not the
    // internet, so each file is downloaded from the CDN once (with retries) and pages get
    // that same copy. Pages only: a service worker's own requests still go to the network,
    // and the offline-launch context (section 11) is opened without this, with rawContext().
    const sdkCopies = new Map();
    const sdkCopy = (url) => {
        if (!sdkCopies.has(url)) sdkCopies.set(url, (async () => {
            for (let attempt = 1; ; attempt++) {
                try { const r = await fetch(url); if (!r.ok) throw new Error(String(r.status)); return await r.text(); } catch (e) { if (attempt >= 6) throw e; await new Promise((res) => setTimeout(res, 500 * attempt)); }
            }
        })());
        return sdkCopies.get(url);
    };
    const rawContext = browser.newContext.bind(browser);
    browser.newContext = async (options) => {
        const context = await rawContext(options);
        await context.route('https://www.gstatic.com/firebasejs/**', async (route) => {
            try { await route.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: await sdkCopy(route.request().url()) }); } catch (e) { await route.continue().catch(() => {}); }
        });
        return context;
    };

    // =====================================================================
    // 1. Signed out, phone viewport
    // =====================================================================
    const ctx = await browser.newContext(PHONE);
    await skipIntro(ctx);
    const page = await ctx.newPage();
    const errors = [];
    watchConsole(page, errors);
    await page.goto(APP);
    await page.waitForSelector('.column .user-card');
    await page.waitForSelector('#me-card');

    const names = await boardNames(page);
    check('board renders today\'s statuses, alphabetical', JSON.stringify(names) === JSON.stringify(['Alice', 'Marko', 'Wolfgang von Trapp-X', 'Zoe']), JSON.stringify(names));
    check('status dated yesterday is hidden', !names.includes('Ghost'));
    check('row whose uid does not hold its name is hidden (no second "Marko")', names.filter((n) => n === 'Marko').length === 1
        && await page.$$eval('.column .user-card', (c) => c[1].querySelector('.status-indicator').className.includes('skiing backcountry')));
    check('LATER 13:30 shown in split-flap tiles', await page.$eval('.column .flap', (e) => e.getAttribute('aria-label') === 'LATER 13:30' && e.querySelectorAll('.flap-char').length === 11));
    const rightSides = await page.$$eval('.column .user-card', (cards) => cards.map((c) => [...c.children].slice(2).map((e) => e.className + ':' + e.textContent).join('|') + c.textContent.replace(c.querySelector('.user-name').textContent, '')));
    check('Skiing Later with no time: right side of the row is blank', rightSides[3] === '', JSON.stringify(rightSides[3]));
    check('Skiing / Working rows still show "5m ago"', rightSides[0] === 'last-updated:5m ago5m ago' && rightSides[1] === 'last-updated:5m ago5m ago', JSON.stringify(rightSides.slice(0, 2)));
    check('signed out shows SIGN IN TO POST', (await page.textContent('#me-card')) === 'SIGN IN TO POST');
    check('footer note says statuses clear at 5pm', (await page.textContent('.reset-notice')) === '*Statuses clear at 5pm*');
    check('no horizontal overflow at 390px (20-char name + LATER tiles)', await page.evaluate(() => document.documentElement.scrollWidth <= 390));
    check('viewport meta has viewport-fit=cover', await page.$eval('meta[name=viewport]', (m) => m.content.includes('viewport-fit=cover')));
    check('black background', await page.evaluate(() => getComputedStyle(document.body).backgroundColor === 'rgb(0, 0, 0)'));
    check('VT323 font loaded', await page.evaluate(() => document.fonts.ready.then(() => document.fonts.check('20px VT323'))));

    const manifest = await page.evaluate(async () => {
        const r = await fetch(document.querySelector('link[rel=manifest]').href);
        return { ok: r.ok, json: await r.json() };
    });
    check('manifest loads: SKISTATUS, standalone, relative start_url/scope, black',
        manifest.ok && manifest.json.name === 'SKISTATUS' && manifest.json.display === 'standalone'
        && manifest.json.start_url === './' && manifest.json.scope === './'
        && manifest.json.background_color === '#000000' && manifest.json.theme_color === '#000000');
    const iconStatuses = await page.evaluate(async (icons) => Promise.all(
        [...icons, 'icons/apple-touch-icon.png'].map(async (src) => (await fetch(src)).status)), manifest.json.icons.map((i) => i.src));
    check('all icons load (192, 512, maskable, apple-touch)', iconStatuses.length === 4 && iconStatuses.every((s) => s === 200), iconStatuses.join(','));

    const sw = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.ready;
        const keys = await caches.keys();
        return { scope: reg.scope, state: reg.active && reg.active.state, keys, cached: await (await caches.open(keys[0])).keys().then((k) => k.map((r) => r.url)) };
    });
    check('service worker registered with scope ./', sw.scope === 'http://localhost:8000/' && !!sw.state, JSON.stringify(sw.scope));
    check('SW cached the app shell, plus only the versioned Firebase SDK files from off-origin', sw.keys.length === 1 && sw.cached.length >= 10 && sw.cached.every((u) => u.startsWith('http://localhost:8000/') || u.startsWith('https://www.gstatic.com/firebasejs/12.19.0/firebase-')), sw.cached.join(' '));

    check('tap targets >= 44px (signed out)', (await smallTapTargets(page)).length === 0, (await smallTapTargets(page)).join('; '));
    await shot(page, '1_signed_out_390x844.png');
    check('no console errors on signed-out load', errors.length === 0, errors.join(' | '));

    // =====================================================================
    // 2. Google sign-in (popup), the only sign-in method
    // =====================================================================
    await page.click('#me-card');
    await page.waitForSelector('#auth-modal.active');
    await page.waitForTimeout(400);   // let the slide-up animation finish
    check('sign-in sheet is a bottom sheet on a phone', await page.$eval('#auth-modal .modal-content', (el) => {
        const r = el.getBoundingClientRect(); return Math.round(r.bottom) === innerHeight && Math.round(r.width) === innerWidth; }));
    check('sign-in sheet offers Google only (no email field, no email-link text)', (await page.$$('input[type=email]')).length === 0
        && !/email/i.test(await page.textContent('#auth-modal')) && await page.isVisible('#google-btn'));
    check('tap targets >= 44px (sign-in sheet)', (await smallTapTargets(page)).length === 0, (await smallTapTargets(page)).join('; '));
    await shot(page, '2_sign_in_sheet.png');
    await googleSignIn(page);
    await page.waitForSelector('#name-modal.active');
    check('Google signInWithPopup completes (emulator) and asks for a board name', true);
    check('board name prefilled from the Google display name', (await page.inputValue('#name-input')).length > 0);
    check('inputs are >= 16px (no iOS zoom on focus)', await page.$$eval('input[type=text]', (els) => els.length === 1 && els.every((e) => parseFloat(getComputedStyle(e).fontSize) >= 16)));

    // =====================================================================
    // 3. Board name: validation + uniqueness
    // =====================================================================
    for (const bad of ['Bad<Name>', '...', "-'", 'A'.repeat(21)]) {
        await page.evaluate((v) => { const i = document.getElementById('name-input'); i.removeAttribute('maxlength'); i.value = v; }, bad);
        await page.click('#name-save-btn');
        check(`name "${bad}" rejected by the app`, (await page.textContent('#name-message')).includes('letters, numbers'));
    }
    await page.fill('#name-input', 'MARKO');
    await page.click('#name-save-btn');
    await page.waitForFunction(() => document.getElementById('name-message').textContent.includes('taken'));
    check('taken name rejected, case-insensitive (MARKO vs Marko)', true);
    await page.fill('#name-input', '  Ben   M. ');
    await page.click('#name-save-btn');
    await page.waitForSelector('#name-modal', { state: 'hidden' });
    const uid = await page.evaluate(() => {
        const k = Object.keys(localStorage).find((x) => x.startsWith('firebase:authUser:'));
        return JSON.parse(localStorage.getItem(k)).uid;
    });
    check('session persisted in localStorage (browserLocalPersistence)', !!uid);
    check('name tidied ("  Ben   M. " -> "Ben M.") and reserved under lowercased key', (await dbGet('names/ben m,')) === uid);
    check('profile written', JSON.stringify(await dbGet(`profiles/${uid}`)) === JSON.stringify({ name: 'Ben M.', nameKey: 'ben m,' }));
    await page.waitForFunction(() => document.querySelector('#me-card .user-name'));
    check('own row pinned at top: empty dot, name, faded TAP TO SET tiles; no status buttons under it', (await page.textContent('#me-card .user-name')) === 'Ben M.'
        && await page.$eval('#me-card .me-hint', (h) => h.getAttribute('aria-label') === 'TAP TO SET' && h.querySelectorAll('.flap-char').length === 10 && Number(getComputedStyle(h).opacity) < 0.5 && h.getClientRects().length > 0)
        && (await page.$$('.status-btn')).length === 0 && !(await page.$('#me-controls')));
    check('the name sheet was shown exactly once, at first sign-in', await page.$eval('#name-modal', (m) => !m.classList.contains('active')));
    check('own row is the first thing above the board', await page.evaluate(() =>
        document.getElementById('me-card').getBoundingClientRect().bottom <= document.querySelector('.column .user-card').getBoundingClientRect().top));

    // =====================================================================
    // 4. Tap your row to change status; backcountry toggle; time in line on the row (12:07 in Jackson)
    // =====================================================================
    await setClock(page, NOON07);
    const cdp = await ctx.newCDPSession(page);
    const dsf = async (n) => { await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: n, mobile: true }); await page.waitForTimeout(250); };
    const shot2x = async (name) => { if (!SHOTS) return; await dsf(2); await page.screenshot({ path: path.join(SHOTS, name) }); await dsf(1); };
    const myStatus = () => dbGet(`statuses/${uid}`);
    const dbSettles = async (test) => { for (let i = 0; i < 40; i++) { const v = await myStatus(); if (v && test(v)) return v; await page.waitForTimeout(100); } return myStatus(); };
    const noSheet = () => page.$$eval('.modal', (m) => m.every((x) => !x.classList.contains('active')));
    const dotIs = () => page.$eval('#status-dot .status-indicator', (d) => d.className.replace('status-indicator ', ''));
    const vis = (sel) => page.$eval(sel, (e) => e.getClientRects().length > 0);
    const word = () => page.$eval('#me-card .me-word', (w) => (w.getClientRects().length > 0 && w.firstChild ? w.firstChild.getAttribute('aria-label') : null));
    const WORD_GONE = 1400;                 // the status word shows for 1.2s after a tap
    check('no <input type=time>, no status sheet, no wheel window, no "No set time" box, no captions anywhere', (await page.$$('input[type=time], #status-modal, #later-picker, #no-time-checkbox, #time-picker, #me-tip')).length === 0);
    const dot0 = await page.$eval('#status-dot', (b) => { const r = b.getBoundingClientRect(), d = b.querySelector('.status-indicator'), cs = getComputedStyle(d);
        return { w: r.width, h: r.height, cls: d.className, bg: cs.backgroundColor, border: cs.borderTopWidth + ' ' + cs.borderTopStyle, label: b.getAttribute('aria-label') }; });
    check('no status today: the dot is an empty ring', /none/.test(dot0.cls) && dot0.bg === 'rgba(0, 0, 0, 0)' && dot0.border === '2px solid', JSON.stringify(dot0));
    check('dot hit area >= 44px, labelled for screen readers', dot0.w >= 44 && dot0.h >= 44 && /Tap to set Skiing/.test(dot0.label));
    check('time digits and backcountry toggle not shown before a status is set', !(await vis('#time-inline')) && !(await vis('#bc-toggle')));
    await shot(page, '3_row_not_set.png');
    await shot2x('24_tap_to_set.png');

    // tap anywhere on the row (here: the name) = Skiing, shown at once, saved ~800ms after the last tap
    const nameBox = await page.locator('#me-card .user-name').boundingBox();
    await page.mouse.move(nameBox.x + 10, nameBox.y + nameBox.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(200);
    check('pressed feedback while a finger is on the row', await page.$eval('#me-card', (c) => getComputedStyle(c).backgroundColor) !== 'rgb(0, 0, 0)');
    await page.mouse.up();
    check('tapping the NAME (not the dot) sets Skiing (green) at once, with a flip', (await dotIs()) === 'skiing' && await page.$eval('#status-dot', (b) => b.classList.contains('flip')
        && getComputedStyle(b.querySelector('.status-indicator')).animationName === 'dot-flip'));
    check('the status word SKIING flaps on the right of the row; TAP TO SET and the "ago" text are out of the way', (await word()) === 'SKIING'
        && await page.$eval('#me-card .me-word .flap', (f) => f.classList.contains('flip')) && !(await vis('#me-card .me-hint')) && !(await vis('#me-card .last-updated')));
    if (SHOTS) { await dsf(2); await tapRow(page); await page.waitForTimeout(500); await page.screenshot({ path: path.join(SHOTS, '25_status_flap.png') }); await tapRow(page); await tapRow(page); await dsf(1); }
    await page.waitForSelector('#me-card .status-indicator.skiing');
    check('nothing is written yet shortly after the tap (debounce)', (await myStatus()) === null);
    let st = await dbSettles((v) => v.status === 'skiing');
    check('saved by itself about 800ms after the last tap: right shape, no sheet, no Save button', st && st.status === 'skiing' && st.name === 'Ben M.' && st.date === today && st.backcountry === false
        && typeof st.updatedAt === 'number' && Object.keys(st).length === 5 && await noSheet() && !(await page.$('#save-status-btn')), JSON.stringify(st));
    await page.waitForTimeout(WORD_GONE);
    check('after ~1.2s the word gives way to the normal content ("Just now")', (await word()) === null && /Just now|\d+[mh] ago/.test(await page.textContent('#me-card .last-updated')) && await vis('#me-card .last-updated'),
        JSON.stringify([await word(), await page.textContent('#me-card .last-updated'), await vis('#me-card .last-updated'), await dotIs(), await page.$eval('#me-card', (c) => c.innerText)]));

    // cycling: skiing -> later -> working -> skiing; only the status you stop on is written
    const seen = new Set();
    let watching = true;
    const watcher = (async () => { while (watching) { const v = await myStatus(); if (v) seen.add(v.status); await new Promise((r) => setTimeout(r, 60)); } })();
    await page.click('#status-dot');
    const second = [await dotIs(), await word()];
    await tapRow(page);
    const third = [await dotIs(), await word()];
    await page.waitForTimeout(1500);
    watching = false; await watcher;
    check('cycle order Skiing -> Later (yellow) -> Working (red), by the dot, each tap showing its word', second.join() === 'later,LATER' && third.join() === 'working,WORKING', `${second} ${third}`);
    check('two quick taps = one write: "later" never reached the database, "working" did', seen.has('working') && !seen.has('later'), [...seen].join());
    await page.click('#status-dot');
    check('Working -> Skiing completes the cycle', (await dotIs()) === 'skiing');
    st = await dbSettles((v) => v.status === 'skiing');
    check('dot colours: green / yellow / red', await page.evaluate(() => ['skiing', 'later', 'working'].map((c) => { const d = document.createElement('span'); d.className = 'status-indicator ' + c; document.body.append(d);
        const col = getComputedStyle(d).backgroundColor; d.remove(); return col; }).join('|')) === 'rgb(0, 255, 0)|rgb(255, 255, 0)|rgb(255, 0, 0)');
    await page.waitForTimeout(WORD_GONE);

    // backcountry: small toggle on the row, off on every status change; tapping it does not cycle
    const bc = () => page.$eval('#bc-toggle', (b) => { const r = b.getBoundingClientRect(), n = document.querySelector('#me-card .user-name').getBoundingClientRect();
        return { on: b.getAttribute('aria-pressed') === 'true', inRow: !!b.closest('#me-card'), afterName: r.left >= n.left, w: r.width, h: r.height,
            small: parseFloat(getComputedStyle(b).fontSize) <= 16, ring: getComputedStyle(b.querySelector('.bc-ring')).borderTopColor }; });
    let b0 = await bc();
    check('backcountry toggle: small, on your own row, off by default', !b0.on && b0.inRow && b0.afterName && b0.small && b0.w >= 44 && b0.h >= 44, JSON.stringify(b0));
    await page.click('#bc-toggle');
    st = await dbSettles((v) => v.backcountry === true);
    b0 = await bc();
    check('tapping the toggle saves backcountry on (orange ring) and does NOT cycle the status', st.backcountry === true && st.status === 'skiing' && (await dotIs()).startsWith('skiing') && b0.on && b0.ring === 'rgb(255, 153, 0)'
        && await page.$eval('#me-card .status-indicator', (d) => d.classList.contains('backcountry')), JSON.stringify([st, b0]));
    await shot2x('17_dot_cycle.png');

    // Later: saved with no time. After the word, a faded "@ 12:15" rolls in on the row.
    const rollState = () => page.evaluate(() => ({ cls: [...document.querySelectorAll('#time-inline .wheel')].map((w) => w.classList.contains('roll')).join(),
        anim: getComputedStyle(document.querySelector('#wheel-hour .selected > *')).animationName, dur: getComputedStyle(document.querySelector('#wheel-hour .selected > *')).animationDuration,
        delay: getComputedStyle(document.querySelector('#wheel-minute .selected > *')).animationDelay, iter: getComputedStyle(document.querySelector('#wheel-hour .selected > *')).animationIterationCount,
        moving: new DOMMatrix(getComputedStyle(document.querySelector('#wheel-hour .selected > *')).transform).m42, value: document.getElementById('time-inline').dataset.value,
        ghost: document.getElementById('time-inline').classList.contains('ghost') }));
    if (SHOTS) await dsf(2);
    await page.click('#status-dot');
    check('Later: the word LATER shows first; the time is not there yet', (await word()) === 'LATER' && !(await vis('#time-inline')));
    await page.waitForFunction(() => document.getElementById('time-inline').getClientRects().length > 0, null, { timeout: 3000 });
    await page.waitForTimeout(200);
    const roll = await rollState();
    if (SHOTS) { await page.screenshot({ path: path.join(SHOTS, '23_ghost_roll.png') }); await dsf(1); }
    check('when the faded suggestion appears its digits ROLL in: ~1s, once, minute column staggered, really moving', roll.cls === 'true,true' && roll.anim === 'wheel-roll' && roll.dur === '0.9s'
        && roll.delay === '0.12s' && roll.iter === '1' && Math.abs(roll.moving) > 1, JSON.stringify(roll));
    check('during the roll the value is already the suggestion and nothing is accepted', roll.value === '12:15' && roll.ghost);
    st = await dbSettles((v) => v.status === 'later');
    check('changing status KEEPS backcountry on for the rest of the day', st.status === 'later' && st.backcountry === true && (await bc()).on, JSON.stringify(st));
    check('nothing about backcountry is kept on the device', await page.evaluate(() => Object.keys(localStorage).every((k) => !/backcountry|bc/i.test(k))));
    await page.waitForTimeout(1200);
    const ti = () => page.$eval('#time-inline', (t) => { const r = t.getBoundingClientRect(), h = t.querySelector('#wheel-hour'), m = t.querySelector('#wheel-minute'), row = document.getElementById('me-card').getBoundingClientRect(); const nameBox = document.querySelector('#me-card .user-name').getBoundingClientRect();
        const sel = h.querySelector('.selected'), hb = h.getBoundingClientRect(), peek = (el) => { if (!el) return 0; const b = el.getBoundingClientRect(); return Math.max(0, Math.min(b.bottom, hb.bottom) - Math.max(b.top, hb.top)); };
        return { shown: r.width > 0, ghost: t.classList.contains('ghost'), value: t.dataset.value, opacity: Number(getComputedStyle(sel).opacity),
            hour: sel.textContent, minute: m.querySelector('.selected').textContent, tiles: sel.querySelectorAll('.flap-char').length,
            hh: h.clientHeight, rowH: sel.offsetHeight, snap: getComputedStyle(h).scrollSnapType, overscroll: getComputedStyle(h).overscrollBehaviorY,
            touch: getComputedStyle(h).touchAction, role: h.getAttribute('role'), tab: h.tabIndex, options: [...h.querySelectorAll('[role=option]')].map((o) => o.textContent),
            mOptions: [...m.querySelectorAll('[role=option]')].map((o) => o.textContent), at: t.textContent.includes('@'),
            clear: getComputedStyle(t.querySelector('#time-clear')).visibility === 'visible', roll: [h, m].map((w) => w.classList.contains('roll')).join(),
            above: sel.previousElementSibling.textContent, below: sel.nextElementSibling.textContent, peekAbove: peek(sel.previousElementSibling), peekBelow: peek(sel.nextElementSibling),
            peekOpacity: Number(getComputedStyle(sel.nextElementSibling).opacity), centred: Math.abs((hb.top + hb.bottom) / 2 - (sel.getBoundingClientRect().top + sel.getBoundingClientRect().bottom) / 2) <= 1,
            oneLine: row.height <= 104 && r.top >= row.top && r.bottom <= row.bottom && r.top < nameBox.bottom && r.bottom > nameBox.top, rowHeight: row.height, scrollTop: h.scrollTop }; });
    let t0 = await ti();
    check('Later saves at once with NO time', !('laterTime' in st) && Object.keys(st).length === 5, JSON.stringify(st));
    check('after the roll: stopped, settled on "@ 12:15" (next quarter hour in Jackson), still faded, nothing saved by it', t0.roll === 'false,false' && t0.shown && t0.ghost && t0.value === '12:15' && t0.at
        && t0.opacity < 0.5 && t0.hour === '12' && t0.minute === '15' && !t0.clear && t0.centred && !('laterTime' in (await myStatus())), JSON.stringify(t0));
    check('only the hours 09 to 16 and the minutes 00, 15, 30, 45 can be picked', t0.options.join() === '09,10,11,12,13,14,15,16' && t0.mOptions.join() === '00,15,30,45');
    check('the digits are split-flap tiles in scroll-snap boxes, focusable listboxes', t0.tiles === 2 && t0.snap.startsWith('y') && t0.role === 'listbox' && t0.tab === 0, JSON.stringify(t0.snap));
    check('neighbouring values peek in faintly above and below (11 / 13 around 12), so it reads as scrollable', t0.above === '11' && t0.below === '13' && t0.peekAbove >= 8 && t0.peekBelow >= 8
        && t0.peekAbove < t0.rowH && t0.peekOpacity < 0.5 && t0.hh > t0.rowH, `${t0.peekAbove} ${t0.peekBelow} ${t0.peekOpacity}`);
    check('digits cannot drag the page: overscroll-behavior contain, touch-action pan-y', t0.overscroll === 'contain' && t0.touch === 'pan-y');
    check('the row stays on ONE line at 390px (short name), no sideways scroll', t0.oneLine && await page.evaluate(() => document.documentElement.scrollWidth <= 390), `row ${t0.rowHeight}px`);
    check('the suggestion never shows on other people\'s rows (Zoe is Later with no time)', (await page.$$('.column .ghost, .column .wheel, .column .time-inline')).length === 0);
    await shot2x('16_ghost_time.png');

    // accept by tapping the faded time (does not cycle the status)
    await page.click('#wheel-hour');
    st = await dbSettles((v) => v.laterTime === '12:15');
    t0 = await ti();
    check('tapping the faded time accepts it: solid, saved as 12:15, small x appears, status still Later', st.laterTime === '12:15' && st.status === 'later' && !t0.ghost && t0.opacity === 1 && t0.clear && t0.value === '12:15', JSON.stringify([st, t0]));

    // scrolling the digits
    const tp = () => page.$eval('#time-inline', (e) => e.dataset.value);
    const settles = (v) => page.waitForFunction((want) => document.getElementById('time-inline').dataset.value === want, v, { timeout: 5000 }).then(() => true, () => false);
    const saves = async (v) => (await dbSettles((x) => x.laterTime === v)).laterTime === v;
    const centre = async (id) => { const b = await page.locator(id).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
    const ROW = t0.rowH;
    const spin = async (id, rows) => { const c = await centre(id); await page.mouse.move(c.x, c.y); await page.mouse.wheel(0, rows * ROW); };
    const drag = async (id, rows) => { const c = await centre(id); await cdp.send('Input.synthesizeScrollGesture', { x: c.x, y: c.y, yDistance: -rows * ROW, gestureSourceType: 'touch', speed: 200 }); };
    await spin('#wheel-hour', 1);
    check('mouse wheel on the hour digits: 12 -> 13, snaps, saves itself', await settles('13:15') && await saves('13:15'), await tp());
    check('after settling the digits rest exactly on a value, centred', (await ti()).scrollTop === (13 - 9) * ROW && (await ti()).hour === '13' && (await ti()).centred);
    await drag('#wheel-minute', 1);
    check('touch drag on the minute digits: quarter-hour steps (15 -> 30), saves itself', await settles('13:30') && await saves('13:30'), await tp());
    await drag('#wheel-hour', -3);
    check('touch drag on the hour digits: 13 -> 10', await settles('10:30') && await saves('10:30'), await tp());
    await page.focus('#wheel-hour');
    await page.keyboard.press('End');
    check('keyboard: End -> 16 (the last hour)', await settles('16:30'), await tp());
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(400);
    check('non-looping: stays on 16 past the end (no wrap round to 09)', (await tp()) === '16:30');
    await page.keyboard.press('Home');
    check('keyboard: Home -> 09 (the first hour)', await settles('09:30'), await tp());
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(400);
    check('non-looping: stays on 09 before the start (no wrap round to 16)', (await tp()) === '09:30');
    for (let k = 0; k < 5; k++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    check('keyboard: ArrowDown x5, ArrowUp -> 13', await settles('13:30'), await tp());
    await page.focus('#wheel-minute');
    await page.keyboard.press('End');
    check('keyboard on minutes: End -> 45 (the last quarter)', await settles('13:45') && await saves('13:45'), await tp());
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(400);
    check('minutes do not loop either: stays on 45', (await tp()) === '13:45');
    await page.keyboard.press('Home');
    check('keyboard on minutes: Home -> 00', await settles('13:00'), await tp());
    for (let k = 0; k < 2; k++) await page.keyboard.press('ArrowDown');
    check('minutes to 30 (ArrowDown x2); saved', await settles('13:30') && await saves('13:30'), await tp());
    await page.waitForTimeout(500);
    st = await myStatus();
    check('saved status has the right shape', st.name === 'Ben M.' && st.status === 'later' && st.laterTime === '13:30' && st.backcountry === true && st.date === today && Object.keys(st).length === 6, JSON.stringify(st));
    check('none of that scrolling or key work cycled the status', (await dotIs()).startsWith('later'));

    // dragging the digits must not scroll the page (short viewport so the page can scroll)
    await page.setViewportSize({ width: 390, height: 420 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.focus('#wheel-hour'); await page.keyboard.press('End'); await settles('16:30');
    await page.waitForTimeout(500);
    await drag('#wheel-hour', 4);                      // already at the last value: nothing left to scroll inside
    await page.waitForTimeout(300);
    const pageY1 = await page.evaluate(() => window.scrollY);
    { const b = await page.locator('.column .user-card').first().boundingBox(); await cdp.send('Input.synthesizeScrollGesture', { x: b.x + 100, y: b.y + 10, yDistance: -150, gestureSourceType: 'touch', speed: 600 }); }
    const pageY2 = await page.evaluate(() => window.scrollY);
    check('dragging on the digits does not scroll the page (the same drag elsewhere does)', pageY1 === 0 && pageY2 > 50, `${pageY1} ${pageY2}`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.focus('#wheel-hour'); for (let k = 0; k < 3; k++) await page.keyboard.press('ArrowUp');
    check('back to 13:30', await settles('13:30') && await saves('13:30'));

    await page.click('#bc-toggle');
    st = await dbSettles((v) => v.backcountry === false);
    check('backcountry toggle (off) keeps the time (changing gear is not changing status)', st.backcountry === false && st.laterTime === '13:30', JSON.stringify(st));
    await page.click('#bc-toggle');
    st = await dbSettles((v) => v.backcountry === true);
    check('...and on again, time still kept', st.backcountry === true && st.laterTime === '13:30', JSON.stringify(st));
    check('tap targets >= 44px on the row (dot, BC, x)', (await smallTapTargets(page)).length === 0, (await smallTapTargets(page)).join('; '));
    check('own row is not duplicated in the board list', !(await boardNames(page)).includes('Ben M.'));
    t0 = await ti();
    check('with a saved time and BC on the row is still one line at 390px', t0.oneLine && await page.evaluate(() => document.documentElement.scrollWidth <= 390), `row ${t0.rowHeight}px`);
    await shot(page, '4_signed_in_board.png');
    await shot2x('18_inline_time.png');
    await shot2x('22_inline_time_peek.png');

    // the small x removes the time; the suggestion comes back, faded, and rolls in again
    await page.click('#time-clear');
    await page.waitForTimeout(120);
    const roll2 = await rollState();
    st = await dbSettles((v) => !('laterTime' in v));
    check('the small x removes the time: saved as plain Later (backcountry kept), status not cycled', st.status === 'later' && !('laterTime' in st) && st.backcountry === true && (await dotIs()).startsWith('later'), JSON.stringify(st));
    check('the suggestion is back and rolls in again (every appearance)', roll2.cls === 'true,true' && roll2.ghost && roll2.value === '12:15', JSON.stringify(roll2));
    await page.dispatchEvent('#wheel-hour', 'pointerdown');
    check('a touch during the roll stops it at once', (await rollState()).cls === 'false,false' && (await ti()).ghost && !('laterTime' in (await myStatus())));
    t0 = await ti();
    check('x hidden again but its space kept (digits do not jump)', !t0.clear && await page.$eval('#time-clear', (x) => x.getBoundingClientRect().width > 0));
    await shot(page, '5_later_no_time.png');
    // the suggestion follows Jackson's clock: always the next quarter hour, never past 23:45
    const ghostAt = async (hh, mm) => { await setClock(page, new Date(denverInstant(today, hh, mm).getTime() + 30000)); await page.waitForTimeout(250); return tp(); };
    check('suggestion at 03:00 in Jackson is 09:00 (the first time that can be picked)', (await ghostAt(3, 0)) === '09:00', await tp());
    check('suggestion at 08:50 is 09:00', (await ghostAt(8, 50)) === '09:00', await tp());
    check('suggestion at 09:05 is 09:15', (await ghostAt(9, 5)) === '09:15', await tp());
    check('on the quarter hour the suggestion is the next one (12:15 -> 12:30)', (await ghostAt(12, 15)) === '12:30', await tp());
    check('suggestion at 16:20 is 16:30', (await ghostAt(16, 20)) === '16:30', await tp());
    check('from 16:30 until the board rolls over at 17:00 it stays at 16:45, the last time that can be picked (16:31, 16:59)', (await ghostAt(16, 31)) === '16:45' && (await ghostAt(16, 59)) === '16:45', await tp());
    await setClock(page, NOON07);
    await page.waitForTimeout(400);
    check('none of that was saved', !('laterTime' in (await myStatus())) && (await tp()) === '12:15');
    // accept by scrolling
    await spin('#wheel-minute', 1);
    check('scrolling the faded digits accepts and saves in one go (12:15 -> 12:30)', await settles('12:30') && await saves('12:30') && !(await ti()).ghost, await tp());

    // Skiing again (two taps: later -> working -> skiing)
    await dotTo(page, 'skiing');
    const skiing = await dbSettles((v) => v.status === 'skiing');
    await page.waitForTimeout(WORD_GONE);
    check('moving on to skiing keeps the day\'s laterTime on the record (hidden) and backcountry on; time digits gone', skiing.status === 'skiing' && skiing.laterTime === '12:30' && skiing.backcountry === true && !(await vis('#time-inline')), JSON.stringify(skiing));
    check('own Skiing row shows the "ago" text again', /^(Just now|\d+[mh] ago)$/.test(await page.textContent('#me-card .last-updated')));   // clock is faked here, so the exact age varies

    // =====================================================================
    // 5. Rules as seen from the real client (signed in as Ben)
    // =====================================================================
    const clientWrites = await page.evaluate(async (args) => {
        const { getApp } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js');
        const { getDatabase, ref, set, remove, serverTimestamp } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js');
        const db = getDatabase(getApp());
        const attempt = (p, v) => set(ref(db, p), v).then(() => 'ok', (e) => e.code || String(e));
        const base = { name: 'Ben M.', status: 'later', backcountry: false, date: args.today, updatedAt: serverTimestamp() };
        return {
            other: await attempt('statuses/seed1', { ...base, name: 'Marko', status: 'working' }),
            badTime: await attempt(`statuses/${args.uid}`, { ...base, laterTime: '25:99' }),
            stealName: await attempt('names/marko', args.uid),
            freeOwnName: await remove(ref(db, 'names/ben m,')).then(() => 'ok', (e) => e.code || String(e)),
            own: await attempt(`statuses/${args.uid}`, { ...base, status: 'skiing' }),
        };
    }, { uid, today });
    check('client: writing another uid\'s status denied', clientWrites.other === 'PERMISSION_DENIED', clientWrites.other);
    check('client: bad laterTime denied', clientWrites.badTime === 'PERMISSION_DENIED', clientWrites.badTime);
    check('client: taking someone else\'s name denied', clientWrites.stealName === 'PERMISSION_DENIED', clientWrites.stealName);
    check('client: freeing own name while still using it denied', clientWrites.freeOwnName === 'PERMISSION_DENIED', clientWrites.freeOwnName);
    check('client: own status write ok', clientWrites.own === 'ok', clientWrites.own);
    check('Marko\'s status untouched', (await dbGet('statuses/seed1/status')) === 'skiing');
    errors.length = 0;   // the denied writes above log SDK warnings by design

    // =====================================================================
    // 6. Change name (old key released, status name follows)
    // =====================================================================
    const openChangeName = async () => { await page.click('#settings-btn'); await page.click('#change-name-btn'); };
    check('footer has no Sign out / Change name any more, just a small "..." settings button', !(await page.isVisible('#sign-out-btn')) && !(await page.isVisible('#change-name-btn'))
        && (await page.$$eval('#account-bar button', (b) => b.filter((x) => x.getClientRects().length).map((x) => x.id).join())) === 'settings-btn,how-install-btn');
    await openChangeName();
    await page.waitForSelector('#name-modal.active');
    check('change-name sheet prefilled with current name', (await page.inputValue('#name-input')) === 'Ben M.');
    await page.fill('#name-input', 'Benny');
    await page.click('#name-save-btn');
    await page.waitForSelector('#name-modal', { state: 'hidden' });
    check('old name key released', (await dbGet('names/ben m,')) === null);
    check('new name key reserved', (await dbGet('names/benny')) === uid);
    check('today\'s status carries the new name', (await dbGet(`statuses/${uid}/name`)) === 'Benny');
    check('own row shows new name', (await page.textContent('#me-card .user-name')) === 'Benny');
    await openChangeName();
    await page.fill('#name-input', 'BENNY');
    await page.click('#name-save-btn');
    await page.waitForSelector('#name-modal', { state: 'hidden' });
    await page.waitForTimeout(300);
    check('case-only rename works and status follows', (await dbGet(`statuses/${uid}/name`)) === 'BENNY' && (await dbGet('names/benny')) === uid);
    await openChangeName();
    await page.fill('#name-input', 'Benny');
    await page.click('#name-save-btn');
    await page.waitForSelector('#name-modal', { state: 'hidden' });

    // =====================================================================
    // 7. Session survives a reload; profile read failure is shown; date rollover
    // =====================================================================
    await page.clock.setFixedTime(new Date());        // reload on the real clock
    await page.reload();
    await page.waitForSelector('#me-card .user-name');
    check('still signed in after reload', (await page.textContent('#me-card .user-name')) === 'Benny');
    check('no console errors through the signed-in flow', errors.length === 0, errors.join(' | '));

    // Own profile unreadable (simulated by swapping the emulator's rules, then restoring them)
    await setRules(RULES.replace('"profiles": {', '"profiles_moved": {'));
    await page.reload();
    await page.waitForSelector('#me-card .user-name');
    await page.waitForTimeout(1500);
    check('profile read denied, name known on this device: row and buttons stay, no error, no name prompt, no sign-in prompt',
        (await page.textContent('#me-card .user-name')) === 'Benny' && await page.isVisible('#status-dot') && await noSheet()
        && !/PROFILE|SIGN IN/.test(await page.textContent('#me-card')));
    await page.evaluate(() => localStorage.removeItem('skistatus.profile'));
    await page.reload();
    await page.waitForFunction(() => document.getElementById('me-card') && /PROFILE/.test(document.getElementById('me-card').textContent));
    check('profile read denied with nothing remembered: says so instead of a blank space', (await page.textContent('#me-card')) === "CAN'T LOAD YOUR PROFILE - TAP TO RETRY"
        && await page.$eval('#name-modal', (e) => !e.classList.contains('active')));
    check('profile read denied: board still shown, still signed in', (await boardNames(page)).includes('Marko') && await page.isVisible('#settings-btn'));
    await shot(page, '6_profile_error.png');
    await setRules(RULES);
    await page.waitForSelector('#me-card .user-name', { timeout: 12000 });
    check('recovers by itself (silent retry) once the profile is readable, no tap needed', (await page.textContent('#me-card .user-name')) === 'Benny');
    errors.length = 0;

    // Reduced motion: no roll, no opening demo
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => { sessionStorage.setItem('qcDemo', '1'); localStorage.removeItem('skistatus.demoDay'); });
    await page.reload();
    await page.waitForSelector('#me-card .user-name');
    await page.waitForSelector('.column .user-card');
    await page.waitForSelector('#settings-btn', { state: 'visible' });
    const sampleDot = async (ms) => { const out = []; for (let t = 0; t < ms; t += 60) { out.push(await page.$eval('#status-dot .status-indicator', (d) => d.className.replace('status-indicator ', '').split(' ')[0])); await page.waitForTimeout(60); } return out.filter((v, k) => k === 0 || v !== out[k - 1]); };
    check('prefers-reduced-motion: no opening demo on the dot', (await sampleDot(1500)).join() === 'skiing');
    await dotTo(page, 'later');
    await page.waitForFunction(() => document.getElementById('time-inline').getClientRects().length > 0, null, { timeout: 3000 });
    await page.waitForTimeout(100);
    check('prefers-reduced-motion: the suggestion appears with no roll', (await page.$$eval('.wheel', (w) => w.some((x) => x.classList.contains('roll')))) === false
        && await page.$eval('#wheel-hour .selected > *', (e) => getComputedStyle(e).animationName === 'none'));
    await page.click('#wheel-minute');
    await dbSettles((v) => typeof v.laterTime === 'string');
    await dotTo(page, 'working');
    await dbSettles((v) => v.status === 'working');

    // Opening demo: first time the board shows each day, the dot flips green -> yellow -> red and settles back
    await page.emulateMedia({ reducedMotion: null });
    await page.evaluate(() => localStorage.removeItem('skistatus.demoDay'));
    const beforeDemo = await myStatus();
    await page.reload();
    await page.waitForSelector('#settings-btn', { state: 'visible' });
    const demoSeq = await sampleDot(2200);
    check('opening demo: dot flips green -> yellow -> red and settles back on the real status (working)', /^(working,)?skiing,later,working$/.test(demoSeq.join()), demoSeq.join());      // the first sample may already be inside the demo (it starts 250ms after the row appears)
    check('the demo saved nothing and is remembered for the day', JSON.stringify(await myStatus()) === JSON.stringify(beforeDemo) && await page.evaluate(() => JSON.parse(localStorage.getItem('skistatus.demoDay'))) === today
        && !(await page.$eval('#me-card', (c) => c.classList.contains('demo'))));
    await page.reload();
    await page.waitForSelector('#settings-btn', { state: 'visible' });
    check('same day, next open: no demo', (await sampleDot(1500)).join() === 'working');
    await page.evaluate(() => localStorage.removeItem('skistatus.demoDay'));
    await page.reload();
    await page.waitForSelector('#me-card.demo', { timeout: 5000 });
    await page.dispatchEvent('#me-card', 'pointerdown');
    check('a touch stops the demo at once, back on the real status', !(await page.$eval('#me-card', (c) => c.classList.contains('demo'))) && (await sampleDot(900)).join() === 'working');
    check('demo does not write anything even when interrupted', JSON.stringify(await myStatus()) === JSON.stringify(beforeDemo));
    await page.evaluate(() => sessionStorage.removeItem('qcDemo'));
    await dotTo(page, 'later');
    await page.waitForFunction(() => document.getElementById('time-inline').getClientRects().length > 0, null, { timeout: 3000 });
    await page.click('#wheel-minute');
    await dbSettles((v) => typeof v.laterTime === 'string');
    await page.emulateMedia({ reducedMotion: null });
    if (!(await myStatus()).backcountry) { await page.click('#bc-toggle'); await dbSettles((v) => v.backcountry === true); }
    await page.waitForTimeout(600);
    await page.evaluate(() => localStorage.removeItem('skistatus.board'));
    await page.reload();
    await page.waitForSelector('#me-card .user-name');
    await page.waitForSelector('.column .user-card');
    // the kept copy reappears once live data has arrived (the clock is moved only after that)
    await page.waitForFunction(() => localStorage.getItem('skistatus.board') !== null);
    check('after a reload a Later status shows its saved time, solid', await page.$eval('#time-inline', (t) => t.getClientRects().length > 0 && !t.classList.contains('ghost')));

    // Just after midnight in Jackson
    await setClock(page, denverInstant(tomorrow, 0, 0));
    await page.waitForFunction(() => document.querySelectorAll('.column .user-card').length === 0 && document.getElementById('board-message').textContent !== 'Loading...', null, { timeout: 10000 }).catch(() => {});
    check('Jackson date rollover: board empties without a reload', (await page.textContent('#board-message')) === 'No one has posted today.', await page.textContent('#board-message') + '|' + await page.textContent('#me-card'));
    check('own row resets after rollover: empty ring, TAP TO SET tiles, no time digits', await page.$eval('#me-card .me-hint', (h) => h.getAttribute('aria-label') === 'TAP TO SET' && h.getClientRects().length > 0)
        && await page.$eval('#status-dot .status-indicator', (d) => d.classList.contains('none')) && !(await page.$eval('#time-inline', (t) => t.getClientRects().length > 0)));
    // first status of the new day: backcountry starts off, although it was on yesterday
    const bcYesterday = (await myStatus()).backcountry;
    await tapRow(page);
    const newDay = await dbSettles((v) => v.date === tomorrow);
    check('new Jackson day: backcountry was on yesterday, the first status of the day starts with it OFF', bcYesterday === true && newDay.date === tomorrow && newDay.status === 'skiing' && newDay.backcountry === false
        && await page.$eval('#bc-toggle', (b) => b.getAttribute('aria-pressed') === 'false'), JSON.stringify(newDay));
    await setClock(page, new Date());
    // back to a Later status with a time for the real today, as the following checks expect
    await page.waitForTimeout(1500);
    await dotTo(page, 'later');
    await page.waitForFunction(() => document.getElementById('time-inline').getClientRects().length > 0, null, { timeout: 3000 });
    await page.click('#wheel-minute');
    await dbSettles((v) => v.date === today && typeof v.laterTime === 'string');

    // Sign out: only through settings, and only after a confirmation
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
    const signOutCalls = appSource.split('\n').filter((line) => /signOut\(/.test(line));
    check('app code calls signOut in exactly one place: the confirm button', signOutCalls.length === 1 && signOutCalls[0].includes("$('sign-out-confirm-btn')"), signOutCalls.join(' | '));
    check('app code never deletes the account or changes persistence away from local', !/deleteUser|browserSessionPersistence|inMemoryPersistence/.test(appSource) && /setPersistence\(auth, browserLocalPersistence\)/.test(appSource));
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-modal.active');
    await page.waitForTimeout(400);
    const buildShown = await page.textContent('#settings-build');
    const buildInCode = (appSource.match(/const BUILD = '([^']+)'/) || [])[1];
    let lastCommitDay = '';
    try { lastCommitDay = require('child_process').execSync('git log -1 --format=%cs -- app.js index.html styles.css sw.js', { cwd: path.join(__dirname, '..') }).toString().trim(); } catch (e) { /* not a git checkout */ }
    check('settings sheet shows the build string, and it is not older than the last commit to the app files', buildShown === `Build ${buildInCode}` && /^\d{4}-\d\d-\d\d[a-z]?$/.test(buildInCode)
        && (!lastCommitDay || buildInCode.slice(0, 10) >= lastCommitDay), `${buildShown} vs last commit ${lastCommitDay}`);
    check('settings sheet: Change name and Sign out, tap targets >= 44px', await page.isVisible('#change-name-btn') && await page.isVisible('#sign-out-btn') && (await smallTapTargets(page)).length === 0, (await smallTapTargets(page)).join('; '));
    await page.click('#sign-out-btn');
    check('Sign out asks first; nothing happens yet', await page.isVisible('#sign-out-confirm-btn') && !(await page.isVisible('#sign-out-btn')) && (await page.textContent('#me-card .user-name')) === 'Benny');
    await page.click('#sign-out-cancel-btn');
    await page.click('#settings-close-btn');
    await page.waitForTimeout(300);
    check('"Stay signed in" keeps the session', (await page.textContent('#me-card .user-name')) === 'Benny' && await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('firebase:authUser:'))));
    const bennyEmail = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith('firebase:authUser:')))).email);
    await page.click('#settings-btn');
    await page.click('#sign-out-btn');
    await page.click('#sign-out-confirm-btn');
    await page.waitForFunction(() => document.getElementById('me-card') && document.getElementById('me-card').textContent === 'SIGN IN TO POST');
    check('confirming signs out and returns to SIGN IN TO POST', await noSheet() && !(await page.isVisible('#settings-btn')) && await page.evaluate(() => localStorage.getItem('skistatus.profile') === null));
    check('signed-out viewer now sees Benny in the list', (await boardNames(page)).includes('Benny'));
    await ctx.close();

    // =====================================================================
    // 8. Other timezones and wrong device clocks still get Jackson's date
    // =====================================================================
    const tokyo = await browser.newContext({ ...PHONE, timezoneId: 'Asia/Tokyo' });
    await skipIntro(tokyo);
    const tpage = await tokyo.newPage();
    await tpage.goto(APP);
    await tpage.waitForSelector('.column .user-card');
    await setClock(tpage, NOON07);                    // 12:07 in Jackson = already tomorrow in Tokyo
    const tnames = await boardNames(tpage);
    check('Tokyo viewer (already tomorrow there) sees Jackson\'s today',
        await tpage.evaluate(() => new Date().getDate()) !== Number(today.slice(8)) && tnames.includes('Marko') && !tnames.includes('Ghost'), JSON.stringify(tnames));
    await tokyo.close();

    // Device clock two days fast from the moment the page loads: the server offset corrects it.
    const skew = await browser.newContext(PHONE);
    await skipIntro(skew);
    const sk = await skew.newPage();
    await sk.clock.setFixedTime(new Date(Date.now() + 2 * 86400000));
    await sk.goto(APP);
    await sk.waitForSelector('.column .user-card');
    const sknames = await boardNames(sk);
    check('device clock 2 days fast: board still shows the real today', sknames.includes('Marko') && !sknames.includes('Ghost'), JSON.stringify(sknames));
    check('device clock 2 days fast: "ago" text still sane', (await sk.textContent('.column .last-updated')).endsWith('m ago'), await sk.textContent('.column .last-updated'));
    await sk.click('#me-card');
    await googleSignIn(sk);
    await sk.waitForSelector('#name-modal.active');
    await sk.fill('#name-input', 'Skewed');
    await sk.click('#name-save-btn');
    await sk.waitForSelector('#name-modal', { state: 'hidden' });
    await dotTo(sk, 'working');
    await sk.waitForSelector('#me-card .status-indicator.working');
    await sk.waitForTimeout(1800);      // the save follows ~800ms after the last tap
    const skUid = await dbGet('names/skewed');
    check('device clock 2 days fast: status is stamped with the real Jackson date', (await dbGet(`statuses/${skUid}/date`)) === boardDate(new Date()), await dbGet(`statuses/${skUid}/date`));
    await skew.close();

    // =====================================================================
    // 9. Desktop layout
    // =====================================================================
    const ctxG = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    await skipIntro(ctxG);
    const g = await ctxG.newPage();
    const gErrors = [];
    watchConsole(g, gErrors);
    await g.goto(APP);
    await g.waitForSelector('#me-card');
    await g.waitForSelector('.column .user-card');
    check('desktop: two-column board', await g.evaluate(() => getComputedStyle(document.querySelector('.board-columns')).gridTemplateColumns.split(' ').length === 2));
    await g.click('#me-card');
    check('desktop: sheet is a centred dialog, not a bottom sheet', await g.$eval('#auth-modal .modal-content', (el) => el.getBoundingClientRect().bottom < innerHeight - 20));
    await shot(g, '7_desktop_1280.png');
    check('no console errors on desktop', gErrors.length === 0, gErrors.join(' | '));
    await ctxG.close();

    // =====================================================================
    // 10. Guided install + setup flow
    // =====================================================================
    const UA_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
    const UA_IPAD = 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
    const UA_INSTAGRAM = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0';
    const UA_CHROME_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1';
    // Safari 26 keeps "iPhone OS 18_6" in its name and says the real version in "Version/26.0"
    const UA_IOS26 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
    const UA_IOS17 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
    const UA_IOS_NOVERSION = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1';
    // The iPhone HOW card: the one big line, the icons to look for, where, the dim last step, the quiet links.
    const how = (pg) => pg.evaluate(() => {
        const w = document.querySelector('.ob-how');
        if (!w) return null;
        const lead = w.querySelector('.ob-lead'), look = w.querySelector('.ob-look'), icons = w.querySelector('.ob-icons'), where = w.querySelector('.ob-where'), then = w.querySelector('.ob-then');
        const share = icons.querySelector('.ob-share-glyph'), dots = icons.querySelector('.ob-safari-dots'), or = icons.querySelector('.ob-or'), stack = icons.querySelector('.ob-safari-stack');
        const mid = (e) => (e.getBoundingClientRect().top + e.getBoundingClientRect().bottom) / 2;
        const added = document.getElementById('ob-added');
        const texts = [...document.querySelectorAll('#onboard *')].filter((e) => e.children.length === 0 && e.textContent.trim() && e.getClientRects().length > 0 && !e.closest('.sr-only'));
        const size = (e) => parseFloat(getComputedStyle(e).fontSize);
        return { lead: lead.textContent, leadSize: size(lead), leadLines: Math.round(lead.getBoundingClientRect().height / (size(lead) * 1.15)),
            biggestOther: Math.max(...texts.filter((e) => e !== lead).map(size)),
            share: share ? { w: share.getBoundingClientRect().width, border: getComputedStyle(share).borderTopWidth, bg: getComputedStyle(share).backgroundColor } : null,
            dots: dots ? { bg: getComputedStyle(dots).backgroundColor, radius: getComputedStyle(dots).borderTopLeftRadius, border: getComputedStyle(dots).borderTopWidth, w: dots.getBoundingClientRect().width,
                fill: getComputedStyle(dots.querySelector('svg')).color } : null,
            or: or ? or.textContent : null,
            // the third way Share may be reached: three stacked rounded squares, drawn bare like the Share glyph
            stack: stack ? { w: stack.getBoundingClientRect().width, h: stack.getBoundingClientRect().height, border: getComputedStyle(stack).borderTopWidth, bg: getComputedStyle(stack).backgroundColor,
                color: getComputedStyle(stack.querySelector('svg')).color, squares: stack.querySelectorAll('svg rect, svg path').length, hidden: stack.querySelector('svg').getAttribute('aria-hidden'),
                said: stack.nextElementSibling && stack.nextElementSibling.className === 'sr-only' ? stack.nextElementSibling.textContent : null } : null,
            ors: [...icons.querySelectorAll('.ob-or')].map((e) => e.textContent).join(),
            // one row, in order (Share, dots, stack), nothing wrapped, clipped or squeezed, with room to swell 12% when it pulses
            oneRow: !!dots && !!stack && Math.abs(mid(share) - mid(dots)) < 4 && Math.abs(mid(dots) - mid(stack)) < 4 && share.getBoundingClientRect().right < dots.getBoundingClientRect().left
                && dots.getBoundingClientRect().right < stack.getBoundingClientRect().left && icons.getBoundingClientRect().height <= 60 && icons.scrollWidth <= icons.clientWidth
                && icons.getBoundingClientRect().left + (stack.getBoundingClientRect().right - icons.getBoundingClientRect().left) * 1.12 <= innerWidth && document.documentElement.scrollWidth <= innerWidth,
            rowRight: stack ? Math.round(stack.getBoundingClientRect().right) : null,
            sideBySide: !!dots && Math.abs((share.getBoundingClientRect().top + share.getBoundingClientRect().bottom) - (dots.getBoundingClientRect().top + dots.getBoundingClientRect().bottom)) < 8
                && share.getBoundingClientRect().right < dots.getBoundingClientRect().left,
            where: where.textContent, whereSize: size(where), whereUnderIcons: where.getBoundingClientRect().top >= icons.getBoundingClientRect().bottom,
            then: then.textContent.replace(/\s+/g, ' ').trim(), thenSize: size(then), thenOpacity: Number(getComputedStyle(then).opacity), thenIcon: !!then.querySelector('svg'),
            order: lead.getBoundingClientRect().bottom <= icons.getBoundingClientRect().top && where.getBoundingClientRect().bottom <= then.getBoundingClientRect().top,
            lowest: then.getBoundingClientRect().bottom, half: innerHeight / 2,
            tappable: w.querySelectorAll('button, a, [role=button], [tabindex], [onclick]').length, boxes: [...w.querySelectorAll('*')].filter((e) => parseFloat(getComputedStyle(e).borderTopWidth) > 0).length,
            cursor: getComputedStyle(lead).cursor,
            pulse: { on: look.classList.contains('pulse'), anim: getComputedStyle(look).animationName, color: getComputedStyle(icons).color, whereColor: getComputedStyle(where).color },
            tops: [lead, icons, where, then].map((e) => e.getBoundingClientRect().top).join(),
            added: { text: added.textContent, size: size(added), color: getComputedStyle(added).color, top: added.getBoundingClientRect().top },
            titleSize: size(document.getElementById('ob-title')),
            topBar: document.querySelector('.ob-top').getClientRects().length > 0,
            page: document.getElementById('onboard').innerText,
            moving: document.getAnimations().filter((x) => x.playState === 'running').length,
            // no arrow of any kind, and none of the earlier designs' parts
            arrows: document.querySelectorAll('.ob-point, .ob-point-line, .ob-point-head, .ob-way, .ob-there').length + (document.getElementById('ob-arrow').getClientRects().length > 0 ? 1 : 0),
            old: document.querySelectorAll('.sim, .ob-demo, .ob-how-step, .ob-how-icon, .ob-how-note, .ob-next, .ob-step1, .ob-steps').length };
    });
    const LEAD = "Share this page like you're texting it to a friend";
    const calmLook = (d) => !d.pulse.on && d.pulse.anim === 'none' && d.pulse.color === 'rgb(255, 255, 255)';
    // The WHY card: sample board and pitch.
    const why = (pg) => pg.evaluate(() => {
        const w = document.querySelector('.ob-why');
        if (!w) return null;
        const board = w.querySelector('.ob-sample'), rows = [...w.querySelectorAll('.ob-sample-row')], tile = w.querySelector('.flap-char');
        return { rows: rows.map((r) => `${r.querySelector('.status-indicator').className.replace('status-indicator ', '')} ${r.querySelector('.ob-sample-name').textContent} ${r.querySelector('.flap').getAttribute('aria-label')}`).join('|'),
            names: rows.map((r) => r.querySelector('.ob-sample-name').textContent), tag: w.querySelector('.ob-sample-tag') ? w.querySelector('.ob-sample-tag').textContent : null,
            dashed: getComputedStyle(board).borderTopStyle, real: board.classList.contains('real'), waiting: board.classList.contains('waiting'),
            count: w.querySelector('.ob-sample-count') ? w.querySelector('.ob-sample-count').textContent : null, height: board.getBoundingClientRect().height,
            html: board.querySelectorAll('b, i:not(.x), script, img').length,
            pitch: w.querySelector('.ob-pitch').textContent, flip: rows.length > 0 && rows.every((r) => r.querySelector('.flap').classList.contains('flip')),
            flipAnim: tile ? getComputedStyle(tile).animationName : null, flipCount: tile ? getComputedStyle(tile).animationIterationCount : null };
    });
    // What the WHY board should show for the statuses in the database right now (same rules as the app).
    const expectWhy = async () => {
        const st = (await dbGet('statuses')) || {}, nm = (await dbGet('names')) || {};
        const time = (x) => (x.status === 'later' && /^\d\d:\d\d$/.test(x.laterTime || '') ? x.laterTime : '');
        const order = { skiing: 0, later: 1, working: 2 };
        const rows = Object.entries(st).filter(([uid, x]) => x && x.date === today && nm[x.name.toLowerCase().replace(/\./g, ',')] === uid).map(([, x]) => x)
            .sort((a, b) => order[a.status] - order[b.status] || (time(a) || '99').localeCompare(time(b) || '99') || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
        const hill = rows.filter((x) => x.status !== 'working').length;
        return { rows: rows.slice(0, 3).map((x) => `${x.status}${x.backcountry ? ' backcountry' : ''} ${x.name} ${x.status === 'later' ? (time(x) ? `@ ${time(x)}` : 'LATER') : x.status.toUpperCase()}`).join('|'),
            total: rows.length, count: hill > 0 ? `${hill} on the hill today` : 'Nobody on the hill yet today', statuses: rows.map((x) => x.status) };
    };
    const UA_ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
    const SMALL = { viewport: { width: 375, height: 667 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true };   // small iPhone
    const PHONE2X = { ...PHONE, deviceScaleFactor: 2 };

    // What the flow is showing right now.
    const card = (pg) => pg.evaluate(() => {
        const o = document.getElementById('onboard');
        const vis = (el) => !!el && !el.hidden && el.getClientRects().length > 0;
        const body = o.querySelector('.ob-body');
        const arrow = document.getElementById('ob-arrow');
        return {
            open: vis(o), step: o.dataset.step || '', title: document.getElementById('ob-title').textContent,
            sub: document.getElementById('ob-sub').textContent, note: document.getElementById('ob-note').textContent,
            counter: /\b\d+\s+OF\s+\d+\b|step \d/i.test(o.innerText) || !!document.getElementById('ob-progress'),
            primary: vis(document.getElementById('ob-primary')) ? document.getElementById('ob-primary').textContent : null,
            primaryDisabled: document.getElementById('ob-primary').disabled,
            exit: vis(document.getElementById('ob-exit')) ? document.getElementById('ob-exit').textContent : null,
            back: getComputedStyle(document.getElementById('ob-back')).visibility === 'visible',
            arrow: vis(arrow) ? arrow.className : null,
            arrowAnim: vis(arrow) ? getComputedStyle(arrow.querySelector('svg')).animationName : null,
            fits: body.scrollHeight <= body.clientHeight + 1 && o.scrollHeight <= innerHeight + 1 && document.documentElement.scrollWidth <= innerWidth,
            covers: (() => { const r = o.getBoundingClientRect(); return r.top === 0 && r.left === 0 && Math.round(r.width) === innerWidth && Math.round(r.height) === innerHeight; })(),
            message: document.getElementById('ob-message').textContent,
            googleOffered: /google/i.test(o.textContent) || vis(document.getElementById('google-btn')),
            primaryBottom: Math.round(innerHeight - document.getElementById('ob-primary').getBoundingClientRect().bottom),
            primaryHeight: Math.round(document.getElementById('ob-primary').getBoundingClientRect().height),
            saved: JSON.parse(localStorage.getItem('skistatus.onboard') || '{}'),
        };
    });
    const obTargets = (pg) => pg.evaluate(() => [...document.querySelectorAll('#onboard button, #onboard input')].filter((el) => {
        const r = el.getBoundingClientRect(); return r.width > 0 && getComputedStyle(el).visibility === 'visible' && (r.width < 44 || r.height < 44); }).map((el) => el.id || el.className));
    // seenWhy: start past the WHY screen (most checks below are about the screens after it)
    // noGoogle: on a phone browser Firebase Auth fetches Google's sign-in helper
    // (apis.google.com) while it starts, and the board's data waits for that. The WHY
    // preview only waits 1.5s, so on a slow day the real board loses that race to the
    // internet, not to the app. Tests of the real-board preview refuse that fetch, so they
    // measure the app and the local emulator only. (No sign-in happens in those tests.)
    const newPage = async (options, init, seenWhy = true, noGoogle = false) => {
        const c = await browser.newContext(options);
        if (noGoogle) await c.route(/apis\.google\.com/, (r) => r.abort());
        if (seenWhy) await c.addInitScript(() => { try { if (!localStorage.getItem('skistatus.onboard')) localStorage.setItem('skistatus.onboard', JSON.stringify({ why: true })); } catch (e) { /* opaque origin */ } });
        if (init) await c.addInitScript(init);
        const pg = await c.newPage();
        const errs = [];
        watchConsole(pg, errs);
        await pg.goto(APP);
        return { c, pg, errs };
    };
    // Two ways a page learns it is the installed app. Safari sets navigator.standalone;
    // everything else answers the display-mode media query.
    const viaNavigatorStandalone = () => { Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true, configurable: true }); };
    const viaDisplayMode = () => {
        const real = window.matchMedia.bind(window);
        window.matchMedia = (q) => (/display-mode:\s*standalone/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : real(q));
    };

    // ---- 10a. iPhone Safari, not installed (small iPhone 375x667): ONE install card
    {
        const { c, pg, errs } = await newPage({ ...SMALL, userAgent: UA_IPHONE });
        await pg.waitForSelector('#onboard:not([hidden])');
        let k = await card(pg);
        check('iPhone Safari first visit: install flow takes over the whole screen before the board', k.open && k.covers && k.step === 'ios-install');
        check('no "N OF M" step counter anywhere on the card', !k.counter);
        let d = await how(pg);
        check('older Safari (Version/18): ONE dominant line "Share this page like you\'re texting it to a friend", the biggest text on the screen', d.lead === LEAD && d.leadSize >= 30 && d.leadSize > d.biggestOther && d.leadLines <= 3, JSON.stringify([d.lead, d.leadSize, d.biggestOther, d.leadLines]));
        check('under it the three ways Share may appear, in one row: Share "or" the three dots "or" the stacked squares, with a small "at the bottom of Safari"', d.share && d.dots && d.stack && d.ors === 'or,or' && d.sideBySide && d.oneRow && d.where === 'at the bottom of Safari'
            && d.whereSize <= 20 && d.whereUnderIcons && d.order, JSON.stringify([d.ors, d.where, d.sideBySide, d.oneRow]));
        check('then a dim "then tap Add to Home Screen"', d.then === 'then tap Add to Home Screen' && d.thenSize <= 20 && Math.abs(d.thenOpacity - 0.45) < 0.06 && d.thenIcon, JSON.stringify([d.then, d.thenOpacity]));
        check('nothing on the card competes: no I DID IT button, no Back, the title is a small grey label, old notes gone', k.primary === null && !k.back && !d.topBar && d.titleSize <= 18
            && !/No three dots|Open as Web App|I DID IT/i.test(d.page) && d.old === 0, d.page);
        check('there is NO arrow anywhere on the card, and nothing moves', d.arrows === 0 && d.moving === 0 && calmLook(d), JSON.stringify([d.arrows, d.moving, d.pulse]));
        check('the graphics do not look tappable: no boxes, no buttons, plain cursor', d.tappable === 0 && d.boxes === 0 && d.cursor === 'default', JSON.stringify([d.tappable, d.boxes, d.cursor]));
        await pg.click('.ob-lead');
        await pg.click('.ob-then');
        check('tapping the instruction or the last step navigates nowhere', (await card(pg)).step === 'ios-install' && JSON.stringify((await card(pg)).saved) === JSON.stringify(k.saved));
        check('the instructions sit in the top half of the screen (the share sheet covers the bottom half)', d.lowest <= d.half, `${d.lowest} vs ${d.half}`);
        check('small quiet link low on the page: "Added it? Open SKISTATUS from your home screen"', d.added.text === 'Added it? Open SKISTATUS from your home screen' && d.added.size <= 16
            && d.added.color === 'rgb(136, 136, 136)' && d.added.top > d.half, JSON.stringify(d.added));
        check('sign-in is not offered in the browser tab', !k.googleOffered);
        check('quiet "Just look at the board" exit', k.exit === 'Just look at the board'
            && await pg.$eval('#ob-exit', (e) => getComputedStyle(e).color === 'rgb(136, 136, 136)' && parseFloat(getComputedStyle(e).fontSize) <= 16));
        check('fits a small iPhone (375x667) without scrolling', k.fits);
        check('tap targets >= 44px in the flow', (await obTargets(pg)).length === 0, (await obTargets(pg)).join());
        await pg.click('#ob-added');
        k = await card(pg);
        check('"Added it?" -> NOW OPEN SKISTATUS (on your home screen); no Continue, sign-in happens in the app', k.step === 'ios-open' && k.title === 'NOW OPEN SKISTATUS' && k.primary === null
            && !k.googleOffered && /sign in inside the app/.test(k.note) && k.back && !k.counter && k.fits);
        await pg.reload();
        await pg.waitForSelector('#onboard:not([hidden])');
        k = await card(pg);
        check('resumable: after leaving and coming back it reopens where it was', k.step === 'ios-open' && k.saved.step === 1);
        check('tap targets >= 44px (with Back)', (await obTargets(pg)).length === 0, (await obTargets(pg)).join());
        await pg.click('#ob-back');
        check('Back returns to the install card', (await card(pg)).step === 'ios-install');
        await pg.click('#ob-added');
        await pg.click('#ob-exit');
        await pg.waitForSelector('.column .user-card');
        k = await card(pg);
        check('"Just look at the board" closes the flow and shows the board', !k.open && k.saved.exited === true && (await boardNames(pg)).includes('Marko'));
        await pg.reload();
        await pg.waitForSelector('.column .user-card');
        check('dismissal is remembered: not shown again on the next visit', !(await card(pg)).open);
        await pg.click('#me-card');
        k = await card(pg);
        check('"SIGN IN TO POST" in a phone browser reopens the install flow (no sign-in sheet), where it left off',
            k.open && k.step === 'ios-open' && !(await pg.$eval('#auth-modal', (m) => m.classList.contains('active'))));
        await pg.click('#ob-exit');
        check('footer has a small "How to install" link', (await pg.textContent('#how-install-btn')) === 'How to install' && await pg.isVisible('#how-install-btn'));
        await pg.click('#how-install-btn');
        check('"How to install" reopens the flow any time', (await card(pg)).open);
        check('no console errors on the iPhone install path', errs.length === 0, errs.join(' | '));
        await c.close();
    }
    // ---- same card at 390x844, screenshot
    {
        const { c, pg } = await newPage({ ...PHONE2X, userAgent: UA_IPHONE });
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        check('fits 390x844', (await card(pg)).fits);
        await shot(pg, '19_ios_install_card.png');
        await c.close();
    }
    {
        const { c, pg } = await newPage({ ...SMALL, userAgent: UA_IPHONE, reducedMotion: 'reduce' });
        await pg.waitForSelector('#onboard:not([hidden])');
        const k = await card(pg);
        check('prefers-reduced-motion: same card, nothing moving; fits a small iPhone', (await how(pg)).lead === LEAD && k.fits && (await how(pg)).moving === 0);
        await c.close();
    }
    {
        const { c, pg } = await newPage({ viewport: { width: 820, height: 1180 }, deviceScaleFactor: 1, hasTouch: true, userAgent: UA_IPAD });
        await pg.waitForSelector('#onboard:not([hidden])');
        const k = await card(pg);
        const dp = await how(pg);
        check('iPad: the same line, Share icon only, "at the top right"; no arrow', k.step === 'ios-install' && dp.lead === LEAD && dp.share && !dp.dots && dp.or === null && dp.where === 'at the top right' && dp.arrows === 0, JSON.stringify([dp.where, dp.arrows]));
        await c.close();
    }

    // ---- 10a-2. WHY screen first, then the right HOW card for each iPhone browser
    const SIZES = [['390', PHONE2X], ['375', SMALL]];
    // Nobody has posted today: the WHY board falls back to the made-up example.
    const keptStatuses = await dbGet('statuses');
    await ownerPut('statuses', null);
    {   // WHY on iPhone (first visit, nothing stored), empty day
        const { c, pg, errs } = await newPage({ ...PHONE2X, userAgent: UA_IOS26 }, null, false);
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        await pg.waitForSelector('.ob-sample-row');
        let k = await card(pg);
        let w = await why(pg);
        check('first visit on iPhone opens the WHY screen: SKISTATUS, "See who\'s on the hill, and when."', k.open && k.covers && k.step === 'why' && k.title === 'SKISTATUS' && k.sub === "See who's on the hill, and when.", JSON.stringify(k));
        check('WHY on a day nobody has posted: the 3-row EXAMPLE board (green ALEX SKIING, yellow SAM @ 10:30, red JO WORKING), no count line', !w.real && w.count === null && w.rows === 'skiing ALEX SKIING|later SAM @ 10:30|working JO WORKING', w.rows);
        const takenNames = Object.keys((await dbGet('names')) || {});
        check('WHY: clearly sample data (EXAMPLE tag, dashed frame, names nobody on the board has)', w.tag === 'EXAMPLE' && w.dashed === 'dashed'
            && w.names.every((n) => !takenNames.includes(n.toLowerCase())), takenNames.join());
        check('WHY: the tiles flip once on load, then stay still', w.flip && w.flipAnim !== 'none' && w.flipCount === '1', JSON.stringify(w));
        await pg.waitForTimeout(1500);
        check('WHY: nothing is moving after the flip; no arrow on this screen', await pg.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length) === 0 && k.arrow === null);
        check('WHY: a small "Tap your dot to tell your crew." under the board (the old "without texting" line is gone) and ONE big button, plus the quiet exit', w.pitch === 'Tap your dot to tell your crew.'
            && await pg.$eval('.ob-pitch', (p) => parseFloat(getComputedStyle(p).fontSize) <= 18 && p.getBoundingClientRect().height < 30) && !/without texting|skiing today/i.test(await pg.innerText('#onboard')) && k.primary === 'GET IT' && k.primaryHeight >= 60
            && k.exit === 'Just look at the board' && !k.back && !k.googleOffered && !k.counter);
        check('WHY fits 390x844; tap targets >= 44px', k.fits && (await obTargets(pg)).length === 0);
        if (SHOTS) await pg.screenshot({ path: path.join(SHOTS, '42_why_empty_fallback.png') });
        await pg.click('#ob-primary');
        k = await card(pg);
        check('the button -> the HOW card', k.step === 'ios-install' && k.saved.why === true && (await how(pg)) !== null);
        await pg.reload();
        await pg.waitForSelector('#onboard:not([hidden])');
        check('resumable: after a reload it reopens on HOW, not WHY again', (await card(pg)).step === 'ios-install');
        check('WHY/HOW on iPhone: no console errors', errs.length === 0, errs.join(' | '));
        await c.close();
    }
    {   // WHY at 375x667 and under reduced motion
        const { c, pg } = await newPage({ ...SMALL, userAgent: UA_IOS26 }, null, false);
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        await pg.waitForTimeout(1200);
        check('WHY fits a small iPhone (375x667) without scrolling', (await card(pg)).step === 'why' && (await card(pg)).fits && (await obTargets(pg)).length === 0);
        await c.close();
        const r = await newPage({ ...SMALL, userAgent: UA_IOS26, reducedMotion: 'reduce' }, null, false);
        await r.pg.waitForSelector('.ob-sample-row');
        check('WHY under reduced motion: no flip', (await why(r.pg)).flipAnim === 'none');
        await r.c.close();
    }
    await ownerPut('statuses', keptStatuses);
    {   // WHY with today's REAL board
        const want = await expectWhy();
        const { c, pg, errs } = await newPage({ ...PHONE2X, userAgent: UA_IOS26 }, null, false, true);
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        await pg.waitForSelector('.ob-sample.real .ob-sample-row');
        await pg.waitForTimeout(1000);
        const w = await why(pg), k = await card(pg);
        check('WHY with people on the board today: shows the REAL board, up to 3 rows, same people as the database', want.total > 3 && w.real && w.rows === want.rows && w.names.length === 3, `${w.rows} / ${want.rows}`);
        check('WHY real board order: skiing first, then later (by time), then working', want.statuses.join() === [...want.statuses].sort((a, b) => ({ skiing: 0, later: 1, working: 2 }[a] - { skiing: 0, later: 1, working: 2 }[b])).join()
            && /^skiing/.test(w.rows), w.rows);
        check('WHY real board: a count line "N on the hill today" (skiing + later)', w.count === want.count && /^\d+ on the hill today$/.test(w.count), `${w.count} / ${want.count}`);
        check('WHY real board: no dashed frame and no EXAMPLE tag', w.tag === null && w.dashed === 'solid' && !/EXAMPLE|ALEX|SAM\b/.test(await pg.innerText('#onboard')));
        check('WHY real board: no sign-in was needed, fits 390x844, tiles flipped once', !(await pg.evaluate(() => Object.keys(localStorage).some((x) => x.startsWith('firebase:authUser')))) && k.fits && w.flip && w.flipCount === '1');
        if (SHOTS) await pg.screenshot({ path: path.join(SHOTS, '43_why_ios.png') });

        // names are people's own text: shown as text, never as HTML
        const evil = '<b>Bo<i>';
        await ownerPut(`names/${encodeURIComponent(evil.toLowerCase())}`, 'xssuid');
        await ownerPut('statuses/xssuid', { name: evil, status: 'skiing', backcountry: false, date: today, updatedAt: Date.now() });
        await pg.waitForFunction((n) => [...document.querySelectorAll('.ob-sample-name')].some((e) => e.textContent === n), evil, { timeout: 5000 }).catch(() => {});
        const x = await why(pg);
        check('a name containing <b> shows as plain text on the WHY board (no HTML made from it)', x.names.includes(evil) && x.html === 0 && (await pg.$$('.ob-sample b, .ob-sample-name *')).length === 0, x.names.join(' | '));
        check('the WHY board follows the live board (the new person appeared without a reload)', x.names.includes(evil) && x.real);
        await ownerPut('statuses/xssuid', null);
        await ownerPut(`names/${encodeURIComponent(evil.toLowerCase())}`, null);
        check('WHY real board: no console errors', errs.filter((e) => !/Failed to load resource|apis\.google\.com/.test(e)).length === 0, errs.join(' | '));

        // the stored copy of today's board is used at once, with the database out of reach
        await pg.waitForTimeout(500);
        await c.route(/127\.0\.0\.1:9000/, (r) => r.abort());
        await c.routeWebSocket(/127\.0\.0\.1:9000/, (ws) => ws.close());
        await pg.reload();
        await pg.waitForSelector('#onboard:not([hidden])');
        const fast = await pg.waitForSelector('.ob-sample.real .ob-sample-row', { timeout: 700 }).then(() => true, () => false);
        check('with a stored copy of today\'s board the real preview shows at once, database unreachable', fast && (await why(pg)).rows === want.rows, (await why(pg)).rows);
        await pg.waitForTimeout(2000);
        check('...and it stays the real board (the 1.5s fallback does not replace it)', (await why(pg)).real);
        await c.close();
    }
    {   // Google's sign-in helper is slow (a phone on a weak signal): the preview must not wait for it
        const want = await expectWhy();
        const c = await browser.newContext({ ...PHONE2X, userAgent: UA_IOS26 });
        let helperAsked = 0, helperAnswered = 0;
        await c.route(/apis\.google\.com/, async (r) => { helperAsked++; await new Promise((res) => setTimeout(res, 3000)); helperAnswered++; await r.continue().catch(() => {}); });
        const pg = await c.newPage();
        const errs = [];
        watchConsole(pg, errs);
        await pg.goto(APP, { waitUntil: 'commit' });      // not 'load': slow web fonts would use up the 1.5s being measured
        await pg.waitForSelector('#onboard:not([hidden])');
        const t0 = Date.now();
        const inTime = await pg.waitForSelector('.ob-sample.real .ob-sample-row', { timeout: 1500 }).then(() => true, () => false);
        const took = Date.now() - t0;
        const w = await why(pg);
        check('iPhone, apis.google.com delayed 3s: the WHY screen shows the REAL board within 1.5s (WHY_WAIT_MS), not the example', inTime && w.real && w.rows === want.rows && w.count === want.count && w.tag === null, `${took}ms ${w.rows}`);
        check('...and that was while the sign-in helper was still held back (asked for, not yet answered)', helperAsked > 0 && helperAnswered === 0, `${helperAsked}/${helperAnswered}`);
        await pg.waitForTimeout(2000);
        check('...and it stays the real board after the 1.5s fallback time has passed', (await why(pg)).real && (await why(pg)).tag === null && !/EXAMPLE|ALEX/.test(await pg.innerText('#onboard')));
        if (SHOTS) { await pg.evaluate(() => document.fonts.ready); await pg.screenshot({ path: path.join(SHOTS, '45_why_real_board_slow_auth.png') }); }
        // once sign-in has finished starting, the live board takes over and the preview follows it
        await ownerPut('statuses/lateuid', { name: 'Aaa Late', status: 'skiing', backcountry: false, date: today, updatedAt: Date.now() });
        await ownerPut('names/aaa late', 'lateuid');
        const followed = await pg.waitForFunction(() => [...document.querySelectorAll('.ob-sample-name')].some((e) => e.textContent === 'Aaa Late'), null, { timeout: 15000 }).then(() => true, () => false);
        check('...then the live board takes over: a new person appears on the preview without a reload', followed && helperAnswered > 0, `${helperAsked}/${helperAnswered}`);
        check('...with no sign-in and no console errors', !(await pg.evaluate(() => Object.keys(localStorage).some((x) => x.startsWith('firebase:authUser')))) && errs.length === 0, errs.join(' | '));
        await ownerPut('statuses/lateuid', null);
        await ownerPut('names/aaa late', null);
        await c.close();

        // the installed app never makes the extra read (its board is unchanged)
        const ca = await browser.newContext({ ...PHONE2X, userAgent: UA_IOS26 });
        await ca.addInitScript(viaNavigatorStandalone);
        const rest = [];
        ca.on('request', (q) => { if (/\.json\?/.test(q.url()) && /127\.0\.0\.1:9000/.test(q.url())) rest.push(q.url()); });
        const pa = await ca.newPage();
        await pa.goto(APP);
        await pa.waitForTimeout(1500);
        check('the installed app does not make the extra public read (only browser tabs do)', rest.length === 0, rest.join(' '));
        await ca.close();
        const cb = await browser.newContext({ ...PHONE2X, userAgent: UA_IOS26 });
        const restB = [];
        cb.on('request', (q) => { if (/\.json\?/.test(q.url()) && /127\.0\.0\.1:9000/.test(q.url())) restB.push(new URL(q.url()).pathname); });
        const pb = await cb.newPage();
        await pb.goto(APP);
        await pb.waitForTimeout(1000);
        check('a browser tab reads only the public /statuses and /names that way (never /profiles)', restB.sort().join() === '/names.json,/statuses.json', restB.join(' '));
        await cb.close();
    }
    {   // slow or failed read, nothing stored: never wait on the network
        const c = await browser.newContext({ ...PHONE2X, userAgent: UA_IOS26 });
        await c.route(/127\.0\.0\.1:9000/, (r) => r.abort());
        await c.routeWebSocket(/127\.0\.0\.1:9000/, (ws) => ws.close());
        const pg = await c.newPage();
        await pg.goto(APP, { waitUntil: 'commit' });      // not 'load': slow web fonts would use up the 1.5s being measured
        await pg.waitForSelector('#onboard:not([hidden])');
        const t0 = Date.now();
        const early = await why(pg), k = await card(pg);
        check('database unreachable: the WHY screen is up at once with its button; the board space is held, empty', k.step === 'why' && k.primary === 'GET IT' && early.waiting && early.rows === '' && early.height > 120, JSON.stringify(early));
        await pg.waitForSelector('.ob-sample-tag', { timeout: 4000 }).catch(() => {});
        const took = Date.now() - t0;
        const late = await why(pg);
        check('...and after about 1.5s it falls back to the EXAMPLE board', late.tag === 'EXAMPLE' && late.rows === 'skiing ALEX SKIING|later SAM @ 10:30|working JO WORKING' && !late.real && took > 900 && took < 2600, `${took}ms`);
        check('...without the layout jumping (the held space is the board\'s size)', Math.abs(late.height - early.height) <= 4, `${early.height} -> ${late.height}`);
        await c.close();
    }
    // One Safari card for every Safari version: where Share sits depends on a tab-layout
    // setting the page cannot read, so the card shows both icons and no arrow.
    const safariPages = {};
    for (const [what, ua] of [['Safari 26', UA_IOS26], ['Safari 17', UA_IOS17], ['Safari with no readable version', UA_IOS_NOVERSION]]) {
        for (const [size, dims] of SIZES) {
            const { c, pg, errs } = await newPage({ ...dims, userAgent: ua });
            await pg.waitForSelector('#onboard:not([hidden])');
            await pg.evaluate(() => document.fonts.ready);
            await pg.waitForTimeout(200);
            const d = await how(pg), k = await card(pg);
            safariPages[`${what}/${size}`] = d.page;
            check(`${what} at ${size}px: big "Share this page like you're texting it to a friend", the biggest text, at most 3 lines`, k.step === 'ios-install' && d.lead === LEAD && d.leadSize >= 30
                && d.leadSize > d.biggestOther * 1.5 && d.leadLines <= 3, JSON.stringify([d.lead, d.leadSize, d.biggestOther, d.leadLines]));
            check(`${what} at ${size}px: Share "or" the three dots side by side, drawn as Safari draws them (bare Share glyph; filled dark-grey circle with white dots)`, d.share && d.share.border === '0px' && d.share.bg === 'rgba(0, 0, 0, 0)' && d.share.w >= 40
                && d.dots && d.dots.bg === 'rgb(58, 58, 60)' && d.dots.radius === '50%' && d.dots.border === '0px' && d.dots.fill === 'rgb(255, 255, 255)' && d.dots.w >= 44 && d.or === 'or' && d.sideBySide && d.boxes === 0, JSON.stringify([d.share, d.dots]));
            check(`${what} at ${size}px: a third icon, the stacked squares (three rounded squares, bare like the Share glyph, white, same size), after a second "or"; all three in ONE row that fits the screen`, d.stack && d.stack.squares === 3
                && d.stack.border === '0px' && d.stack.bg === 'rgba(0, 0, 0, 0)' && d.stack.color === 'rgb(255, 255, 255)' && d.stack.w === d.share.w && d.stack.h === d.stack.w && d.stack.hidden === 'true' && d.stack.said === 'the stacked squares'
                && d.ors === 'or,or' && d.oneRow, JSON.stringify([d.stack, d.ors, d.oneRow, d.rowRight]));
            check(`${what} at ${size}px: small "at the bottom of Safari" under the icons, then dim "then tap Add to Home Screen"; all in the top half`, d.where === 'at the bottom of Safari' && d.whereSize <= 20 && d.whereUnderIcons
                && d.then === 'then tap Add to Home Screen' && Math.abs(d.thenOpacity - 0.45) < 0.06 && d.order && d.lowest <= d.half, `${d.where} / ${d.then} / ${d.lowest} vs ${d.half}`);
            check(`${what} at ${size}px: no arrow at all, nothing moving, no numbered steps, no I DID IT or Back`, d.arrows === 0 && d.moving === 0 && d.old === 0 && k.primary === null && !k.back && !d.topBar
                && !/No three dots|Open as Web App|I DID IT|below|Down there/i.test(d.page) && d.tappable === 0, d.page);
            check(`${what} at ${size}px: two small quiet links low down ("Added it?..." and "Just look at the board"); fits; tap targets >= 44px`, d.added.text.startsWith('Added it?') && d.added.size <= 16 && d.added.top > d.half
                && k.exit === 'Just look at the board' && k.fits && (await obTargets(pg)).length === 0, (await obTargets(pg)).join());
            if (what === 'Safari 26') {
                if (SHOTS && size === '390') await pg.screenshot({ path: path.join(SHOTS, '43_how_ios.png') });
                if (SHOTS) await pg.screenshot({ path: path.join(SHOTS, size === '390' ? '47_how_ios_three_icons.png' : `47_how_ios_three_icons_${size}.png`) });
                // tap-redirect: a tap on a drawn icon goes nowhere; the icons and the "at the bottom" line pulse
                await pg.click('.ob-safari-dots');
                await pg.waitForTimeout(150);
                const hit = await how(pg), after = await card(pg);
                check(`Safari 26 at ${size}px: tapping the drawn dots navigates nowhere`, after.step === 'ios-install' && JSON.stringify(after.saved) === JSON.stringify(k.saved) && after.open);
                check(`Safari 26 at ${size}px: ...the icon row and "at the bottom of Safari" pulse green for a moment`, calmLook(d) && hit.pulse.on && hit.pulse.anim === 'ob-look-pulse'
                    && hit.pulse.color === 'rgb(0, 255, 0)' && hit.pulse.whereColor === 'rgb(0, 255, 0)', JSON.stringify(hit.pulse));
                check(`Safari 26 at ${size}px: ...no arrow appears and nothing shifts`, hit.arrows === 0 && hit.tops.split(',')[0] === d.tops.split(',')[0] && hit.tops.split(',')[3] === d.tops.split(',')[3], `${d.tops} / ${hit.tops}`);
                if (SHOTS && size === '390') { await pg.waitForTimeout(150); await pg.screenshot({ path: path.join(SHOTS, '43_how_tap_pulse.png') }); }
                await pg.waitForTimeout(2100);
                const calm = await how(pg);
                check(`Safari 26 at ${size}px: after a moment it is calm again (white, still)`, calmLook(calm) && calm.pulse.whereColor === 'rgb(187, 187, 187)' && calm.moving === 0, JSON.stringify(calm.pulse));
                await pg.click('.ob-share-glyph');
                await pg.waitForTimeout(150);
                check(`Safari 26 at ${size}px: tapping the drawn Share icon, or the big line, does the same and navigates nowhere`, (await how(pg)).pulse.on && (await card(pg)).step === 'ios-install');
                await pg.waitForTimeout(2100);
                await pg.click('.ob-safari-stack');
                await pg.waitForTimeout(150);
                const hit3 = await how(pg);
                check(`Safari 26 at ${size}px: tapping the drawn stacked squares pulses too, the squares turn green with the other icons, and it navigates nowhere`, calmLook(await how(pg)) === false && hit3.pulse.on && hit3.pulse.anim === 'ob-look-pulse'
                    && hit3.stack.color === 'rgb(0, 255, 0)' && hit3.pulse.color === 'rgb(0, 255, 0)' && (await card(pg)).step === 'ios-install' && hit3.tops.split(',')[0] === d.tops.split(',')[0], JSON.stringify([hit3.pulse, hit3.stack]));
            }
            check(`${what} at ${size}px: no console errors`, errs.length === 0, errs.join(' | '));
            await c.close();
        }
    }
    check('every Safari version gets the very same card (no version split)', new Set(Object.values(safariPages)).size === 1, [...new Set(Object.values(safariPages))].join(' /// '));
    for (const [size, dims] of SIZES) {   // Chrome on iPhone: Share at the top right, in the address bar
        const { c, pg, errs } = await newPage({ ...dims, userAgent: UA_CHROME_IOS });
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        await pg.waitForTimeout(200);
        const d = await how(pg), k = await card(pg);
        check(`Chrome on iPhone at ${size}px: its own HOW card (not "Open in Safari"): the same big line, the Share icon only, "at the top right"`, k.step === 'ios-install' && d.lead === LEAD && d.share && !d.dots && !d.stack && d.or === null
            && d.where === 'at the top right' && d.then === 'then tap Add to Home Screen' && d.lowest <= d.half && !k.googleOffered && k.fits && k.primary === null && !/Safari/.test(d.where), JSON.stringify([d.where, d.then]));
        check(`Chrome on iPhone at ${size}px: no arrow, nothing moving`, d.arrows === 0 && d.moving === 0 && d.old === 0);
        if (SHOTS && size === '390') await pg.screenshot({ path: path.join(SHOTS, '43_how_chrome.png') });
        await pg.click('.ob-lead');
        await pg.waitForTimeout(150);
        const hit = await how(pg);
        check(`Chrome on iPhone at ${size}px: a tap on the instruction pulses the icon and "at the top right", navigates nowhere`, hit.pulse.on && hit.pulse.whereColor === 'rgb(0, 255, 0)' && hit.arrows === 0 && (await card(pg)).step === 'ios-install');
        check(`Chrome on iPhone at ${size}px: no console errors`, errs.length === 0, errs.join(' | '));
        await c.close();
    }
    {   // reduced motion
        const { c, pg } = await newPage({ ...PHONE2X, userAgent: UA_IOS26, reducedMotion: 'reduce' });
        await pg.waitForSelector('#onboard:not([hidden])');
        const d = await how(pg);
        await pg.click('.ob-safari-dots');
        await pg.waitForTimeout(150);
        const hit = await how(pg);
        check('reduced motion: a tap turns the icons and "at the bottom of Safari" green with no movement', d.lead === LEAD && hit.pulse.on && hit.pulse.anim === 'none' && hit.pulse.color === 'rgb(0, 255, 0)'
            && hit.pulse.whereColor === 'rgb(0, 255, 0)' && hit.moving === 0 && (await card(pg)).step === 'ios-install', JSON.stringify(hit.pulse));
        await c.close();
    }
    for (const [size, dims] of SIZES) {   // WHY on Android: the button is Chrome's real install prompt
        const { c, pg, errs } = await newPage({ ...dims, userAgent: UA_ANDROID }, null, false, true);
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        await pg.waitForSelector('.ob-sample-row');
        await pg.waitForTimeout(1200);
        const k = await card(pg), w = await why(pg);
        check(`Android first visit at ${size}px: the same WHY screen (today's real board), button GET THE APP, fits`, k.step === 'why' && k.title === 'SKISTATUS' && w.real && w.names.length === 3 && k.primary === 'GET THE APP'
            && !k.primaryDisabled && k.exit === 'Just look at the board' && k.fits && k.arrow === null);
        if (SHOTS) await pg.screenshot({ path: path.join(SHOTS, `36_why_android_${size}.png`) });
        if (size === '390') {
            await pg.evaluate((o) => { const e = new Event('beforeinstallprompt', { cancelable: true }); e.prompt = () => { window.__prompted = (window.__prompted || 0) + 1; }; e.userChoice = Promise.resolve({ outcome: o }); window.dispatchEvent(e); }, 'accepted');
            await pg.click('#ob-primary');
            await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'android-open', null, { timeout: 5000 }).catch(() => {});
            check('Android WHY: the button fires Chrome\'s real install prompt; accepted -> "INSTALLED."', await pg.evaluate(() => window.__prompted) === 1 && (await card(pg)).step === 'android-open');
        } else {
            await pg.click('#ob-primary');
            check('Android WHY with no install prompt from Chrome yet: the button moves on to the install card', (await card(pg)).step === 'android-install' && (await card(pg)).saved.why === true);
        }
        check(`Android WHY at ${size}px: no console errors`, errs.filter((e) => !/Failed to load resource|apis\.google\.com/.test(e)).length === 0, errs.join(' | '));
        await c.close();
    }
    {   // WHY on desktop, and where it must NOT show
        const { c, pg } = await newPage({ viewport: { width: 1280, height: 800 } }, null, false);
        await pg.waitForSelector('#onboard:not([hidden])');
        let k = await card(pg);
        for (const [what, ua, label] of [['older Safari (iOS 17)', UA_IOS17, 'GET IT'], ['Chrome on iPhone', UA_CHROME_IOS, 'GET IT']]) {
            const v = await newPage({ ...PHONE2X, userAgent: ua }, null, false);
            await v.pg.waitForSelector('#onboard:not([hidden])');
            check(`WHY button on ${what}: "${label}", no tap count`, (await card(v.pg)).step === 'why' && (await card(v.pg)).primary === label && (await card(v.pg)).fits);
            await v.c.close();
        }
        check('desktop first visit: WHY screen with "Use it here anyway"', k.step === 'why' && k.primary === 'ADD TO HOME SCREEN' && k.exit === 'Use it here anyway' && k.fits);
        await pg.click('#ob-primary');
        check('desktop: the button leads to the QR card', (await card(pg)).step === 'desktop');
        await c.close();
        const a = await newPage({ ...PHONE2X, userAgent: UA_INSTAGRAM }, null, false);
        await a.pg.waitForSelector('#onboard:not([hidden])');
        check('in-app browser, nothing stored: straight to "Open this in Safari", no WHY', (await card(a.pg)).step === 'open-browser');
        await a.c.close();
        const b = await newPage({ ...PHONE2X, userAgent: UA_IOS26 }, viaDisplayMode, false);
        await b.pg.waitForSelector('#onboard:not([hidden])');
        check('installed app, nothing stored: no WHY or HOW cards, straight to sign-in', (await card(b.pg)).step === 'signin');
        await b.c.close();
    }

    // ---- 10b. iPhone, in-app browser -> "Open this in Safari"
    for (const [what, ua] of [['in-app browser (Instagram)', UA_INSTAGRAM]]) {
        const { c, pg, errs } = await newPage({ ...PHONE2X, userAgent: ua, permissions: ['clipboard-read', 'clipboard-write'] });
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        let k = await card(pg);
        check(`${what}: OPEN THIS IN SAFARI with a big Copy link button`, k.open && k.covers && k.step === 'open-browser' && k.title === 'OPEN THIS IN SAFARI' && k.primary === 'COPY LINK' && k.primaryHeight >= 60);
        check(`${what}: one-line how-to, "Already installed?" line, no sign-in`, /open Safari, paste it in the address bar/.test(k.note) && k.note.includes('Already installed?') && !k.googleOffered && k.exit === 'Just look at the board');
        await pg.click('#ob-primary');
        await pg.waitForFunction(() => document.getElementById('ob-primary').textContent === 'COPIED');
        const clip = await pg.evaluate(() => navigator.clipboard.readText());
        check(`${what}: link copied to the clipboard and the button shows COPIED`, clip === 'http://localhost:8000/' && await pg.$eval('#ob-primary', (b) => b.classList.contains('copied')), clip);
        check(`${what}: fits 390x844, tap targets >= 44px`, (await card(pg)).fits && (await obTargets(pg)).length === 0);
        if (ua === UA_INSTAGRAM) await shot(pg, '13_onboard_inapp.png');
        await pg.click('#ob-exit');
        await pg.click('#me-card');
        check(`${what}: SIGN IN TO POST reopens "Open this in Safari"`, (await card(pg)).step === 'open-browser' && !(await pg.$eval('#auth-modal', (m) => m.classList.contains('active'))));
        check(`${what}: no console errors`, errs.length === 0, errs.join(' | '));
        await c.close();
    }

    // ---- 10c. Android Chrome
    const fireInstallPrompt = (pg, outcome) => pg.evaluate((o) => {
        const e = new Event('beforeinstallprompt', { cancelable: true });
        e.prompt = () => { window.__prompted = (window.__prompted || 0) + 1; };
        e.userChoice = Promise.resolve({ outcome: o });
        window.dispatchEvent(e);
    }, outcome);
    {
        const { c, pg, errs } = await newPage({ ...PHONE2X, userAgent: UA_ANDROID });
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        let k = await card(pg);
        check('Android first visit: one INSTALL SKISTATUS card, no step counter; button waits for Chrome ("CHECKING...", disabled)', k.open && k.covers && k.step === 'android-install' && k.title === 'INSTALL SKISTATUS' && k.primary === 'CHECKING...' && k.primaryDisabled && !k.counter);
        check('Android: "Already installed?" line, no sign-in in the browser', k.note.includes('Already installed? Open SKISTATUS from your home screen.') && !k.googleOffered);
        await fireInstallPrompt(pg, 'accepted');
        k = await card(pg);
        check('beforeinstallprompt arrives: big INSTALL button enabled', k.primary === 'INSTALL' && !k.primaryDisabled && k.primaryHeight >= 60 && k.fits);
        await shot(pg, '12_onboard_android.png');
        await pg.click('#ob-primary');
        await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'android-open');
        k = await card(pg);
        check('INSTALL calls the browser prompt; once accepted the card says INSTALLED, open it from your home screen', await pg.evaluate(() => window.__prompted === 1)
            && k.title === 'INSTALLED.' && k.sub === 'Open SKISTATUS from your home screen.' && k.primary === null && k.saved.step === 1);
        await pg.reload();
        await pg.waitForSelector('#onboard:not([hidden])');
        check('Android resumable: comes back on the INSTALLED card', (await card(pg)).step === 'android-open');
        check('Android: no console errors', errs.length === 0, errs.join(' | '));
        await c.close();
    }
    {
        const { c, pg } = await newPage({ ...PHONE2X, userAgent: UA_ANDROID });
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.waitForFunction(() => document.getElementById('ob-primary').textContent === 'I DID IT', null, { timeout: 8000 });
        let k = await card(pg);
        check('Android, prompt never fires: after a few seconds, menu steps with drawn icons', k.step === 'android-install' && /MENU/.test(k.title)
            && await pg.$eval('#ob-visual', (v) => /Install app/.test(v.textContent) && /Add to Home screen/.test(v.textContent) && v.querySelectorAll('svg').length === 2) && k.arrow === 'ob-arrow top');
        check('Android fallback: gentle "may already be installed" hint above the steps', k.sub === 'Looks like it may already be installed. Open it from your home screen.'
            && await pg.evaluate(() => document.getElementById('ob-sub').getBoundingClientRect().bottom <= document.getElementById('ob-visual').getBoundingClientRect().top));
        check('Android fallback: fits 390x844, tap targets >= 44px', k.fits && (await obTargets(pg)).length === 0);
        await shot(pg, '12b_onboard_android_fallback.png');
        await fireInstallPrompt(pg, 'dismissed');
        check('a late prompt switches back to the INSTALL button', (await card(pg)).primary === 'INSTALL');
        await pg.click('#ob-primary');
        await pg.waitForFunction(() => document.getElementById('ob-primary').textContent === 'I DID IT');
        check('prompt declined: back to the menu steps, still on the install step', (await card(pg)).step === 'android-install');
        await pg.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
        k = await card(pg);
        check('appinstalled event moves on by itself (gated progress)', k.step === 'android-open' && k.title === 'INSTALLED.');
        await c.close();
    }

    // ---- 10d. Desktop: QR code, "Use it here anyway", sign-in allowed
    {
        const { c, pg, errs } = await newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        let k = await card(pg);
        check('desktop first visit: MADE FOR YOUR PHONE with a QR code', k.open && k.step === 'desktop' && k.title === 'MADE FOR YOUR PHONE' && k.primary === null && k.exit === 'Use it here anyway' && k.fits);
        const qr = await pg.evaluate(async () => {
            const img = document.querySelector('.ob-qr');
            await img.decode();
            if (!('BarcodeDetector' in window)) return 'no BarcodeDetector in this browser';
            const cv = document.createElement('canvas'); cv.width = cv.height = 660;
            cv.getContext('2d').drawImage(img, 0, 0, 660, 660);
            return (await new BarcodeDetector({ formats: ['qr_code'] }).detect(cv)).map((x) => x.rawValue).join();
        });
        check('the QR code decodes to the live site address', qr === 'https://y-datafinder.github.io/Ski-Status/', qr);
        await shot(pg, '14_onboard_desktop_qr.png');
        await pg.click('#ob-exit');
        await pg.waitForSelector('.column .user-card');
        await pg.click('#me-card');
        check('desktop: "Use it here anyway" closes it and sign-in is allowed here', !(await card(pg)).open && await pg.$eval('#auth-modal', (m) => m.classList.contains('active')) && await pg.isEnabled('#google-btn'));
        await pg.reload();
        await pg.waitForSelector('.column .user-card');
        check('desktop: remembered after "Use it here anyway"', !(await card(pg)).open);
        await pg.click('#how-install-btn');
        check('desktop: "How to install" reopens the QR card', (await card(pg)).step === 'desktop');
        check('desktop: no console errors', errs.length === 0, errs.join(' | '));
        await c.close();
    }

    // ---- 10e. Installed app (standalone): sign in -> name (pre-filled) -> board
    {
        // Detected through display-mode here, because with navigator.standalone the Firebase
        // SDK switches to its iOS home-screen sign-in path, which the auth emulator's
        // stand-in Google page cannot complete (see the next block).
        const { c, pg, errs } = await newPage({ ...PHONE2X, userAgent: UA_IPHONE }, viaDisplayMode);
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        let k = await card(pg);
        check('installed app picks up where the browser left off: "INSTALLED." "Now sign in.", no step counter', k.step === 'signin' && k.title === 'INSTALLED.' && k.sub === 'Now sign in.' && !k.counter && k.primary === 'CONTINUE WITH GOOGLE');
        check('installed app: no install steps, no "How to install" link, quiet exit only', !(await pg.isVisible('#how-install-btn')) && k.exit === 'Just look at the board' && !k.back && k.fits);
        await shot(pg, '20_app_signin.png');
        await googleSignIn(pg, '#ob-primary', null, 'Newbie von Test');
        await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'name');
        k = await card(pg);
        check('after Google sign-in: name card inside the flow (no separate sheet), no counter', k.title === 'YOUR BOARD NAME' && !k.counter && k.primary === 'CONTINUE'
            && !(await pg.$eval('#name-modal', (m) => m.classList.contains('active'))) && k.fits);
        check('pre-filled with the Google first name ("Newbie von Test" -> Newbie), no "taken" note', (await pg.inputValue('#ob-name-input')) === 'Newbie' && k.message === '', await pg.inputValue('#ob-name-input'));
        check('name input >= 16px text and >= 44px tall', await pg.$eval('#ob-name-input', (i) => parseFloat(getComputedStyle(i).fontSize) >= 16 && i.getBoundingClientRect().height >= 44));
        await shot(pg, '21_app_name_prefilled.png');
        await pg.fill('#ob-name-input', '...');
        await pg.click('#ob-primary');
        check('a bad name does not advance', (await card(pg)).step === 'name' && /letters, numbers/.test((await card(pg)).message));
        await pg.fill('#ob-name-input', 'alice');
        await pg.click('#ob-primary');
        await pg.waitForFunction(() => /taken/.test(document.getElementById('ob-message').textContent));
        check('a taken name does not advance', (await card(pg)).step === 'name');
        await pg.reload();
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'name');
        check('resumable in the app: reopening returns to the name card, still signed in, pre-filled again', (await pg.inputValue('#ob-name-input')) === 'Newbie');
        await pg.click('#ob-primary');                      // one tap to confirm the suggestion
        await pg.waitForSelector('#onboard', { state: 'hidden' });
        await pg.waitForSelector('#me-card .user-name');
        k = await card(pg);
        check('one tap confirms the name and lands on the board: no "first status" card, no "done" card', !k.open && k.saved.done === true && (await pg.textContent('#me-card .user-name')) === 'Newbie'
            && (await boardNames(pg)).includes('Marko') && await pg.$$eval('.modal', (m) => m.every((x) => !x.classList.contains('active'))));
        const landed = [];
        for (let t = 0; t < 2000; t += 60) { landed.push(await pg.$eval('#status-dot .status-indicator', (d) => d.className.replace('status-indicator ', ''))); await pg.waitForTimeout(60); }
        const landedSeq = landed.filter((v, n) => n === 0 || v !== landed[n - 1]).join();
        check('on the board: empty ring, TAP TO SET tiles, and the dot plays its green/yellow/red demo', /skiing,later,working,none$/.test(landedSeq)
            && await pg.$eval('#me-card .me-hint', (h) => h.getAttribute('aria-label') === 'TAP TO SET'), landedSeq);
        await pg.reload();
        await pg.waitForSelector('#me-card .user-name');
        check('finished flow is remembered: not shown again', !(await card(pg)).open);
        // already signed in with a name, no record of the flow (e.g. set up before it existed): straight to the board
        await pg.evaluate(() => localStorage.removeItem('skistatus.onboard'));
        let cardSeen = false;
        await pg.exposeFunction('__cardSeen', () => { cardSeen = true; });
        await pg.addInitScript(() => addEventListener('DOMContentLoaded', () => {
            const o = document.getElementById('onboard');       // absent in the sign-in helper frame
            if (o) new MutationObserver(() => { if (!o.hidden) window.__cardSeen(); }).observe(o, { attributes: true });
        }));
        await pg.reload();
        await pg.waitForSelector('#me-card .user-name');
        await pg.waitForTimeout(800);
        k = await card(pg);
        check('already signed in with a name: straight to the board, no cards at all (not even a flash)', !k.open && !cardSeen && k.saved.done === true);
        check('installed app flow: no console errors', errs.length === 0, errs.join(' | '));
        await c.close();
    }
    {
        // Google first name already on the board (Marko): pre-filled, flagged as taken, left for the person to edit
        const { c, pg } = await newPage({ ...PHONE2X, userAgent: UA_ANDROID }, viaDisplayMode);
        await pg.waitForSelector('#onboard:not([hidden])');
        await googleSignIn(pg, '#ob-primary', null, "Marko O'Neil");
        await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'name');
        let k = await card(pg);
        check('first name already taken: field pre-filled with it, "taken" note shown, still editable', (await pg.inputValue('#ob-name-input')) === 'Marko' && /taken/.test(k.message)
            && await pg.isEditable('#ob-name-input') && k.fits, k.message);
        await pg.click('#ob-primary');
        await pg.waitForTimeout(600);
        check('confirming the taken name does not get past the card', (await card(pg)).step === 'name' && (await card(pg)).open);
        await pg.fill('#ob-name-input', 'Marko O');
        await pg.click('#ob-primary');
        await pg.waitForSelector('#onboard', { state: 'hidden' });
        check('an edited, free name goes straight to the board', (await pg.textContent('#me-card .user-name')) === 'Marko O');
        await c.close();
    }
    {
        // iPhone home-screen app as Safari reports it. Sign-in itself cannot be finished here
        // (emulator limitation), so this only checks the hand-off card and that the tap
        // opens Google's window.
        const { c, pg } = await newPage({ ...PHONE2X, userAgent: UA_IPHONE }, viaNavigatorStandalone);
        await pg.waitForSelector('#onboard:not([hidden])');
        const k = await card(pg);
        check('iPhone home-screen app (navigator.standalone): "INSTALLED." "Now sign in."', k.step === 'signin' && k.title === 'INSTALLED.' && k.sub === 'Now sign in.');
        const [opened] = await Promise.all([c.waitForEvent('page', { timeout: 10000 }).catch(() => null), pg.click('#ob-primary')]);
        check('iPhone home-screen app: CONTINUE WITH GOOGLE opens the sign-in window', !!opened && /auth\/handler/.test(opened.url()), opened && opened.url());
        await c.close();
    }
    {
        const { c, pg } = await newPage({ ...PHONE2X, userAgent: UA_ANDROID }, viaDisplayMode);
        await pg.waitForSelector('#onboard:not([hidden])');
        let k = await card(pg);
        check('installed on Android (display-mode: standalone): "INSTALLED." "Now sign in.", no counter', k.step === 'signin' && k.title === 'INSTALLED.' && !k.counter);
        await pg.click('#ob-exit');
        await pg.click('#me-card');
        check('in the installed app, after "Just look at the board", SIGN IN TO POST opens the normal sign-in sheet', await pg.$eval('#auth-modal', (m) => m.classList.contains('active')) && !(await card(pg)).open);
        await c.close();
    }

    let appSource2;
    // =====================================================================
    // 11. Seamless use: name asked once, instant cached open, offline, silent updates
    // =====================================================================
    {
        // Same Google account on a second device: the name is already known, never asked again.
        const c = await rawContext(PHONE);      // no local SDK copy: the offline launch below must get the SDK from the service worker
        await skipIntro(c);
        const pg = await c.newPage();
        const errs = [];
        watchConsole(pg, errs);
        let nameSheetSeen = false;
        await pg.exposeFunction('__nameSheet', () => { nameSheetSeen = true; });
        await pg.addInitScript(() => addEventListener('DOMContentLoaded', () => {
            const m = document.getElementById('name-modal');    // absent in the sign-in helper frame
            if (m) new MutationObserver(() => { if (m.classList.contains('active')) window.__nameSheet(); }).observe(m, { attributes: true });
        }));
        await pg.goto(APP);
        await pg.waitForSelector('#me-card');
        await pg.click('#me-card');
        await googleSignIn(pg, '#google-btn', bennyEmail);
        await pg.waitForSelector('#me-card .user-name');
        await pg.waitForTimeout(800);
        check('second device, same account: name already there, the name sheet never appears', (await pg.textContent('#me-card .user-name')) === 'Benny' && !nameSheetSeen);
        await dotTo(pg, 'skiing');
        await pg.waitForTimeout(1600);

        // Instant open: the last-seen board is kept on the device
        const kept = await pg.evaluate(() => JSON.parse(localStorage.getItem('skistatus.board')));
        check('last-seen board kept in localStorage: today only (no Ghost from yesterday)', kept.date === today && Object.values(kept.statuses).every((r) => r.date === today)
            && Object.values(kept.statuses).some((r) => r.name === 'Marko') && !Object.values(kept.statuses).some((r) => r.name === 'Ghost'), JSON.stringify(Object.keys(kept.statuses)));
        const before = await boardNames(pg);
        // Database unreachable from now on (requests and websockets to the emulator's database are cut)
        await c.route(/127\.0\.0\.1:9000/, (r) => r.abort());
        await c.routeWebSocket(/127\.0\.0\.1:9000/, (ws) => ws.close());
        await pg.reload();
        await pg.waitForSelector('#me-card');
        await pg.waitForTimeout(1500);
        const painted = { names: await boardNames(pg), msg: await pg.$eval('#board-message', (m) => (m.hidden ? '' : m.textContent)), me: await pg.textContent('#me-card') };
        check('database unreachable: board is painted from the kept copy, never "Loading..." or blank', JSON.stringify(painted.names) === JSON.stringify(before) && painted.msg === '' && before.length >= 4, JSON.stringify(painted));
        check('database unreachable: still signed in, own row and its dot shown, no sign-in prompt', /^Benny/.test(painted.me) && await pg.isVisible('#status-dot')
            && await pg.$eval('#me-card .status-indicator', (d) => d.classList.contains('skiing')) && await pg.$$eval('.modal', (m) => m.every((x) => !x.classList.contains('active'))));
        await pg.click('#status-dot');
        check('a tap while the database is unreachable shows on the row straight away', await pg.$eval('#me-card .status-indicator', (d) => d.classList.contains('later')));
        // a kept copy from an earlier day is never shown
        await pg.evaluate((y) => {
            const k = JSON.parse(localStorage.getItem('skistatus.board'));
            k.date = y; for (const r of Object.values(k.statuses)) r.date = y;
            localStorage.setItem('skistatus.board', JSON.stringify(k));
        }, yesterday);
        await pg.reload();
        await pg.waitForSelector('#me-card');
        await pg.waitForTimeout(800);
        check('kept copy from a past Jackson date: none of its rows are shown', (await boardNames(pg)).length === 0 && (await pg.textContent('#board-message')) === 'Loading...'
            && await pg.$eval('#me-card .me-hint', (h) => h.getAttribute('aria-label') === 'TAP TO SET' && h.getClientRects().length > 0));
        await c.unrouteAll({ behavior: 'ignoreErrors' });
        await pg.reload();
        await pg.waitForSelector('.column .user-card');

        // Fully offline launch: shell and Firebase SDK come from the service worker
        await pg.evaluate(() => navigator.serviceWorker.ready);
        await pg.reload();
        await pg.waitForSelector('.column .user-card');
        check('page is controlled by the service worker', await pg.evaluate(() => !!navigator.serviceWorker.controller));
        // The rows can now come from the early public read, before the live board has answered;
        // only the live board is kept on the device. Wait for today's copy to be kept.
        await pg.waitForFunction((d) => { try { return JSON.parse(localStorage.getItem('skistatus.board')).date === d; } catch (e) { return false; } }, today, { timeout: 8000 }).catch(() => {});
        await c.setOffline(true);
        await pg.reload().catch(() => {});
        const offlineOk = await pg.waitForSelector('.column .user-card', { timeout: 8000 }).then(() => true, () => false);
        check('no connection at all: the app still opens with the board and own row (shell + SDK from the service worker)', offlineOk
            && (await boardNames(pg)).includes('Marko') && /^Benny/.test(await pg.textContent('#me-card').catch(() => '')),
            `${offlineOk} | ${(await boardNames(pg)).join()} | ${await pg.textContent('#me-card').catch(() => '')} | ${await pg.evaluate(() => JSON.stringify([document.body.innerText.slice(0, 300), Object.keys(localStorage), document.body.className, location.href])).catch((e) => e.message)}`);
        if (offlineOk) {
            const t0 = Date.now();
            await dotTo(pg, 'later').catch(() => {});
            const changed = await pg.waitForSelector('#me-card .status-indicator.later', { timeout: 5000 }).then(() => true, () => false);
            check('offline one-tap: row changes (within a second)', changed && Date.now() - t0 < 1000, `${Date.now() - t0}ms`);
            check('offline: no sign-in prompt, no reload prompt', await pg.$$eval('.modal', (m) => m.every((x) => !x.classList.contains('active'))) && !/reload|sign in/i.test(await pg.innerText('body')), (await pg.innerText('body')).slice(0, 200));
            await c.setOffline(false);
            const bUid = await dbGet('names/benny');
            let synced = null;
            for (let i = 0; i < 60 && !(synced && synced.status === 'later'); i++) { await pg.waitForTimeout(500); synced = await dbGet(`statuses/${bUid}`); }
            check('back online: the offline tap reaches the database by itself', synced && synced.status === 'later', JSON.stringify(synced));
        }
        await c.setOffline(false);

        // Silent update: a new service worker waits while the page is in use, takes over when hidden, never reloads.
        // A second copy of the site is served here on its own port so that its sw.js can "change" like a new deploy.
        const root = path.join(__dirname, '..');
        const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
        let build = '';
        const server = http.createServer((req, res) => {
            const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
            const file = path.join(root, rel);
            if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
            res.end(rel === 'sw.js' ? fs.readFileSync(file, 'utf8') + build : fs.readFileSync(file));
        });
        await new Promise((r) => server.listen(8011, '127.0.0.1', r));
        const up = await c.newPage();
        await up.goto('http://localhost:8011/?emulator=1');
        await up.waitForSelector('.column .user-card');
        await up.evaluate(() => navigator.serviceWorker.ready);
        await up.reload();
        await up.waitForSelector('.column .user-card');
        await up.evaluate(() => { window.__marker = 'same page'; window.__controllerChanges = 0; navigator.serviceWorker.addEventListener('controllerchange', () => { window.__controllerChanges++; }); });
        build = '\n// new build';
        const waiting = await up.evaluate(async () => {
            const reg = await navigator.serviceWorker.getRegistration();
            await reg.update();
            for (let i = 0; i < 80 && !reg.waiting; i++) await new Promise((r) => setTimeout(r, 100));
            return { waiting: !!reg.waiting, active: reg.active && reg.active.state };
        }).catch((e) => ({ error: String(e) }));
        await up.waitForTimeout(500);
        check('new service worker downloads and WAITS while the page is open (does not take over mid-use)', waiting.waiting === true
            && await up.evaluate(async () => window.__controllerChanges === 0 && !!(await navigator.serviceWorker.getRegistration()).waiting), JSON.stringify(waiting));
        if (waiting.waiting) {
            await up.evaluate(() => {
                Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
                document.dispatchEvent(new Event('visibilitychange'));
            });
            const took = await up.evaluate(async () => {
                const reg = await navigator.serviceWorker.getRegistration();
                for (let i = 0; i < 50 && reg.waiting; i++) await new Promise((r) => setTimeout(r, 100));
                return { waiting: !!reg.waiting, marker: window.__marker };
            });
            check('once the app is in the background the new version takes over; the page was not reloaded', took.waiting === false && took.marker === 'same page', JSON.stringify(took));
            await up.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
            check('board still there afterwards, nobody asked to reload', (await boardNames(up)).includes('Marko') && !/reload|update available/i.test(await up.innerText('body')));
        }
        server.close();
        check('app code never reloads the page or prompts for an update', !/location\.reload|controllerchange|confirm\(/.test(appSource2 = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8')));
        await c.close();
    }

    // =====================================================================
    // 12. Real touch events on an Android phone profile (Pixel 7): the faded suggestion can be dragged
    // =====================================================================
    {
        const c = await browser.newContext({ ...devices['Pixel 7'] });
        await skipIntro(c);
        await c.addInitScript(() => {       // as the installed app, so sign-in is offered
            const real = window.matchMedia.bind(window);
            window.matchMedia = (q) => (/display-mode:\s*standalone/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : real(q));
        });
        const pg = await c.newPage();
        const errs = [];
        watchConsole(pg, errs);
        await pg.goto(APP);
        await pg.waitForSelector('#me-card');
        check('Pixel profile: Android Chrome UA, touch, mobile', await pg.evaluate(() => /Android/.test(navigator.userAgent) && navigator.maxTouchPoints > 0 && matchMedia('(pointer: coarse)').matches));
        await pg.tap('#me-card');
        await googleSignIn(pg);
        await pg.waitForSelector('#name-modal.active');
        await pg.fill('#name-input', 'Pixel');
        await pg.click('#name-save-btn');
        await pg.waitForSelector('#status-dot');
        await pg.waitForSelector('#me-card:not(.demo)');
        await setClock(pg, NOON07);        // suggestion 12:15: room to drag both ways inside 09:00-16:45, whenever the suite runs
        await pg.tap('#me-card .user-name');            // skiing
        await tapRow(pg, true);            // later (the dot: with a status set, the name area opens the note field)
        await pg.waitForFunction(() => document.getElementById('time-inline').getClientRects().length > 0, null, { timeout: 4000 });
        const tcdp = await c.newCDPSession(pg);
        const state = () => pg.$eval('#time-inline', (t) => ({ v: t.dataset.value, ghost: t.classList.contains('ghost'), roll: !!t.querySelector('.roll') }));
        const pixUid = await dbGet('names/pixel');
        // finger drag: touchstart, a run of touchmoves, touchend
        const fingerDrag = async (sel, dy, steps = 12) => {
            const b = await pg.locator(sel).boundingBox();
            const x = b.x + b.width / 2, y = b.y + b.height / 2;
            await tcdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            for (let k = 1; k <= steps; k++) { await tcdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + dy * k / steps }] }); await pg.waitForTimeout(16); }
            const mid = await state();
            await tcdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            return mid;
        };
        const s0 = await state();
        check('Pixel: suggestion showing, faded and rolling in, straight after choosing Later', s0.ghost && s0.roll, JSON.stringify(s0));
        // touch DURING the roll: the roll stops and the drag takes over
        const mid = await fingerDrag('#wheel-hour', -60);
        await pg.waitForTimeout(1200);
        const s1 = await state();
        const hourMoved = Number(s1.v.slice(0, 2)) - Number(s0.v.slice(0, 2));
        check('Pixel: a finger drag on the faded HOUR digits (started mid-roll) stops the roll and moves the value', !mid.roll && hourMoved >= 1 && s1.v.slice(3) === s0.v.slice(3), `${s0.v} -> ${s1.v}`);
        check('Pixel: that drag accepted the suggestion (solid) and the look did not change under the finger', !s1.ghost && mid.ghost === true, JSON.stringify([mid, s1]));
        let saved = null;
        for (let k = 0; k < 40 && !(saved && saved.laterTime === s1.v); k++) { await pg.waitForTimeout(100); saved = await dbGet(`statuses/${pixUid}`); }
        check('Pixel: the dragged time saved itself', saved && saved.status === 'later' && saved.laterTime === s1.v, JSON.stringify(saved));
        // remove it, then drag the faded MINUTE digits (after the roll has finished)
        await pg.tap('#time-clear');
        await pg.waitForTimeout(1400);
        const s2 = await state();
        await fingerDrag('#wheel-minute', -40);
        await pg.waitForTimeout(1200);
        const s3 = await state();
        check('Pixel: a finger drag on the faded MINUTE digits moves and accepts it too', s2.ghost && !s3.ghost && Number(s3.v.slice(3)) > Number(s2.v.slice(3)), `${s2.v} -> ${s3.v}`);
        // a small, slow drag (less than half a row) snaps back but still accepts: the digits were touched
        await pg.tap('#time-clear');
        await pg.waitForTimeout(1400);
        const s4 = await state();
        await fingerDrag('#wheel-hour', -8, 6);
        await pg.waitForTimeout(1200);
        const s5 = await state();
        check('Pixel: a tiny drag snaps back to the same value (and counts as accepting it)', s5.v === s4.v && !s5.ghost, `${s4.v} -> ${s5.v}`);
        // dragging downwards goes to earlier values
        await fingerDrag('#wheel-hour', 60);
        await pg.waitForTimeout(1200);
        check('Pixel: dragging the other way goes to earlier hours', Number((await state()).v.slice(0, 2)) < Number(s5.v.slice(0, 2)), (await state()).v);
        check('Pixel: the status was not cycled by any of the drags', await pg.$eval('#status-dot .status-indicator', (d) => d.classList.contains('later')));
        check('Pixel: no console errors', errs.length === 0, errs.join(' | '));
        await c.close();
    }

    // =====================================================================
    // 13. Invite control in the bottom-left corner (share sheet, or copy the link)
    // =====================================================================
    {
        const LIVE = 'https://y-datafinder.github.io/Ski-Status/';
        const c = await browser.newContext({ ...PHONE, deviceScaleFactor: 2 });
        await skipIntro(c);
        const pg = await c.newPage();
        const errs = [];
        watchConsole(pg, errs);
        await pg.goto(APP);
        await pg.waitForSelector('#me-card');
        await pg.waitForSelector('.column .user-card');
        // stand-ins for the share sheet and the clipboard, so both paths can be seen
        const stub = (share) => pg.evaluate((kind) => {
            window.__shared = []; window.__copied = [];
            const fn = { ok: (d) => { window.__shared.push(d); return Promise.resolve(); },
                cancel: (d) => { window.__shared.push(d); return Promise.reject(new DOMException('cancelled', 'AbortError')); },
                broken: (d) => { window.__shared.push(d); return Promise.reject(new DOMException('nope', 'NotAllowedError')); }, none: undefined }[kind];
            Object.defineProperty(navigator, 'share', { value: fn, configurable: true });
            Object.defineProperty(navigator, 'clipboard', { value: { writeText: (t) => { window.__copied.push(t); return Promise.resolve(); } }, configurable: true });
        }, share);
        const seen = () => pg.evaluate(() => ({ shared: window.__shared, copied: window.__copied, text: document.getElementById('invite-btn').textContent }));
        const geo = () => pg.evaluate(() => { const b = document.getElementById('invite-btn'), r = b.getBoundingClientRect(), cs = getComputedStyle(b);
            const hits = [...document.querySelectorAll('#account-bar > *')].filter((e) => e.getClientRects().length > 0).map((e) => e.getBoundingClientRect())
                .filter((f) => f.left < r.right && f.right > r.left && f.top < r.bottom && f.bottom > r.top).length;
            return { left: r.left, gapBelow: innerHeight - r.bottom, w: r.width, h: r.height, fixed: cs.position, font: parseFloat(cs.fontSize), color: cs.color, hits,
                footerShown: [...document.querySelectorAll('#account-bar > *')].filter((e) => e.getClientRects().length > 0).length, sideways: document.documentElement.scrollWidth > innerWidth }; });
        let g = await geo();
        check('INVITE sits fixed in the bottom-left corner: small grey text, hit area >= 44px', (await seen()).text === 'INVITE' && g.fixed === 'fixed' && g.left < 12 && g.gapBelow < 12 && g.gapBelow >= 0
            && g.w >= 44 && g.h >= 44 && g.font <= 14 && g.color === 'rgb(102, 102, 102)', JSON.stringify(g));
        check('INVITE honours the phone safe-area insets', /left:\s*calc\(6px \+ env\(safe-area-inset-left/.test(fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8'))
            && /bottom:\s*calc\(4px \+ env\(safe-area-inset-bottom/.test(fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8')));
        await pg.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        g = await geo();
        check('390px: INVITE does not overlap the footer links, no sideways scroll', g.hits === 0 && g.footerShown >= 1 && !g.sideways, JSON.stringify(g));
        if (SHOTS) { await pg.waitForTimeout(1200); await pg.screenshot({ path: path.join(SHOTS, '26_invite.png') }); }
        await pg.setViewportSize({ width: 375, height: 667 });
        await pg.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        g = await geo();
        check('375px: INVITE does not overlap the footer links, no sideways scroll', g.hits === 0 && g.footerShown >= 1 && !g.sideways, JSON.stringify(g));
        await pg.setViewportSize({ width: 390, height: 844 });

        await stub('ok');
        await pg.click('#invite-btn');
        await pg.waitForTimeout(150);
        let v = await seen();
        check('share sheet available: tap opens it with the title, text and live link; nothing copied', v.shared.length === 1 && v.shared[0].title === 'SKISTATUS' && v.shared[0].text === "See who's on the hill, and when."
            && v.shared[0].url === LIVE && v.copied.length === 0 && v.text === 'INVITE', JSON.stringify(v));
        await stub('cancel');
        await pg.click('#invite-btn');
        await pg.waitForTimeout(150);
        v = await seen();
        check('share sheet closed by the person: nothing copied, no message', v.shared.length === 1 && v.copied.length === 0 && v.text === 'INVITE', JSON.stringify(v));
        await stub('broken');
        await pg.click('#invite-btn');
        await pg.waitForTimeout(150);
        v = await seen();
        check('share fails (not a cancel): the link is copied and "LINK COPIED" shows', v.copied.join() === LIVE && v.text === 'LINK COPIED', JSON.stringify(v));
        await pg.waitForTimeout(2200);
        check('the confirmation is brief: back to INVITE after 2s', (await seen()).text === 'INVITE');
        await stub('none');
        await pg.click('#invite-btn');
        await pg.waitForTimeout(150);
        v = await seen();
        check('no share sheet on this browser: the link is copied and "LINK COPIED" shows', v.copied.join() === LIVE && v.text === 'LINK COPIED', JSON.stringify(v));
        check('"LINK COPIED" still fits the corner without touching the footer links', (await geo()).hits === 0);
        await pg.click('#how-install-btn');
        await pg.waitForSelector('#onboard:not([hidden])');
        check('INVITE is not shown over the setup cards', !(await pg.$eval('#invite-btn', (b) => b.getClientRects().length > 0)));
        check('invite: no console errors', errs.length === 0, errs.join(' | '));
        await c.close();
    }

    // =====================================================================
    // 14. One-line note under a name
    // =====================================================================
    {
        const appSrc = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
        const NOTE_MAX = Number(appSrc.match(/const NOTE_MAX = (\d+);/)[1]);
        check('the note limit in the app matches the database rule', RULES.includes(`newData.val().length <= ${NOTE_MAX}"`) && NOTE_MAX >= 20 && NOTE_MAX <= 40, String(NOTE_MAX));
        const FULL = 'tram laps then thunder till two!'.padEnd(NOTE_MAX, '!').slice(0, NOTE_MAX);     // exactly the limit
        // other people's notes come from the database
        await ownerPut('statuses/seed1/note', 'tram laps');
        await ownerPut('statuses/seed2/note', FULL);
        await ownerPut('statuses/seed3/note', '<b>desk</b> till 3');
        const c = await browser.newContext({ ...PHONE, deviceScaleFactor: 2 });
        await skipIntro(c);
        await c.addInitScript(() => {       // as the installed app, so sign-in is offered
            const real = window.matchMedia.bind(window);
            window.matchMedia = (q) => (/display-mode:\s*standalone/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : real(q));
        });
        const pg = await c.newPage();
        const errs = [];
        watchConsole(pg, errs);
        await pg.goto(APP);
        await pg.waitForSelector('.column .user-note');
        await pg.evaluate(() => document.fonts.ready);
        // one row of the board, measured
        const rows = () => pg.$$eval('.column .user-card', (cards) => cards.map((card) => {
            const n = card.querySelector('.user-note'), name = card.querySelector('.user-name'), cs = n && getComputedStyle(n);
            return { name: name.textContent, note: n ? n.textContent : null, h: Math.round(card.getBoundingClientRect().height), html: card.querySelectorAll('b, i, script, img').length,
                under: n ? n.getBoundingClientRect().top >= name.getBoundingClientRect().bottom - 2 : null,
                alignedWithName: n ? Math.abs((n.getBoundingClientRect().left + parseFloat(cs.paddingLeft)) - name.getBoundingClientRect().left) <= 1 : null,
                spans: n ? Math.round(n.getBoundingClientRect().right) >= Math.round(card.getBoundingClientRect().right - parseFloat(getComputedStyle(card).paddingRight) - 2) : null,
                oneLine: n ? n.getBoundingClientRect().height <= 22 : null, fits: n ? n.scrollWidth <= n.clientWidth : null,
                ellipsis: cs ? cs.textOverflow : null, size: cs ? parseFloat(cs.fontSize) : null, nameSize: parseFloat(getComputedStyle(name).fontSize), color: cs ? cs.color : null };
        }));
        let r = await rows();
        const by = (list, name) => list.find((x) => x.name === name);
        check('notes show as a second line under the name: Marko "tram laps", Alice, Wolfgang; Zoe has none', by(r, 'Marko').note === 'tram laps' && by(r, 'Marko').under && by(r, 'Wolfgang von Trapp-X').note === FULL && by(r, 'Zoe').note === null, JSON.stringify(r.map((x) => [x.name, x.note])));
        check('the note is smaller and dimmer than the name, left-aligned with the name (not the dot), and runs the full row width', r.filter((x) => x.note).every((x) => x.size < x.nameSize && x.color === 'rgb(154, 154, 154)' && x.alignedWithName && x.spans), JSON.stringify(by(r, 'Marko')));
        check('a row with no note keeps its usual height (no empty gap); a row with a note is one line taller', by(r, 'Zoe').h === 54 && by(r, 'Marko').h > by(r, 'Zoe').h && by(r, 'Marko').h - by(r, 'Zoe').h <= 22, `${by(r, 'Zoe').h} vs ${by(r, 'Marko').h}`);
        check(`a note of exactly ${NOTE_MAX} characters fits on one line at 390px: no wrap, no ellipsis, nothing cut`, by(r, 'Wolfgang von Trapp-X').oneLine && by(r, 'Wolfgang von Trapp-X').fits && by(r, 'Wolfgang von Trapp-X').ellipsis === 'clip', JSON.stringify(by(r, 'Wolfgang von Trapp-X')));
        check('a note containing <b> shows as plain text (no HTML made from it)', by(r, 'Alice').note === '<b>desk</b> till 3' && by(r, 'Alice').html === 0);
        check('notes show under any status: skiing (Marko), @time (Wolfgang), working (Alice)', await pg.$$eval('.column .user-card.has-note .status-indicator', (d) => d.map((x) => x.className.replace('status-indicator ', '').split(' ')[0]).sort().join()) === 'later,skiing,working');
        check('no sideways scroll with notes on the board', await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

        // sign in as a new person
        await pg.click('#me-card');
        await googleSignIn(pg);
        await pg.waitForSelector('#name-modal.active');
        await pg.fill('#name-input', 'Noter');
        await pg.click('#name-save-btn');
        await pg.waitForSelector('#status-dot');
        await pg.waitForSelector('#me-card:not(.demo)');
        const uid = await dbGet('names/noter');
        const me = () => pg.evaluate(() => { const n = document.getElementById('me-note'), i = document.getElementById('note-input'), t = n.querySelector('.user-note'), k = document.getElementById('note-count');
            const vis = (e) => !e.hidden && e.getClientRects().length > 0;
            const hintEl = n.querySelector('.note-hint');
            return { line: vis(n), hint: vis(hintEl) ? hintEl.textContent : null, text: vis(t) ? t.textContent : null, editing: vis(i), focused: document.activeElement === i, value: i.value, placeholder: i.placeholder, max: i.maxLength,
                count: vis(k) ? k.textContent : null, h: Math.round(document.getElementById('me-card').getBoundingClientRect().height),
                dot: document.querySelector('#status-dot .status-indicator').className.replace('status-indicator ', ''), fontSize: parseFloat(getComputedStyle(i).fontSize) }; });
        const nameText = '#me-card .me-name-text';
        let m = await me();
        const bareHeight = m.h;
        check('own row with no status and no note: no note line, no "+ note" hint, usual height', !m.line && m.hint === null && !m.editing && m.dot === 'none');
        // decision: a note hangs on today's status, so before a status the name acts like the rest of the row
        await pg.click(nameText);
        await pg.waitForTimeout(200);
        m = await me();
        check('no status yet today: tapping your name sets Skiing like the rest of the row (a note needs a status); no field opens', m.dot === 'skiing' && !m.editing);
        await pg.waitForTimeout(1500);        // the status word goes, the save lands
        check('...and nothing is saved as a note', (await dbGet(`statuses/${uid}/note`)) === null);

        // ---- build 2026-12-11b: the "+ note" hint, and the whole name area as the target
        m = await me();
        const hintHeight = m.h;
        const hint = await pg.evaluate(() => { const h = document.querySelector('#me-note .note-hint'), cs = getComputedStyle(h), name = document.querySelector('#me-card .me-name-text').getBoundingClientRect();
            const probe = document.createElement('span'); probe.className = 'user-note'; document.body.append(probe); const real = getComputedStyle(probe);
            const lum = (c) => c.match(/\d+/g).slice(0, 3).reduce((a, b) => a + Number(b), 0);
            const out = { font: cs.fontFamily === real.fontFamily && cs.fontSize === real.fontSize && cs.letterSpacing === real.letterSpacing, dimmer: lum(cs.color) < lum(real.color), color: cs.color,
                underName: Math.abs(h.getBoundingClientRect().left - name.left) <= 1 && h.getBoundingClientRect().top >= name.bottom - 6, elsewhere: document.querySelectorAll('.column .note-hint').length };
            probe.remove(); return out; });
        check('own row with a status and no note: a faint "+ note" on the note line, under your name', m.hint === '+ note' && m.line && m.text === null && !m.editing && hint.underName, JSON.stringify([m, hint]));
        check('"+ note" is in the notes\' font and size, and dimmer than a real note', hint.font && hint.dimmer, JSON.stringify(hint));
        r = await rows();
        check('only your own row gets the hint: other people\'s rows have none, and a row with no note is still its usual height', hint.elsewhere === 0 && by(r, 'Zoe').note === null && by(r, 'Zoe').h === 54, JSON.stringify(by(r, 'Zoe')));
        check('your row is one line taller for the hint, and stays inside the screen', hintHeight > bareHeight && hintHeight - bareHeight <= 30 && await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${bareHeight} -> ${hintHeight}`);
        if (SHOTS) { await pg.waitForTimeout(300); await pg.screenshot({ path: path.join(SHOTS, '45_board_own_no_note.png') }); }
        await pg.click('#me-note .note-hint');
        await pg.waitForTimeout(150);
        m = await me();
        check('tapping "+ note" opens the field (focused, empty); the hint gives way to it and the row does not change height', m.editing && m.focused && m.value === '' && m.hint === null && m.h === hintHeight && m.dot === 'skiing', JSON.stringify(m));
        await pg.keyboard.press('Escape');
        await pg.waitForTimeout(150);
        check('Escape with nothing typed: the hint is back, nothing saved', (await me()).hint === '+ note' && !(await me()).editing && (await dbGet(`statuses/${uid}/note`)) === null);
        // the blank stretch after a short name
        let blank = await blankNameSpot(pg);
        await pg.mouse.click(blank.x, blank.y);
        await pg.waitForTimeout(150);
        m = await me();
        check('tapping the BLANK part of your name cell (after a short name) opens the note field; the status does not change', m.editing && m.focused && m.dot === 'skiing' && blank.room > 40, JSON.stringify([m, blank]));
        if (SHOTS) await pg.screenshot({ path: path.join(SHOTS, '45_editing_from_blank_area.png') });
        await pg.keyboard.press('Escape');
        await pg.waitForTimeout(150);
        // the blank right-hand end of the note line
        const lineEnd = await pg.$eval('#me-note', (n) => { const b = n.getBoundingClientRect(); return { x: b.right - 6, y: b.top + b.height / 2 - 1 }; });
        await pg.mouse.click(lineEnd.x, lineEnd.y);
        await pg.waitForTimeout(150);
        check('tapping the blank end of the note line opens the field too', (await me()).editing && (await me()).focused);
        await pg.keyboard.press('Escape');
        await pg.waitForTimeout(900);
        check('none of those taps changed the status', (await dbGet(`statuses/${uid}/status`)) === 'skiing' && (await me()).dot === 'skiing');
        // the dot keeps its own 44px, right down to its bottom edge and the strip of the note line under it
        const dotBox = await pg.locator('#status-dot').boundingBox();
        check('the dot is still a 44px target', dotBox.width >= 44 && dotBox.height >= 44, JSON.stringify(dotBox));
        await pg.mouse.click(dotBox.x + dotBox.width / 2, dotBox.y + dotBox.height - 1);
        await pg.waitForTimeout(150);
        check('a tap on the very bottom edge of the dot changes the status and does not open the field', (await me()).dot === 'later' && !(await me()).editing);
        await pg.mouse.click(dotBox.x + dotBox.width / 2, dotBox.y + dotBox.height + 6);
        await pg.waitForTimeout(150);
        check('...and so does a tap just under the dot (the strip of the note line under the dot belongs to the dot)', (await me()).dot === 'working' && !(await me()).editing);
        await pg.click('#status-dot');
        await pg.waitForTimeout(1500);
        check('back on Skiing, saved once the taps stop', (await dbGet(`statuses/${uid}/status`)) === 'skiing' && (await me()).hint === '+ note');
        // the right-hand text is not part of the name area
        const agoBox = await pg.locator('#me-card .last-updated').boundingBox();
        await pg.mouse.click(agoBox.x + agoBox.width / 2, agoBox.y + agoBox.height / 2);
        await pg.waitForTimeout(150);
        check('the right-hand side of the row ("Just now") is not the name area: it does not open the field (it still steps the status, as before)', !(await me()).editing && (await me()).dot === 'later');
        await dotTo(pg, 'skiing');
        await pg.waitForTimeout(1500);

        // tapping other people's names does nothing new
        await pg.click('.column .user-card .user-name');
        await pg.waitForTimeout(200);
        check('tapping someone else\'s name does nothing', !(await me()).editing && (await pg.$$('.column input')).length === 0 && (await me()).dot === 'skiing');

        // open the field
        await pg.click(nameText);
        await pg.waitForTimeout(150);
        m = await me();
        check('tap your OWN name (status set): an inline one-line field opens in place of the note line, focused, no sheet or popup', m.editing && m.focused && m.line && m.text === null && m.hint === null
            && (await pg.$$('.modal.active')).length === 0 && m.dot === 'skiing', JSON.stringify(m));
        check(`the field: maxlength ${NOTE_MAX}, 16px or bigger (no iPhone zoom), empty, with a faded example as placeholder`, m.max === NOTE_MAX && m.fontSize >= 16 && m.value === '' && m.placeholder === 'tram laps…'
            && await pg.$eval('#note-input', (i) => getComputedStyle(i, '::placeholder').color === 'rgb(92, 92, 92)'), JSON.stringify(m));
        check('no counter while far from the limit', m.count === null);
        if (SHOTS) await pg.screenshot({ path: path.join(SHOTS, '44_editing_note.png') });
        const seenIdeas = new Set([m.placeholder]);
        for (let k = 0; k < 4; k++) { await pg.waitForTimeout(2250); seenIdeas.add((await me()).placeholder); }
        check('the placeholder cycles through examples (tram laps, thunder laps, sublette, apres at the deck)', seenIdeas.size === 4 && [...seenIdeas].some((x) => /thunder laps/.test(x)) && [...seenIdeas].some((x) => /sublette/.test(x))
            && [...seenIdeas].some((x) => /après at the deck/.test(x)), [...seenIdeas].join(' | '));

        // type and save with Enter
        await pg.keyboard.type('  tram   laps  ');
        check('typing does not change the status', (await me()).dot === 'skiing' && (await me()).value === '  tram   laps  ');
        await pg.keyboard.press('Enter');
        await pg.waitForTimeout(600);
        m = await me();
        const saved = await dbGet(`statuses/${uid}`);
        check('Enter saves: trimmed, single spaces ("tram laps"), stored as `note` on your own status with today\'s Jackson date', !m.editing && m.text === 'tram laps' && saved.note === 'tram laps' && saved.date === today
            && saved.status === 'skiing' && saved.name === 'Noter', JSON.stringify(saved));
        check('your row has the note under your name where the hint was: no hint now, same height', m.hint === null && m.h === hintHeight && await pg.evaluate(() => {
            const n = document.querySelector('#me-note .user-note').getBoundingClientRect(), name = document.querySelector('#me-card .me-name-text').getBoundingClientRect();
            return n.top >= name.bottom - 6 && Math.abs(n.left - name.left) <= 1; }), `${bareHeight} -> ${m.h}`);

        // the dot still changes status, and the note rides along for the day
        await pg.click('#status-dot');
        await pg.waitForTimeout(1800);
        let st = await dbGet(`statuses/${uid}`);
        check('tapping your dot still changes the status exactly as before, and the note stays for the day', st.status === 'later' && st.note === 'tram laps' && (await me()).text === 'tram laps' && !(await me()).editing, JSON.stringify(st));
        await pg.click('#bc-toggle');
        await pg.waitForTimeout(500);
        st = await dbGet(`statuses/${uid}`);
        check('the BC toggle keeps the note too', st.backcountry === true && st.note === 'tram laps');
        await pg.click('#bc-toggle');
        await dotTo(pg, 'working');
        await pg.waitForTimeout(1800);
        check('the note shows under WORKING as well', (await dbGet(`statuses/${uid}`)).status === 'working' && (await me()).text === 'tram laps');

        // Escape cancels
        const closedH = (await me()).h;
        await pg.click('#me-note .user-note');
        await pg.waitForTimeout(150);
        m = await me();
        check('tapping the note itself reopens the field, filled with the note; the row does not change height', m.editing && m.focused && m.value === 'tram laps' && m.h === closedH, `${closedH} -> ${m.h}`);
        await pg.keyboard.type(' xxxx');
        await pg.keyboard.press('Escape');
        await pg.waitForTimeout(500);
        check('Escape cancels: the note is unchanged', !(await me()).editing && (await me()).text === 'tram laps' && (await dbGet(`statuses/${uid}/note`)) === 'tram laps');

        // near the limit: counter, maxlength
        await pg.click(nameText);
        await pg.waitForTimeout(150);
        await pg.fill('#note-input', '');
        await pg.keyboard.type('x'.repeat(NOTE_MAX - 6));
        const far = (await me()).count;
        await pg.keyboard.type('y');
        const near = await me();
        check(`a tiny counter appears only within 5 characters of the limit ("${NOTE_MAX - 5}/${NOTE_MAX}")`, far === null && near.count === `${NOTE_MAX - 5}/${NOTE_MAX}`
            && await pg.$eval('#note-count', (k) => parseFloat(getComputedStyle(k).fontSize) <= 12), `${far} / ${near.count}`);
        await pg.fill('#note-input', '');
        await pg.keyboard.type(FULL.slice(0, NOTE_MAX - 2));
        if (SHOTS) await pg.screenshot({ path: path.join(SHOTS, '44_editing_near_limit.png') });
        await pg.keyboard.type(FULL.slice(NOTE_MAX - 2) + 'OVERFLOW');
        m = await me();
        check(`the field stops at ${NOTE_MAX} characters; the counter reads ${NOTE_MAX}/${NOTE_MAX} and does not cover the text`, m.value === FULL && m.count === `${NOTE_MAX}/${NOTE_MAX}` && await pg.evaluate(() => {
            const k = document.getElementById('note-count').getBoundingClientRect(), i = document.getElementById('note-input').getBoundingClientRect();
            return k.bottom <= i.top + 4 && document.getElementById('note-input').scrollWidth <= document.getElementById('note-input').clientWidth; }), JSON.stringify(m));
        // blur saves
        await pg.click('h1');
        await pg.waitForTimeout(600);
        m = await me();
        check('tapping away (blur) saves, and the counter goes with the field', !m.editing && m.text === FULL && m.count === null && (await dbGet(`statuses/${uid}/note`)) === FULL);
        check(`your own ${NOTE_MAX}-character note sits on one line at 390px: no wrap, no ellipsis, nothing cut`, await pg.$eval('#me-note .user-note', (n) => n.getBoundingClientRect().height <= 24 && n.scrollWidth <= n.clientWidth
            && n.getBoundingClientRect().right <= document.getElementById('me-card').getBoundingClientRect().right - 4 && getComputedStyle(n).textOverflow === 'clip'));
        check('with notes: no sideways scroll, no console errors so far', await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth) && errs.length === 0, errs.join(' | '));
        if (SHOTS) { await pg.waitForTimeout(300); await pg.screenshot({ path: path.join(SHOTS, '44_board_with_notes.png') }); await pg.screenshot({ path: path.join(SHOTS, '45_board_with_notes.png') }); }

        // the tap that closes the field does not also change the status
        await pg.click(nameText);
        await pg.waitForTimeout(150);
        const box = await pg.locator('#me-card').boundingBox();
        await pg.mouse.click(box.x + box.width - 30, box.y + 14);          // elsewhere on your own row
        await pg.waitForTimeout(1500);
        check('tapping elsewhere on your row while editing only closes the field (status unchanged)', !(await me()).editing && (await dbGet(`statuses/${uid}/status`)) === 'working');

        // 375px: the narrowest phone
        await pg.setViewportSize({ width: 375, height: 667 });
        await pg.waitForTimeout(300);
        r = await rows();
        check(`375px wide: the ${NOTE_MAX}-character note fits on one line on other people's rows and on your own (the limit comes from this width)`, by(r, 'Wolfgang von Trapp-X').oneLine && by(r, 'Wolfgang von Trapp-X').fits
            && await pg.$eval('#me-note .user-note', (n) => n.getBoundingClientRect().height <= 24 && n.scrollWidth <= n.clientWidth && n.getBoundingClientRect().right <= document.getElementById('me-card').getBoundingClientRect().right - 4)
            && await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth), JSON.stringify(by(r, 'Wolfgang von Trapp-X')));
        const room = await pg.evaluate((max) => { const n = document.querySelector('#me-note .user-note'); const per = n.getBoundingClientRect().width / n.textContent.length;
            const line = document.getElementById('me-note'); const cs = getComputedStyle(line);
            return { per, fit: Math.floor((line.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) / per), max }; }, NOTE_MAX);
        check(`375px wide: your row has room for ${NOTE_MAX} characters and at most a few more (the limit is not arbitrary)`, room.fit >= NOTE_MAX && room.fit <= NOTE_MAX + 4, JSON.stringify(room));
        await pg.click(nameText);
        await pg.waitForTimeout(150);
        check(`375px wide: all ${NOTE_MAX} characters are visible in the field while editing`, await pg.$eval('#note-input', (i) => i.scrollWidth <= i.clientWidth) && (await me()).value === FULL);
        await pg.keyboard.press('Escape');
        await pg.waitForTimeout(300);
        if (SHOTS) await pg.screenshot({ path: path.join(SHOTS, '44_board_375.png') });
        await pg.setViewportSize({ width: 390, height: 844 });

        // clearing deletes the note
        await pg.click(nameText);
        await pg.waitForTimeout(150);
        await pg.fill('#note-input', '   ');
        await pg.keyboard.press('Enter');
        await pg.waitForTimeout(600);
        st = await dbGet(`statuses/${uid}`);
        check('clearing the field deletes the note: no `note` left on the record, and the line is back to the "+ note" hint at the same height', st.note === undefined && st.status === 'working' && (await me()).text === null && (await me()).hint === '+ note' && (await me()).h === hintHeight, JSON.stringify(st));

        // pasted line breaks become spaces
        await pg.click(nameText);
        await pg.waitForTimeout(150);
        await pg.evaluate(() => { const i = document.getElementById('note-input'); i.value = 'tram\nlaps\r\nnow'; i.dispatchEvent(new Event('input', { bubbles: true })); });
        await pg.keyboard.press('Enter');
        await pg.waitForTimeout(600);
        check('line breaks never reach the note (one line only)', /^tram ?laps ?now$/.test(await dbGet(`statuses/${uid}/note`)), String(await dbGet(`statuses/${uid}/note`)));
        const ONE = await dbGet(`statuses/${uid}/note`);

        // real client against the rules: too long is refused by the database, the row recovers
        const refused = await pg.evaluate(async (u) => {
            const { getApp } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js');
            const { getDatabase, ref, set } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js');
            try { await set(ref(getDatabase(getApp()), `statuses/${u}/note`), 'z'.repeat(40)); return 'written'; } catch (e) { return String(e.code || e.message); }
        }, uid).catch((e) => 'threw ' + e.message);
        check('the database refuses a too-long note from the signed-in client', /PERMISSION_DENIED|permission_denied/i.test(refused) && (await dbGet(`statuses/${uid}/note`)) === ONE, refused);

        // scrolling with a finger on your name must not open the keyboard
        await pg.setViewportSize({ width: 390, height: 420 });
        await pg.evaluate(() => window.scrollTo(0, 0));
        const ncdp = await c.newCDPSession(pg);
        const nb = await pg.locator(nameText).boundingBox();
        await ncdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: nb.x + 10, y: nb.y + nb.height / 2 }] });
        for (let k = 1; k <= 10; k++) { await ncdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: nb.x + 10, y: nb.y + nb.height / 2 - 12 * k }] }); await pg.waitForTimeout(16); }
        await ncdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await pg.waitForTimeout(400);
        check('scrolling the page with a finger that starts on your name does not open the field (no accidental keyboard)', !(await me()).editing && !(await me()).focused && (await dbGet(`statuses/${uid}/status`)) === 'working');
        await pg.evaluate(() => window.scrollTo(0, 0));
        await ncdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: nb.x + 10, y: nb.y + nb.height / 2 }] });
        await ncdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await pg.waitForTimeout(300);
        check('...while a plain finger tap on your name does open it', (await me()).editing);
        await pg.keyboard.press('Escape');
        await pg.waitForTimeout(200);
        // the same from the blank part of the name cell, and from the note line
        for (const [where, at] of [['the blank part of your name cell', await blankNameSpot(pg)],
            ['your note line', await pg.$eval('#me-note', (n) => { const b = n.getBoundingClientRect(); return { x: b.right - 30, y: b.top + b.height / 2 - 1 }; })]]) {
            await pg.evaluate(() => window.scrollTo(0, 0));
            await ncdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
            for (let k = 1; k <= 10; k++) { await ncdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x, y: at.y - 12 * k }] }); await pg.waitForTimeout(16); }
            await ncdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            await pg.waitForTimeout(400);
            const scrolled = await pg.evaluate(() => window.scrollY);
            check(`scrolling with a finger that starts on ${where} does not open the field or change the status`, !(await me()).editing && !(await me()).focused && (await dbGet(`statuses/${uid}/status`)) === 'working', `scrollY ${scrolled}`);
            await pg.evaluate(() => window.scrollTo(0, 0));
            await ncdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
            await ncdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            await pg.waitForTimeout(300);
            check(`...while a plain finger tap on ${where} does open it`, (await me()).editing && (await me()).focused);
            await pg.keyboard.press('Escape');
            await pg.waitForTimeout(200);
        }
        await pg.setViewportSize({ width: 390, height: 844 });

        // keyboard access
        await pg.focus('#me-card .user-name');
        await pg.keyboard.press('Enter');
        await pg.waitForTimeout(150);
        check('keyboard: Enter on your name opens the field', (await me()).editing && (await me()).focused);
        await pg.keyboard.press('Escape');
        await pg.waitForTimeout(200);

        // still signed in after a reload; the note is still there
        await pg.reload();
        await pg.waitForSelector('#me-note .user-note');
        await pg.waitForSelector('#settings-btn', { state: 'visible' });
        check('after a reload: still signed in, the note still under your name', (await me()).text === ONE && await pg.isVisible('#settings-btn'));

        // a new Jackson day: yesterday's note is gone with the status, and does not come back
        await pg.waitForFunction(() => localStorage.getItem('skistatus.board') !== null);     // live data is in before the clock moves
        await setClock(pg, denverInstant(tomorrow, 0, 5));
        await pg.waitForSelector('#status-dot .status-indicator.none', { timeout: 10000 }).catch(() => {});
        m = await me();
        check('next morning: the note has gone with the status (empty ring, no note line)', m.dot === 'none' && !m.line && (await rows()).length === 0, JSON.stringify(m));
        await pg.click('#status-dot');
        await pg.waitForTimeout(1800);
        st = await dbGet(`statuses/${uid}`);
        check('the new day\'s first status starts without yesterday\'s note', st.status === 'skiing' && st.date === tomorrow && st.note === undefined && (await me()).text === null && (await me()).hint === '+ note', JSON.stringify(st));
        check('notes: no console errors', errs.filter((e) => !/PERMISSION_DENIED|permission_denied/i.test(e)).length === 0, errs.join(' | '));
        await c.close();

        // reduced motion: one still example
        const cr = await browser.newContext({ ...PHONE, reducedMotion: 'reduce' });
        await skipIntro(cr);
        await cr.addInitScript(() => { const real = window.matchMedia.bind(window);
            window.matchMedia = (q) => (/display-mode:\s*standalone/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : real(q)); });
        const rp = await cr.newPage();
        await rp.goto(APP);
        await rp.waitForSelector('#me-card');
        await rp.click('#me-card');
        await googleSignIn(rp);
        await rp.waitForSelector('#name-modal.active');
        await rp.fill('#name-input', 'Still');
        await rp.click('#name-save-btn');
        await rp.waitForSelector('#status-dot');
        await rp.click('#status-dot');
        await rp.waitForTimeout(1500);
        await rp.click('#me-card .me-name-text');
        await rp.waitForTimeout(150);
        const p0 = await rp.$eval('#note-input', (i) => i.placeholder);
        await rp.waitForTimeout(2600);
        check('reduced motion: the placeholder is one still example', p0 === 'tram laps…' && await rp.$eval('#note-input', (i) => i.placeholder) === p0 && await rp.evaluate(() => document.activeElement.id === 'note-input'));
        await cr.close();

        // WHY preview shows notes too (only the three seeded people on the board, so all three are shown)
        const everyone = await dbGet('statuses');
        await ownerPut('statuses', { seed1: everyone.seed1, seed2: everyone.seed2, seed3: everyone.seed3 });
        for (const [size, dims] of SIZES) {
            const w = await newPage({ ...dims, userAgent: UA_IOS26 }, null, false, true);
            await w.pg.waitForSelector('.ob-sample.real .ob-sample-row');
            await w.pg.evaluate(() => document.fonts.ready);
            await w.pg.waitForTimeout(1000);
            const pr = await w.pg.$$eval('.ob-sample-row', (rs) => rs.map((row) => { const n = row.querySelector('.ob-sample-note'), name = row.querySelector('.ob-sample-name');
                return { name: name.textContent, note: n ? n.textContent : null, oneLine: n ? n.getBoundingClientRect().height <= 22 : null, fits: n ? n.scrollWidth <= n.clientWidth : null,
                    under: n ? n.getBoundingClientRect().top >= name.getBoundingClientRect().bottom - 2 : null, ellipsis: n ? getComputedStyle(n).textOverflow : null,
                    aligned: n ? Math.abs(n.getBoundingClientRect().left + parseFloat(getComputedStyle(n).paddingLeft) - name.getBoundingClientRect().left) <= 1 : null, html: row.querySelectorAll('b').length }; }));
            const full = pr.find((x) => x.note === FULL);
            check(`WHY preview at ${size}px: notes show under the names, and the ${NOTE_MAX}-character one fits on one line with no ellipsis`, pr.some((x) => x.note === 'tram laps') && full && full.oneLine && full.fits && full.under && full.aligned
                && full.ellipsis === 'clip' && pr.every((x) => x.html === 0) && (await card(w.pg)).fits, JSON.stringify(pr));
            if (SHOTS && size === '390') await w.pg.screenshot({ path: path.join(SHOTS, '44_why_with_notes.png') });
            await w.c.close();
        }
        await ownerPut('statuses', everyone);
        for (const seed of ['seed1', 'seed2', 'seed3']) await ownerPut(`statuses/${seed}/note`, null);
    }

    // =====================================================================
    // 15. Builds 2026-12-11c/d: the day's Skiing Later time survives a stray tap on the dot, on any device
    // =====================================================================
    {
        // Other people's rows: a laterTime left on a Skiing / Working record must never show.
        // (The rules refuse such a record; it is seeded with the owner token to prove the
        // display does not depend on that.)
        const everyone = await dbGet('statuses');
        await ownerPut('statuses', { seed1: { ...everyone.seed1, laterTime: '09:15' }, seed2: everyone.seed2, seed3: { ...everyone.seed3, laterTime: '14:45' } });
        const o = await newPage(PHONE2X);
        await o.pg.waitForSelector('.column .user-card');
        await o.pg.waitForTimeout(600);
        const others = await o.pg.$$eval('.column .user-card', (cards) => cards.map((card) => ({ name: card.querySelector('.user-name').textContent, text: card.textContent, label: card.getAttribute('aria-label') || '',
            flap: card.querySelectorAll('.flap').length, ago: card.querySelectorAll('.last-updated').length })));
        const other = (name) => others.find((x) => x.name === name);
        check('board: a Skiing row and a Working row that carry a stored laterTime show no time, only "ago" (Marko 09:15, Alice 14:45)', other('Marko') && other('Alice') && [other('Marko'), other('Alice')].every((x) => !/\d\d:\d\d|@|LATER/.test(x.text + x.label) && x.flap === 0 && x.ago === 1)
            && !/09:15|14:45/.test(await o.pg.evaluate(() => document.body.innerText + document.body.innerHTML)), JSON.stringify(others));
        check('...while a real Later row still shows its time (Wolfgang LATER 13:30)', await o.pg.$eval('.column .flap', (e) => e.getAttribute('aria-label')) === 'LATER 13:30');
        await o.c.close();
        const w = await newPage({ ...PHONE2X, userAgent: UA_IOS26 }, null, false, true);
        await w.pg.waitForSelector('.ob-sample.real .ob-sample-row');
        await w.pg.waitForTimeout(600);
        const why = await w.pg.$$eval('.ob-sample-row', (rs) => rs.map((r) => r.textContent));
        check('WHY preview: the same rows show no time either (SKIING / WORKING), Later still shows "@ 13:30"', why.length === 3 && why.some((t) => /Marko/.test(t) && /SKIING/.test(t)) && why.some((t) => /Alice/.test(t) && /WORKING/.test(t))
            && why.some((t) => /@\s*13:30/.test(t)) && !/09:15|14:45/.test(await w.pg.evaluate(() => document.body.innerText + document.body.innerHTML)), JSON.stringify(why));
        await w.c.close();
        await ownerPut('statuses', everyone);

        // Your own row
        const c = await browser.newContext(PHONE2X);
        await skipIntro(c);
        const pg = await c.newPage();
        const errs = [];
        watchConsole(pg, errs);
        await pg.goto(APP);
        await pg.waitForSelector('#me-card');
        await pg.click('#me-card');
        await googleSignIn(pg);
        await pg.waitForSelector('#name-modal.active');
        await pg.fill('#name-input', 'Tapper');
        await pg.click('#name-save-btn');
        await pg.waitForSelector('#status-dot');
        await pg.waitForSelector('#me-card:not(.demo)');
        const uid = await dbGet('names/tapper');
        const SETTLE = 1700;                    // the status word goes (1.2s) and the debounced save (0.8s) lands
        const mine = () => dbGet(`statuses/${uid}`);
        const until = async (test) => { let v; for (let i = 0; i < 40; i++) { v = await mine(); if (v && test(v)) return v; await pg.waitForTimeout(100); } return v; };
        const tapDot = async (times = 1, wait = SETTLE) => { for (let i = 0; i < times; i++) { await pg.click('#status-dot'); await pg.waitForTimeout(120); } await pg.waitForTimeout(wait); };
        const row = () => pg.evaluate((me) => { const t = document.getElementById('time-inline'), shown = !t.hidden && t.getClientRects().length > 0;
            return { dot: document.querySelector('#status-dot .status-indicator').className.replace('status-indicator ', '').split(' ')[0], shown, ghost: shown && t.classList.contains('ghost'), value: shown ? t.dataset.value : null,
                hour: shown ? t.querySelector('#wheel-hour .selected').textContent : null, minute: shown ? t.querySelector('#wheel-minute .selected').textContent : null,
                x: shown && getComputedStyle(document.getElementById('time-clear')).visibility === 'visible', kept: JSON.parse(localStorage.getItem(`skistatus.laterTime.${me}`)) }; }, uid);
        const solid = (r, v) => r.dot === 'later' && r.shown && !r.ghost && r.x && r.value === v && `${r.hour}:${r.minute}` === v;
        const faded = (r) => r.dot === 'later' && r.shown && r.ghost && !r.x;

        // 10:20 in Jackson, so the faded suggestion is 10:30
        await setClock(pg, new Date(denverInstant(today, 10, 20).getTime() + 30000));
        await tapDot(2);                        // none -> skiing -> later
        let r = await row();
        check('setup: Later with no time, faded suggestion 10:30, nothing remembered', faded(r) && r.value === '10:30' && r.kept === null && !('laterTime' in (await mine())), JSON.stringify(r));
        await pg.click('#wheel-hour');          // accept the suggestion
        let st = await until((v) => v.laterTime === '10:30');
        r = await row();
        check('setup: Later 10:30 saved and shown solid', st.status === 'later' && st.laterTime === '10:30' && solid(r, '10:30'), JSON.stringify([st, r]));

        // the stray tap, then back round to Later
        await tapDot();
        st = await until((v) => v.status === 'working');
        r = await row();
        check('tapping the dot away from Later (-> Working): the day\'s time stays on the record (10:30, riding along like the note), the digits go', st.status === 'working' && st.laterTime === '10:30' && Object.keys(st).length === 6 && r.dot === 'working' && !r.shown, JSON.stringify([st, r]));
        check('...and the time is also remembered on this device, under this person\'s own key, for this board day only', r.kept && r.kept.date === today && r.kept.time === '10:30' && Object.keys(r.kept).length === 2
            && await pg.evaluate(() => localStorage.getItem('skistatus.laterTime') === null), JSON.stringify(r.kept));
        check('...and nobody sees it: Tapper\'s Working row on the board has no time, only the "ago" text', await (async () => { const v = await newPage(PHONE2X); await v.pg.waitForSelector('.column .user-card'); await v.pg.waitForTimeout(600);
            const t = await v.pg.evaluate(() => { const card = [...document.querySelectorAll('.column .user-card')].find((x) => x.querySelector('.user-name').textContent === 'Tapper'); return card ? [!!card.querySelector('.flap'), card.textContent] : null; });
            await v.c.close(); return t && t[0] === false && !/10:30/.test(t[1]) && /ago|Just now/.test(t[1]); })());
        await tapDot();
        st = await until((v) => v.status === 'skiing');
        check('on to Skiing: the time still rides along on the record, "ago" text on the row (no digits)', st.status === 'skiing' && st.laterTime === '10:30' && !(await row()).shown && /^(Just now|\d+[mh] ago)$/.test(await pg.textContent('#me-card .last-updated')), JSON.stringify(st));
        await tapDot();
        st = await until((v) => v.status === 'later' && v.laterTime === '10:30');
        r = await row();
        check('tapping through back to Later brings 10:30 back: solid in the time wheels, x showing, saved on the record again', st.status === 'later' && st.laterTime === '10:30' && solid(r, '10:30'), JSON.stringify([st, r]));
        if (SHOTS) { await pg.waitForTimeout(300); await pg.screenshot({ path: path.join(SHOTS, '46_later_restored.png') }); }
        const seen = await newPage(PHONE2X);
        await seen.pg.waitForSelector('.column .user-card');
        check('everyone else sees the restored time in flaps on the board (Tapper LATER 10:30)', await seen.pg.waitForFunction(() => [...document.querySelectorAll('.column .user-card')].some((card) => card.querySelector('.user-name').textContent === 'Tapper'
            && card.querySelector('.flap') && card.querySelector('.flap').getAttribute('aria-label') === 'LATER 10:30'), null, { timeout: 5000 }).then(() => true, () => false));
        await seen.c.close();

        // ---- Build 2026-12-11d: the time is on the record, so it comes back on ANY device
        await tapDot();                         // device A leaves Later -> Working
        st = await until((v) => v.status === 'working');
        const tapperEmail = await pg.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith('firebase:authUser:')))).email);
        const cB = await browser.newContext(PHONE2X);
        await skipIntro(cB);
        const pB = await cB.newPage();
        const errsB = [];
        watchConsole(pB, errsB);
        await pB.goto(APP);
        await pB.waitForSelector('#me-card');
        await pB.click('#me-card');
        await googleSignIn(pB, '#google-btn', tapperEmail);
        await pB.waitForSelector('#status-dot .status-indicator.working', { timeout: 10000 });
        await pB.waitForSelector('#me-card:not(.demo)');
        await pB.waitForTimeout(600);
        const rowB = () => pB.evaluate(() => { const t = document.getElementById('time-inline'), shown = !t.hidden && t.getClientRects().length > 0;
            return { dot: document.querySelector('#status-dot .status-indicator').className.replace('status-indicator ', '').split(' ')[0], shown, ghost: shown && t.classList.contains('ghost'), value: shown ? t.dataset.value : null,
                x: shown && getComputedStyle(document.getElementById('time-clear')).visibility === 'visible', name: document.querySelector('#me-card .user-name').textContent }; });
        let rb = await rowB();
        check('device B (same account, never had this time): the row is Working, no digits, although the record carries 10:30', st.laterTime === '10:30' && rb.name === 'Tapper' && rb.dot === 'working' && !rb.shown, JSON.stringify([st, rb]));
        // nothing on device B may supply the time: only the record can
        await pB.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('skistatus.laterTime')).forEach((k) => localStorage.removeItem(k)));
        for (let i = 0; i < 2; i++) { await pB.click('#status-dot'); await pB.waitForTimeout(120); }      // working -> skiing -> later
        st = await until((v) => v.status === 'later' && v.laterTime === '10:30');
        await pB.waitForTimeout(SETTLE);
        rb = await rowB();
        check('device B returns to Later and gets 10:30 back from the record: solid in the wheels, x showing, saved', st.status === 'later' && st.laterTime === '10:30' && rb.dot === 'later' && rb.shown && !rb.ghost && rb.x && rb.value === '10:30', JSON.stringify([st, rb]));
        if (SHOTS) { await pB.waitForTimeout(300); await pB.screenshot({ path: path.join(SHOTS, '47_later_restored_other_device.png') }); }
        await pg.waitForFunction(() => document.getElementById('time-inline').dataset.value === '10:30' && !document.getElementById('time-inline').classList.contains('ghost') && !document.getElementById('time-inline').hidden, null, { timeout: 5000 }).catch(() => {});
        check('...and device A follows: Later 10:30, solid', solid(await row(), '10:30'), JSON.stringify(await row()));
        // the x on one device takes it off the record, so it is gone on the other as well
        await pB.click('#time-clear');
        st = await until((v) => v.status === 'later' && !('laterTime' in v));
        await pg.waitForFunction(() => document.getElementById('time-inline').classList.contains('ghost'), null, { timeout: 5000 }).catch(() => {});
        await tapDot(3);
        await pg.waitForTimeout(600);
        st = await mine();
        r = await row();
        check('the x on device B removes the time from the record and from device A\'s memory: A goes round the cycle and gets no time back', st.status === 'later' && !('laterTime' in st) && faded(r) && r.kept === null, JSON.stringify([st, r]));
        check('...nor does it come back on device B', await (async () => { for (let i = 0; i < 3; i++) { await pB.click('#status-dot'); await pB.waitForTimeout(120); } await pB.waitForTimeout(SETTLE + 600); const b = await rowB(); const v = await mine();
            return b.dot === 'later' && b.shown && b.ghost && !b.x && !('laterTime' in v); })());
        check('device B: no console errors', errsB.length === 0, errsB.join(' | '));
        await cB.close();

        // ---- device A closed while the time is taken off elsewhere and the status moved on: it must not come back
        await pg.click('#wheel-hour');          // A: Later 10:30 again
        await until((v) => v.laterTime === '10:30');
        await tapDot();                         // A: -> Working, 10:30 riding along on the record and remembered here
        st = await until((v) => v.status === 'working');
        const keptBefore = (await row()).kept;
        await pg.clock.setFixedTime(new Date());
        await pg.goto('about:blank');           // A is closed
        // device B (as its writes land in the database): back to Later, the x, then on to Skiing
        await ownerPut(`statuses/${uid}`, { name: 'Tapper', status: 'later', laterTime: '10:30', backcountry: false, date: today, updatedAt: Date.now() });
        await ownerPut(`statuses/${uid}`, { name: 'Tapper', status: 'later', backcountry: false, date: today, updatedAt: Date.now() });
        await ownerPut(`statuses/${uid}`, { name: 'Tapper', status: 'skiing', backcountry: false, date: today, updatedAt: Date.now() });
        await pg.goto(APP);                     // A reopens
        await pg.waitForSelector('#settings-btn', { state: 'visible' });
        await pg.waitForSelector('#status-dot .status-indicator.skiing');
        await pg.waitForSelector('#me-card:not(.demo)');
        await ownerPut('statuses/seed6/note', 'live for A');
        await pg.waitForFunction(() => [...document.querySelectorAll('.column .user-note')].some((n) => n.textContent === 'live for A'), null, { timeout: 10000 });
        await ownerPut('statuses/seed6/note', null);
        check('A was closed while B took the time off (x) and moved to Skiing: on reopening, A\'s remembered 10:30 is dropped as soon as it sees the record', st.laterTime === '10:30' && keptBefore && keptBefore.time === '10:30' && (await row()).kept === null, JSON.stringify([keptBefore, (await row()).kept]));
        await setClock(pg, new Date(denverInstant(today, 10, 20).getTime() + 30000));
        await tapDot();                         // A: Skiing -> Later
        await pg.waitForTimeout(600);
        st = await until((v) => v.status === 'later');
        r = await row();
        check('...and A tapping to Later shows NO time (only the faded suggestion) and writes none: the x holds across devices', st.status === 'later' && !('laterTime' in st) && typeof st.updatedAt === 'number' && faded(r) && r.value === '10:30' && r.kept === null, JSON.stringify([st, r]));

        // ---- the same, on a slow network: A reopens from its kept copy of the board and taps before the database has answered
        await pg.click('#wheel-hour');          // A: Later 10:30
        await until((v) => v.laterTime === '10:30');
        await tapDot(2);                        // A: -> Working -> Skiing, 10:30 riding along
        st = await until((v) => v.status === 'skiing' && v.laterTime === '10:30');
        await pg.waitForFunction((me) => { try { const mineKept = JSON.parse(localStorage.getItem('skistatus.board')).statuses[me]; return mineKept.status === 'skiing' && mineKept.laterTime === '10:30'; } catch (e) { return false; } }, uid, { timeout: 5000 }).catch(() => {});
        await pg.clock.setFixedTime(new Date());
        await pg.goto('about:blank');           // A is closed
        await ownerPut(`statuses/${uid}`, { name: 'Tapper', status: 'later', backcountry: false, date: today, updatedAt: Date.now() });        // B: back to Later, the x...
        await ownerPut(`statuses/${uid}`, { name: 'Tapper', status: 'skiing', backcountry: false, date: today, updatedAt: Date.now() });       // ...and on to Skiing
        let dbHeld = true;                      // the database does not answer (neither the live connection nor the early public read)
        await c.route(/127\.0\.0\.1:9000/, (route) => (dbHeld ? route.abort() : route.continue()));
        await c.routeWebSocket(/127\.0\.0\.1:9000/, (ws) => { if (dbHeld) ws.close(); else ws.connectToServer(); });
        await pg.goto(APP);                     // A reopens
        await pg.waitForSelector('#settings-btn', { state: 'visible' });
        await pg.waitForSelector('#status-dot .status-indicator.skiing');
        await pg.waitForSelector('#me-card:not(.demo)');
        await pg.waitForTimeout(400);
        const stale = await pg.evaluate((me) => ({ board: JSON.parse(localStorage.getItem('skistatus.board')).statuses[me], kept: JSON.parse(localStorage.getItem(`skistatus.laterTime.${me}`)) }), uid);
        const tapAt = Date.now();
        await pg.click('#status-dot');          // -> Later, at once, with no answer from the database yet
        await pg.waitForSelector('#status-dot .status-indicator.later', { timeout: 1000 }).catch(() => {});
        const tapTook = Date.now() - tapAt;
        await pg.waitForTimeout(SETTLE);
        r = await row();
        check('slow network: A reopens from its kept copy (Skiing with 10:30, 10:30 remembered), database silent; a tap to Later takes effect at once and shows NO time', stale.board.laterTime === '10:30' && stale.kept && stale.kept.time === '10:30' && !stale.kept.local
            && tapTook < 1000 && faded(r) && r.kept === null && (await mine()).status === 'skiing', JSON.stringify([stale, tapTook, r]));
        dbHeld = false;                         // the connection comes up
        for (let i = 0; i < 300; i++) { st = await mine(); if (st.status === 'later') break; await pg.waitForTimeout(100); }
        await pg.waitForTimeout(800);
        st = await mine();
        r = await row();
        check('...and once the database answers, what was saved is Later with NO time: the time B took off is not brought back', st.status === 'later' && !('laterTime' in st) && typeof st.updatedAt === 'number' && faded(r) && r.kept === null, JSON.stringify([st, r]));
        await setClock(pg, new Date(denverInstant(today, 10, 20).getTime() + 30000));
        await pg.waitForTimeout(400);

        // ---- the same phone, another account: each person's remembered time is their own
        await pg.evaluate((d) => localStorage.setItem('skistatus.laterTime.other-uid', JSON.stringify({ date: d, time: '15:00' })), today);
        await pg.click('#wheel-hour');          // back to Later 10:30, as the checks below expect
        st = await until((v) => v.laterTime === '10:30');
        check('another account\'s remembered time on this phone is neither used nor overwritten', st.laterTime === '10:30' && (await row()).kept.time === '10:30'
            && await pg.evaluate(() => JSON.parse(localStorage.getItem('skistatus.laterTime.other-uid')).time === '15:00'), JSON.stringify(st));
        await pg.evaluate(() => localStorage.removeItem('skistatus.laterTime.other-uid'));

        // ---- database rules not published yet (the old rule refuses a time off Later): the save still goes through
        await setRules(RULES.replace("'updatedAt']) && newData.child('name')", "'updatedAt']) && (!newData.child('laterTime').exists() || newData.child('status').val() === 'later') && newData.child('name')"));
        await tapDot();
        st = await until((v) => v.status === 'working');
        r = await row();
        check('with the OLD rules still live, leaving Later saves the status without the time: no error banner, the row is Working', st.status === 'working' && !('laterTime' in st) && typeof st.updatedAt === 'number' && r.dot === 'working' && !r.shown
            && !(await pg.isVisible('#connection-status')) && r.kept && r.kept.time === '10:30' && r.kept.local === true, JSON.stringify([st, r, await pg.textContent('#connection-status')]));
        await tapDot(2);
        st = await until((v) => v.status === 'later' && v.laterTime === '10:30');
        check('...and back on Later the time returns from this device\'s memory (10:30), as in build 11c; once the record carries it the device copy is an ordinary one again', st.status === 'later' && st.laterTime === '10:30' && solid(await row(), '10:30')
            && (await row()).kept.local === undefined, JSON.stringify([st, (await row()).kept]));
        await setRules(RULES);

        // three quick taps (one debounced save) land back on Later with the time
        const before = (await mine()).updatedAt;
        await tapDot(3);
        st = await until((v) => v.updatedAt !== before);
        r = await row();
        check('three quick taps round the cycle (Later -> Working -> Skiing -> Later): still 10:30', st.status === 'later' && st.laterTime === '10:30' && solid(r, '10:30'), JSON.stringify([st, r]));

        // remembered across a reload (it is on the device, not just in the page)
        await tapDot();
        await until((v) => v.status === 'working');
        // The moved clock stays with the page through a reload, and the app corrects a wrong
        // device clock with Firebase's offset (worked out on connecting). So: back to the real
        // time for the reload, and move the clock again only once the page is live (a change
        // that only live data brings).
        await pg.clock.setFixedTime(new Date());
        await pg.reload();
        await pg.waitForSelector('#settings-btn', { state: 'visible' });
        await pg.waitForSelector('#status-dot .status-indicator.working');
        await ownerPut('statuses/seed6/note', 'live again');
        await pg.waitForFunction(() => [...document.querySelectorAll('.column .user-note')].some((n) => n.textContent === 'live again'), null, { timeout: 10000 });
        await ownerPut('statuses/seed6/note', null);
        await setClock(pg, new Date(denverInstant(today, 10, 20).getTime() + 30000));
        await tapDot(2);
        st = await until((v) => v.status === 'later');
        r = await row();
        check('away from Later, app reloaded (still signed in), back to Later: 10:30 again', st.laterTime === '10:30' && solid(r, '10:30') && await pg.isVisible('#settings-btn'), JSON.stringify([st, r]));
        check('backcountry and the note are untouched by all of this (off, none)', st.backcountry === false && st.note === undefined);

        // a time changed on another device while Later is what comes back
        await ownerPut(`statuses/${uid}`, { ...st, laterTime: '11:15', updatedAt: Date.now() });
        await pg.waitForFunction(() => document.getElementById('time-inline').dataset.value === '11:15', null, { timeout: 5000 }).catch(() => {});
        await tapDot(3);
        st = await until((v) => v.status === 'later' && typeof v.updatedAt === 'number' && v.laterTime === '11:15');
        r = await row();
        check('the time was changed to 11:15 from another device: leaving Later and coming back gives 11:15, not the older 10:30', st.laterTime === '11:15' && solid(r, '11:15'), JSON.stringify([st, r]));

        // A stored time the wheels cannot show (older builds allowed any minute of the day)
        const stored = async (time) => { await ownerPut(`statuses/${uid}`, { name: 'Tapper', status: 'later', laterTime: time, backcountry: false, date: today, updatedAt: Date.now() });
            await pg.waitForFunction(([t, me]) => JSON.parse(localStorage.getItem(`skistatus.laterTime.${me}`) || '{}').time === t, [time, uid], { timeout: 5000 }).catch(() => {}); await pg.waitForTimeout(700); return row(); };
        const onBoard = async () => { const v = await newPage(PHONE2X); await v.pg.waitForSelector('.column .user-card'); await v.pg.waitForTimeout(600);
            const label = await v.pg.evaluate(() => { const card = [...document.querySelectorAll('.column .user-card')].find((x) => x.querySelector('.user-name').textContent === 'Tapper'); return card && card.querySelector('.flap') ? card.querySelector('.flap').getAttribute('aria-label') : null; });
            await v.c.close(); return label; };
        r = await stored('10:20');
        check('a stored 10:20: your wheels sit on the nearest time they can show (10:15), solid; the record still says 10:20', solid(r, '10:15') && (await mine()).laterTime === '10:20' && typeof (await mine()).updatedAt === 'number', JSON.stringify([r, await mine()]));
        check('...and the board shows it to everyone as it is: LATER 10:20', (await onBoard()) === 'LATER 10:20');
        await pg.click('#wheel-hour .selected');
        await pg.click('#wheel-minute .selected');
        await pg.waitForTimeout(900);
        check('tapping the digits without moving them writes nothing: still 10:20', (await mine()).laterTime === '10:20' && solid(await row(), '10:15'), JSON.stringify(await mine()));
        await pg.click('#bc-toggle');
        st = await until((v) => v.backcountry === true);
        check('the BC toggle keeps the stored 10:20', st.backcountry === true && st.laterTime === '10:20', JSON.stringify(st));
        await pg.click('#bc-toggle');
        await until((v) => v.backcountry === false);
        await tapDot(3);
        st = await until((v) => v.status === 'later' && v.backcountry === false && v.laterTime === '10:20');
        check('round the cycle and back: the remembered time is the stored 10:20, not the snapped 10:15', st.status === 'later' && st.laterTime === '10:20' && solid(await row(), '10:15'), JSON.stringify(st));
        await pg.focus('#wheel-minute');
        await pg.keyboard.press('ArrowDown');
        st = await until((v) => v.laterTime === '10:30');
        r = await row();
        check('moving the digits (minutes 15 -> 30) is what writes: saved as 10:30', st.laterTime === '10:30' && solid(r, '10:30'), JSON.stringify([st, r]));
        if (SHOTS) { await pg.waitForTimeout(400); await pg.screenshot({ path: path.join(SHOTS, '46_wheel_15min.png') }); }
        r = await stored('07:00');
        check('a stored 07:00 (before the first hour): wheels on 09:00, record and board still 07:00', solid(r, '09:00') && (await mine()).laterTime === '07:00' && (await onBoard()) === 'LATER 07:00', JSON.stringify(r));
        r = await stored('16:55');
        check('a stored 16:55: wheels on 16:45 (never 17:00), record still 16:55', solid(r, '16:45') && (await mine()).laterTime === '16:55', JSON.stringify(r));
        r = await stored('12:38');
        check('a stored 12:38 rounds to the nearest quarter (12:45) on the wheels', solid(r, '12:45') && (await mine()).laterTime === '12:38', JSON.stringify(r));
        r = await stored('11:15');

        // the x: a time taken off on purpose never comes back
        await pg.click('#time-clear');
        st = await until((v) => !('laterTime' in v));
        r = await row();
        check('the x takes the time off and forgets it on the device too', st.status === 'later' && !('laterTime' in st) && faded(r) && r.kept === null, JSON.stringify([st, r]));
        await tapDot(3);
        await pg.waitForTimeout(600);
        st = await mine();
        r = await row();
        check('after the x, going round the cycle back to Later shows NO time: only the faded suggestion, nothing saved', st.status === 'later' && !('laterTime' in st) && faded(r) && r.value === '10:30' && r.kept === null, JSON.stringify([st, r]));
        await tapDot();
        await tapDot(2);
        r = await row();
        check('...and it stays gone one step at a time as well', faded(r) && !('laterTime' in (await mine())), JSON.stringify(r));

        // a time taken off on another device while Later is forgotten here too
        await pg.click('#wheel-hour');
        st = await until((v) => v.laterTime === '10:30');
        await ownerPut(`statuses/${uid}`, { name: st.name, status: 'later', backcountry: false, date: today, updatedAt: Date.now() });
        await pg.waitForFunction(() => document.getElementById('time-inline').classList.contains('ghost'), null, { timeout: 5000 }).catch(() => {});
        await tapDot(3);
        await pg.waitForTimeout(600);
        r = await row();
        check('the time was taken off from another device: it does not come back here either', faded(r) && r.kept === null && !('laterTime' in (await mine())), JSON.stringify(r));

        // stale or foreign memory is ignored
        await tapDot(2);                        // -> working -> skiing
        await until((v) => v.status === 'skiing');
        await pg.evaluate(([me, kept]) => localStorage.setItem(`skistatus.laterTime.${me}`, JSON.stringify(kept)), [uid, { date: yesterday, time: '09:45' }]);
        await tapDot();
        await pg.waitForTimeout(600);
        r = await row();
        check('a time remembered YESTERDAY does not appear today: Later with no time', faded(r) && r.value === '10:30' && !('laterTime' in (await mine())), JSON.stringify(r));
        await tapDot(2);
        await pg.evaluate((kept) => localStorage.setItem('skistatus.laterTime.someone-else', JSON.stringify(kept)), { date: today, time: '09:45' });
        await tapDot();
        await pg.waitForTimeout(600);
        r = await row();
        check('a time remembered for a different person on this device does not appear', faded(r) && !('laterTime' in (await mine())), JSON.stringify(r));
        await tapDot(2);
        await pg.evaluate(([me, kept]) => localStorage.setItem(`skistatus.laterTime.${me}`, JSON.stringify(kept)), [uid, { date: today, time: '<b>9' }]);
        await tapDot();
        await pg.waitForTimeout(600);
        r = await row();
        check('a remembered value that is not a time is ignored', faded(r) && !('laterTime' in (await mine())), JSON.stringify(r));
        await pg.evaluate(() => localStorage.removeItem('skistatus.laterTime.someone-else'));

        // An older build's single device-wide entry { uid, date, time } is moved to the person's own key on the next start,
        // and still works as the fallback for a record that carries no time (older builds strip it when leaving Later).
        await tapDot(2);                        // -> working -> skiing, no time anywhere
        st = await until((v) => v.status === 'skiing');
        await pg.evaluate(([me, d]) => { localStorage.removeItem(`skistatus.laterTime.${me}`); localStorage.setItem('skistatus.laterTime', JSON.stringify({ uid: me, date: d, time: '12:00' })); }, [uid, today]);
        await pg.clock.setFixedTime(new Date());
        await pg.reload();
        await pg.waitForSelector('#settings-btn', { state: 'visible' });
        await pg.waitForSelector('#status-dot .status-indicator.skiing');
        await pg.waitForSelector('#me-card:not(.demo)');
        check('older build\'s remembered time: moved to this person\'s own key at start, the old single key removed', !('laterTime' in st) && await pg.evaluate((me) => localStorage.getItem('skistatus.laterTime') === null
            && JSON.parse(localStorage.getItem(`skistatus.laterTime.${me}`)).time === '12:00', uid));
        await tapDot();
        st = await until((v) => v.status === 'later' && v.laterTime === '12:00');
        check('...and it is what comes back on Later when the record has no time (12:00)', st.status === 'later' && st.laterTime === '12:00' && solid(await row(), '12:00'), JSON.stringify([st, await row()]));
        await pg.click('#time-clear');
        await until((v) => !('laterTime' in v));
        await ownerPut('statuses/seed6/note', 'live once more');
        await pg.waitForFunction(() => [...document.querySelectorAll('.column .user-note')].some((n) => n.textContent === 'live once more'), null, { timeout: 10000 });
        await ownerPut('statuses/seed6/note', null);
        await setClock(pg, new Date(denverInstant(today, 10, 20).getTime() + 30000));
        await pg.waitForTimeout(400);

        // next day: nothing carried over
        await pg.click('#wheel-hour');
        await until((v) => v.laterTime === '10:30');
        await tapDot();
        await until((v) => v.status === 'working');
        check('setup for the next day: 10:30 remembered, status Working', (await row()).kept.time === '10:30' && (await mine()).status === 'working');
        await pg.waitForFunction(() => localStorage.getItem('skistatus.board') !== null);
        await setClock(pg, denverInstant(tomorrow, 10, 20));
        await pg.waitForSelector('#status-dot .status-indicator.none', { timeout: 10000 }).catch(() => {});
        await tapDot(2);
        st = await until((v) => v.date === tomorrow && v.status === 'later');
        r = await row();
        check('next morning: Later starts with no set time (yesterday\'s 10:30 is not brought back)', st.date === tomorrow && st.status === 'later' && !('laterTime' in st) && faded(r), JSON.stringify([st, r]));
        check('remembered time: no console errors, nothing kept on the device but this person\'s one entry', errs.filter((e) => !/PERMISSION_DENIED|permission_denied|127\.0\.0\.1:9000|ERR_FAILED/i.test(e)).length === 0       // refused writes under the old rules and the held-back database are this section's own doing
            && await pg.evaluate((me) => ['', `skistatus.laterTime.${me}`].includes(Object.keys(localStorage).filter((k) => /later/i.test(k)).join()), uid), errs.join(' | '));
        await c.close();
        await ownerPut(`statuses/${uid}`, null);
    }

    // =====================================================================
    // 16. Build 2026-12-11d: the board's day ends at 17:00 in Jackson, not at midnight
    // =====================================================================
    {
        const calToday = denverDate(denverInstant(today, 12, 0)), calTomorrow = addDays(calToday, 1);      // = today / tomorrow; named for clarity below
        const at = (date, hh, mm) => new Date(denverInstant(date, hh, mm).getTime() + 20000);
        // Earlier sections leave a few statuses stamped with other days (their own "next morning" checks); this section starts with today's only.
        for (const [id, row] of Object.entries(await dbGet('statuses'))) if (row.date !== today) await ownerPut(`statuses/${id}`, null);
        const c = await browser.newContext(PHONE2X);
        await skipIntro(c);
        const pg = await c.newPage();
        const errs = [];
        watchConsole(pg, errs);
        await pg.goto(APP);
        await pg.waitForSelector('#me-card');
        await pg.click('#me-card');
        await googleSignIn(pg);
        await pg.waitForSelector('#name-modal.active');
        await pg.fill('#name-input', 'Roller');
        await pg.click('#name-save-btn');
        await pg.waitForSelector('#status-dot');
        await pg.waitForSelector('#me-card:not(.demo)');
        const uid = await dbGet('names/roller');
        const mine = () => dbGet(`statuses/${uid}`);
        const until = async (test) => { let v; for (let i = 0; i < 50; i++) { v = await mine(); if (v && test(v)) return v; await pg.waitForTimeout(100); } return v; };
        const SETTLE = 1700;
        const me = () => pg.evaluate(() => { const t = document.getElementById('time-inline'), shown = !t.hidden && t.getClientRects().length > 0, hint = document.querySelector('#me-card .me-hint'), ago = document.querySelector('#me-card .last-updated');
            return { dot: document.querySelector('#status-dot .status-indicator').className.replace('status-indicator ', ''), hint: hint.getClientRects().length > 0, shown, ghost: shown && t.classList.contains('ghost'), value: shown ? t.dataset.value : null,
                ago: ago.getClientRects().length > 0 ? ago.textContent : null, bc: document.getElementById('bc-toggle').getAttribute('aria-pressed'), note: document.getElementById('me-note').getClientRects().length > 0 ? document.querySelector('#me-note .user-note').textContent : null,
                message: document.getElementById('board-message').hidden ? '' : document.getElementById('board-message').textContent, legend: document.querySelector('.reset-notice').textContent,
                legendVisible: document.querySelector('.reset-notice').getClientRects().length > 0, kept: JSON.parse(localStorage.getItem('skistatus.board') || 'null') }; });
        await pg.waitForFunction(() => localStorage.getItem('skistatus.board') !== null);     // live data is in before the clock moves

        // 16:59: still today's board; a post belongs to today
        await setClock(pg, at(calToday, 16, 59));
        await pg.waitForTimeout(300);
        let names = await boardNames(pg);
        check('16:59 in Jackson: still today\'s board (Marko, Alice... all there)', names.includes('Marko') && names.includes('Alice') && names.includes('Zoe'), JSON.stringify(names));
        await pg.click('#status-dot');                           // -> skiing
        await pg.waitForTimeout(150);
        await pg.click('#status-dot');                           // -> later, faded suggestion
        await pg.waitForTimeout(SETTLE);
        let st = await until((v) => v.status === 'later');
        let m = await me();
        check('16:59: a post is stamped with today\'s date; Later suggests 16:45 (the last slot of today)', st.date === calToday && st.status === 'later' && m.ghost && m.value === '16:45', JSON.stringify([st, m]));
        await pg.click('#wheel-hour');                           // accept 16:45
        await until((v) => v.laterTime === '16:45');
        await pg.click('#bc-toggle');
        await until((v) => v.backcountry === true);
        await pg.click('#me-card .user-name');
        await pg.waitForSelector('#note-input:not([hidden])');
        await pg.fill('#note-input', 'last chair');
        await pg.keyboard.press('Enter');
        st = await until((v) => v.note === 'last chair');
        check('16:59: Later 16:45, BC on and a note, all saved on today\'s record', st.date === calToday && st.laterTime === '16:45' && st.backcountry === true && st.note === 'last chair', JSON.stringify(st));

        // 17:01: the board has rolled over to tomorrow
        await setClock(pg, at(calToday, 17, 1));
        await pg.waitForSelector('#status-dot .status-indicator.none', { timeout: 10000 }).catch(() => {});
        await pg.waitForTimeout(300);
        names = await boardNames(pg);
        m = await me();
        check('17:01: the board is empty without a reload ("No one has posted today."), nobody from today on it', names.length === 0 && m.message === 'No one has posted today.', JSON.stringify([names, m.message]));
        check('17:01: your own row has reset: empty ring, TAP TO SET, no time digits, no note line, BC switch gone', m.dot === 'none' && m.hint && !m.shown && m.note === null && !(await pg.isVisible('#bc-toggle')), JSON.stringify(m));
        check('17:01: the legend line says "*Statuses clear at 5pm*" and is on screen', m.legend === '*Statuses clear at 5pm*' && m.legendVisible, m.legend);
        check('17:01: the copy of the board kept on the phone is now tomorrow\'s (dated tomorrow, empty)', m.kept && m.kept.date === calTomorrow && Object.keys(m.kept.statuses).length === 0, JSON.stringify(m.kept));
        check('17:01: nothing was deleted: today\'s record is still in the database, it just no longer matches', (await mine()).date === calToday && (await mine()).note === 'last chair');
        if (SHOTS) { await pg.waitForTimeout(300); await pg.screenshot({ path: path.join(SHOTS, '47_board_after_5pm.png') }); }

        // posting after 17:00 is tomorrow's plan
        await pg.click('#status-dot');
        st = await until((v) => v.date === calTomorrow);
        await pg.waitForTimeout(SETTLE);
        m = await me();
        check('17:01: the first tap posts Skiing stamped with TOMORROW\'s date; BC, note and Later time start fresh (off, none, none)', st.date === calTomorrow && st.status === 'skiing' && st.backcountry === false && st.note === undefined
            && !('laterTime' in st) && m.bc === 'false' && m.note === '', JSON.stringify([st, m]));
        check('17:01: your Skiing row shows its "ago" text as usual', /^(Just now|\d+[mh] ago)$/.test(m.ago || ''), String(m.ago));      // the clock is faked and the save is stamped by the real server, so the exact age varies
        await pg.click('#status-dot');                           // -> later
        await pg.waitForTimeout(SETTLE);
        st = await until((v) => v.status === 'later');
        m = await me();
        check('17:01: Skiing Later suggests 09:00, tomorrow\'s first slot (not a time already gone), faded and unsaved; today\'s 16:45 is not brought back', st.date === calTomorrow && !('laterTime' in st) && m.ghost && m.value === '09:00', JSON.stringify([st, m]));
        await pg.click('#wheel-hour');
        st = await until((v) => v.laterTime === '09:00');
        check('17:01: accepting it saves LATER 09:00 on tomorrow\'s record', st.date === calTomorrow && st.status === 'later' && st.laterTime === '09:00', JSON.stringify(st));
        for (const [hh, mm] of [[19, 30], [23, 50]]) {
            await setClock(pg, at(calToday, hh, mm));
            await pg.waitForTimeout(300);
            m = await me();
            check(`${hh}:${mm} the same evening: still tomorrow's board, your Later 09:00 still on it`, m.dot.startsWith('later') && m.shown && !m.ghost && m.value === '09:00' && m.message === '', JSON.stringify(m));
        }
        await pg.click('#time-clear');
        await until((v) => !('laterTime' in v));
        await pg.waitForTimeout(400);
        check('23:50 with the time taken off: the suggestion is still 09:00', (await me()).ghost && (await me()).value === '09:00', JSON.stringify(await me()));
        await pg.click('#wheel-hour');
        await until((v) => v.laterTime === '09:00');

        // Everyone else, at pinned times. One viewer page; an older build's evening post is in the data too.
        await ownerPut('names/oldbuild', 'oldb1');
        await ownerPut('statuses/oldb1', { name: 'Oldbuild', status: 'skiing', backcountry: false, date: calToday, updatedAt: Date.now() });      // build 11c at 18:00: stamped with the calendar date
        // ...and a post made at 17:00 sharp, with a known age, to read the "ago" text against the pinned clock
        await ownerPut('names/nightowl', 'owl1');
        await ownerPut('statuses/owl1', { name: 'Nightowl', status: 'skiing', backcountry: false, date: calTomorrow, updatedAt: denverInstant(calToday, 17, 0).getTime() });
        const v = await newPage(PHONE2X);
        await v.pg.waitForSelector('#board-message', { state: 'attached' });
        await v.pg.waitForFunction(() => localStorage.getItem('skistatus.board') !== null);
        const seenAt = async (when) => { await setClock(v.pg, when); await v.pg.waitForTimeout(350);
            return v.pg.evaluate(() => ({ names: [...document.querySelectorAll('.column .user-card')].map((x) => x.querySelector('.user-name').textContent + (x.querySelector('.flap') ? ' ' + x.querySelector('.flap').getAttribute('aria-label') : '')),
                owl: ([...document.querySelectorAll('.column .user-card')].find((x) => x.querySelector('.user-name').textContent === 'Nightowl') || document.createElement('i')).querySelector('.last-updated')?.textContent || null,
                message: document.getElementById('board-message').hidden ? '' : document.getElementById('board-message').textContent })); };
        const EVENING = '["Nightowl","Roller LATER 09:00"]';
        let seen = await seenAt(at(calToday, 16, 59));
        check('a viewer at 16:59: today\'s people, and NOT the post made for tomorrow', seen.names.includes('Marko') && seen.names.includes('Oldbuild') && !seen.names.some((n) => n.startsWith('Roller')) && !seen.names.includes('Nightowl'), JSON.stringify(seen));
        seen = await seenAt(at(calToday, 17, 1));
        check('a viewer at 17:01: only tomorrow\'s board (Nightowl, Roller LATER 09:00); today\'s people are gone', JSON.stringify(seen.names) === EVENING && seen.message === '', JSON.stringify(seen));
        check('...relative times keep working across the rollover: the 17:00 post reads "1m ago"', seen.owl === '1m ago', String(seen.owl));
        check('mixed builds: an older build\'s post made after 17:00 (stamped with the calendar date) is simply not shown, nothing breaks', !seen.names.includes('Oldbuild') && v.errs.length === 0, v.errs.join(' | '));
        seen = await seenAt(at(calTomorrow, 0, 5));
        check('a viewer just after midnight: nothing changes at midnight any more (same board, "7h ago")', JSON.stringify(seen.names) === EVENING && seen.owl === '7h ago', JSON.stringify(seen));
        seen = await seenAt(at(calTomorrow, 10, 0));
        check('a viewer at 10:00 the next morning: the plans posted the night before are on the board ("17h ago")', JSON.stringify(seen.names) === EVENING && seen.owl === '17h ago', JSON.stringify(seen));
        seen = await seenAt(at(calTomorrow, 16, 59));
        check('...and stay until 16:59', JSON.stringify(seen.names) === EVENING, JSON.stringify(seen));
        seen = await seenAt(at(calTomorrow, 17, 0));
        check('...and at 17:00 sharp that board clears too', seen.names.length === 0 && seen.message === 'No one has posted today.', JSON.stringify(seen));

        // Daylight saving: the rollover follows Jackson's wall clock (17:00 MST and 17:00 MDT alike)
        await ownerPut('names', { ...(await dbGet('names')), springday: 'dst1', springnext: 'dst2', fallday: 'dst3', fallnext: 'dst4' });
        const dstRow = (name, date) => ({ name, status: 'skiing', backcountry: false, date, updatedAt: Date.now() });
        await ownerPut('statuses/dst1', dstRow('Springday', '2027-03-14'));     // clocks go forward at 02:00 on 2027-03-14
        await ownerPut('statuses/dst2', dstRow('Springnext', '2027-03-15'));
        await ownerPut('statuses/dst3', dstRow('Fallday', '2026-11-01'));       // clocks go back at 02:00 on 2026-11-01
        await ownerPut('statuses/dst4', dstRow('Fallnext', '2026-11-02'));
        const only = async (date, hh, mm) => (await seenAt(at(date, hh, mm))).names.join();
        const dst = { satEve: await only('2027-03-13', 17, 1), early: await only('2027-03-14', 1, 30), jumped: await only('2027-03-14', 3, 30), before: await only('2027-03-14', 16, 59), after: await only('2027-03-14', 17, 1),
            nextBefore: await only('2027-03-15', 16, 59) };
        check('spring forward (2027-03-14): the evening before at 17:01, and 01:30, 03:30 and 16:59 on the day, all show the 14th\'s board', dst.satEve === 'Springday' && dst.early === 'Springday' && dst.jumped === 'Springday' && dst.before === 'Springday', JSON.stringify(dst));
        check('spring forward: 17:01 MDT on the 14th is the 15th\'s board, which lasts until 16:59 on the 15th', dst.after === 'Springnext' && dst.nextBefore === 'Springnext', JSON.stringify(dst));
        const fall = { eve: await only('2026-10-31', 17, 1), early: await only('2026-11-01', 0, 30), before: await only('2026-11-01', 16, 59), after: await only('2026-11-01', 17, 1), monBefore: await only('2026-11-02', 16, 59) };
        check('fall back (2026-11-01): 17:01 MDT the evening before, 00:30 and 16:59 MST on the day show the 1st\'s board', fall.eve === 'Fallday' && fall.early === 'Fallday' && fall.before === 'Fallday', JSON.stringify(fall));
        check('fall back: 17:01 MST on the 1st is the 2nd\'s board, until 16:59 on the 2nd', fall.after === 'Fallnext' && fall.monBefore === 'Fallnext', JSON.stringify(fall));
        check('viewer: no console errors through all the clock changes', v.errs.length === 0, v.errs.join(' | '));
        await v.c.close();

        // A post made on the spring-forward day itself, either side of 17:00
        await setClock(pg, at('2027-03-14', 16, 59));
        await pg.waitForSelector('#status-dot .status-indicator.none', { timeout: 10000 }).catch(() => {});
        await pg.click('#status-dot');
        st = await until((v2) => v2.date === '2027-03-14');
        check('posting at 16:59 on 2027-03-14 (the day the clocks change) is stamped 2027-03-14', st.date === '2027-03-14' && st.status === 'skiing', JSON.stringify(st));
        await pg.waitForTimeout(SETTLE);
        await setClock(pg, at('2027-03-14', 17, 1));
        await pg.waitForSelector('#status-dot .status-indicator.none', { timeout: 10000 }).catch(() => {});
        await pg.click('#status-dot');
        st = await until((v2) => v2.date === '2027-03-15');
        check('posting at 17:01 that day is stamped 2027-03-15', st.date === '2027-03-15' && st.status === 'skiing', JSON.stringify(st));
        check('5pm rollover: no console errors on the posting phone', errs.length === 0, errs.join(' | '));
        await c.close();

        // The WHY preview (first visit, iPhone Safari) uses the same board day
        for (const id of ['dst1', 'dst2', 'dst3', 'dst4', 'oldb1', 'owl1', uid]) await ownerPut(`statuses/${id}`, null);
        await ownerPut('names/evening', 'eve1');
        await ownerPut('statuses/eve1', { name: 'Evening', status: 'skiing', backcountry: false, date: calTomorrow, updatedAt: Date.now() });
        const w = await newPage({ ...PHONE2X, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' }, null, false, true);
        await w.pg.waitForSelector('.ob-sample.real .ob-sample-row');
        const whyAt = async (when) => { await setClock(w.pg, when); await w.pg.waitForTimeout(500);
            return w.pg.evaluate(() => ({ rows: [...document.querySelectorAll('.ob-sample-row .ob-sample-name')].map((x) => x.textContent), count: (document.querySelector('.ob-sample-count') || {}).textContent })); };
        let wy = await whyAt(at(calToday, 16, 59));
        check('WHY preview at 16:59: today\'s people and count ("N on the hill today"), not tomorrow\'s post', wy.rows.length === 3 && !wy.rows.includes('Evening') && /^\d+ on the hill today$/.test(wy.count || ''), JSON.stringify(wy));
        wy = await whyAt(at(calToday, 17, 1));
        check('WHY preview at 17:01: tomorrow\'s board only (Evening, "1 on the hill today")', JSON.stringify(wy.rows) === '["Evening"]' && wy.count === '1 on the hill today', JSON.stringify(wy));
        check('WHY preview: no console errors', w.errs.filter((e) => !/apis\.google\.com/.test(e)).length === 0, w.errs.join(' | '));      // that fetch is refused on purpose here (see newPage)
        await w.c.close();
        await ownerPut('statuses/eve1', null);
        await ownerPut('names/evening', null);
    }


    const ctxAnd = await browser.newContext(PHONE);
    await skipIntro(ctxAnd);

    // Emulator flag: without ?emulator=1 nothing may go to the emulators. All traffic to the
    // real Firebase hosts is blocked for this check, so the live project is never contacted.
    await ctxAnd.route(/firebaseio\.com|identitytoolkit|securetoken|firebasedatabase\.app/, (r) => r.abort());
    await ctxAnd.routeWebSocket(/firebaseio\.com|firebasedatabase\.app/, (ws) => ws.close());
    const off = await ctxAnd.newPage();
    const emuHits = [];
    off.on('request', (r) => { if (/127\.0\.0\.1:(9000|9099)/.test(r.url())) emuHits.push(r.url()); });
    off.on('websocket', (w) => { if (/127\.0\.0\.1:9000/.test(w.url())) emuHits.push(w.url()); });
    await off.goto('http://localhost:8000/');
    await off.waitForTimeout(3000);
    check('emulator flag is off by default (no emulator traffic without ?emulator=1)', emuHits.length === 0, emuHits.join(' '));
    await ctxAnd.close();

    await browser.close();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
