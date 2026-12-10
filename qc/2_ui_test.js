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
const { chromium } = require('playwright');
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
    page.on('console', (m) => { if (m.type() === 'error') sink.push(m.text()); });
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
    try { localStorage.setItem('skistatus.onboard', JSON.stringify({ exited: true })); } catch (e) { /* opaque origin */ }
});

// Google sign-in through the auth emulator's stand-in account page.
async function googleSignIn(page, button = '#google-btn', existingEmail = null) {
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
    const today = denverDate(REAL);
    const yesterday = denverDate(new Date(REAL.getTime() - 86400000));
    const tomorrow = denverDate(new Date(denverInstant(today, 12, 0).getTime() + 86400000));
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
    check('footer note says statuses clear daily', (await page.textContent('.reset-notice')) === '*Statuses clear daily*');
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
    check('own row pinned at top, NOT SET, with the three status buttons right under it', (await page.textContent('#me-card')).replace(/\s+/g, ' ').trim() === 'Ben M.NOT SET'
        && (await page.$$eval('#me-controls .status-btn', (b) => b.filter((x) => x.getClientRects().length).map((x) => x.textContent.trim()).join())) === 'Skiing,Working,Later');
    check('the name sheet was shown exactly once, at first sign-in', await page.$eval('#name-modal', (m) => !m.classList.contains('active')));
    check('own row is the first thing above the board', await page.evaluate(() =>
        document.getElementById('me-card').getBoundingClientRect().bottom <= document.querySelector('.column .user-card').getBoundingClientRect().top));

    // =====================================================================
    // 4. One-tap status, backcountry toggle, ghost time, wheels (12:07 in Jackson)
    // =====================================================================
    await setClock(page, NOON07);
    const cdp = await ctx.newCDPSession(page);
    const shot2x = async (name) => {
        if (!SHOTS) return;
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(SHOTS, name) });
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        await page.waitForTimeout(300);
    };
    const myStatus = () => dbGet(`statuses/${uid}`);
    const dbSettles = async (test) => { for (let i = 0; i < 40; i++) { const v = await myStatus(); if (v && test(v)) return v; await page.waitForTimeout(100); } return myStatus(); };
    const noSheet = () => page.$$eval('.modal', (m) => m.every((x) => !x.classList.contains('active')));
    check('no <input type=time> anywhere', (await page.$$('input[type=time]')).length === 0);
    check('status buttons are big (>= 60px tall, three across)', await page.$$eval('#me-controls .status-btn', (b) => b.every((x) => x.getBoundingClientRect().height >= 60 && x.getBoundingClientRect().width >= 100)
        && new Set(b.map((x) => Math.round(x.getBoundingClientRect().top))).size === 1));
    check('wheels hidden, no ghost time, no backcountry toggle before a status is set', await page.$eval('#later-picker', (e) => e.hidden) && !(await page.$('#ghost-time')) && !(await page.$('#bc-toggle')));

    await page.click('.status-btn[data-status=skiing]');
    await page.waitForSelector('#me-card .status-indicator.skiing');
    let st = await dbSettles((v) => v.status === 'skiing');
    check('ONE tap on Skiing saves it (no sheet, no Save button)', st.status === 'skiing' && st.name === 'Ben M.' && st.date === today && st.backcountry === false
        && typeof st.updatedAt === 'number' && Object.keys(st).length === 5 && await noSheet() && !(await page.$('#save-status-btn')), JSON.stringify(st));
    check('the tapped button shows as selected', await page.$eval('.status-btn[data-status=skiing]', (b) => b.classList.contains('selected') && b.getAttribute('aria-pressed') === 'true'));
    check('no ghost time on Skiing', !(await page.$('#ghost-time')));

    // A. backcountry: a small toggle of its own on the row, off whenever a status is set
    const bc = () => page.$eval('#bc-toggle', (b) => { const r = b.getBoundingClientRect(), g = document.querySelector('.quick-status').getBoundingClientRect(), n = document.querySelector('#me-card .user-name').getBoundingClientRect();
        return { on: b.getAttribute('aria-pressed') === 'true', inRow: !!b.closest('#me-card'), awayFromButtons: r.bottom <= g.top, afterName: r.left >= n.right - 1, w: r.width, h: r.height,
            small: parseFloat(getComputedStyle(b).fontSize) <= 16, ring: getComputedStyle(b.querySelector('.bc-ring')).borderTopColor }; });
    let b0 = await bc();
    check('backcountry toggle: small, on your own row beside the name, apart from the status buttons, off by default', !b0.on && b0.inRow && b0.awayFromButtons && b0.afterName && b0.small && b0.w >= 44 && b0.h >= 44, JSON.stringify(b0));
    check('backcountry is not among the status buttons or a checkbox any more', !(await page.$('#backcountry-checkbox')) && (await page.$$('#me-controls .status-btn')).length === 3);
    await page.click('#bc-toggle');
    st = await dbSettles((v) => v.backcountry === true);
    b0 = await bc();
    check('tapping the toggle saves backcountry on (orange ring), status unchanged', st.backcountry === true && st.status === 'skiing' && b0.on && b0.ring === 'rgb(255, 153, 0)'
        && await page.$eval('#me-card .status-indicator', (d) => d.classList.contains('backcountry')), JSON.stringify([st, b0]));
    await page.click('.status-btn[data-status=working]');
    st = await dbSettles((v) => v.status === 'working');
    check('setting a status puts backcountry back to OFF (not remembered)', st.status === 'working' && st.backcountry === false && !(await bc()).on, JSON.stringify(st));
    check('nothing about backcountry is kept on the device', await page.evaluate(() => Object.keys(localStorage).every((k) => !/backcountry|bc/i.test(k))));
    check('no ghost time on Working', !(await page.$('#ghost-time')));

    // B. Later: saved at once with no time; a faded "@ 12:15" is offered
    await page.click('.status-btn[data-status=later]');
    await page.waitForSelector('#ghost-time');
    st = await dbSettles((v) => v.status === 'later');
    await page.waitForTimeout(300);
    const ghost = await page.$eval('#ghost-time', (g) => ({ time: g.dataset.time, text: g.querySelector('.flap').getAttribute('aria-label'), opacity: Number(getComputedStyle(g).opacity),
        h: g.getBoundingClientRect().height, w: g.getBoundingClientRect().width, afterLater: g.previousElementSibling.getAttribute('aria-label') }));
    check('tapping Later saves "later" immediately with NO time', st.status === 'later' && !('laterTime' in st) && Object.keys(st).length === 5, JSON.stringify(st));
    check('a faded "@ 12:15" appears next to LATER (next quarter hour in Jackson)', ghost.time === '12:15' && ghost.text === '@ 12:15' && ghost.opacity < 0.5 && ghost.afterLater === 'LATER', JSON.stringify(ghost));
    check('ghost is a >= 44px tap target; wheels still closed', ghost.h >= 44 && ghost.w >= 44 && await page.$eval('#later-picker', (e) => e.hidden), JSON.stringify(ghost));
    check('ghost never shows on other people\'s rows (Zoe is Later with no time)', (await page.$$('.column .ghost, .column .time-btn')).length === 0);
    check('own row with ghost fits: no horizontal overflow', await page.evaluate(() => document.documentElement.scrollWidth <= 390));
    await shot2x('16_ghost_time.png');
    await page.waitForTimeout(600);
    check('ghost ignored: still nothing saved beyond Later', !('laterTime' in (await myStatus())));
    await page.click('#ghost-time');
    await page.waitForSelector('#time-adjust');
    st = await dbSettles((v) => v.laterTime === '12:15');
    check('tapping the ghost accepts it: saved laterTime 12:15, shown solid as LATER 12:15', st.laterTime === '12:15' && st.status === 'later' && !(await page.$('#ghost-time'))
        && await page.$eval('#time-adjust', (t) => getComputedStyle(t).opacity === '1' && t.querySelector('.flap').getAttribute('aria-label') === 'LATER 12:15'), JSON.stringify(st));
    check('wheels do not open by themselves', await page.$eval('#later-picker', (e) => e.hidden));

    // Tapping the accepted time opens the wheels; the first few times they nudge to show they scroll
    await page.click('#time-adjust');
    const hinting = () => page.$$eval('.wheel', (w) => w.map((x) => x.classList.contains('hint')));
    const hintMoving = () => page.$eval('#wheel-hour .selected', (e) => getComputedStyle(e).animationName);
    check('tapping the saved time opens the scroll wheels', await page.$eval('#later-picker', (e) => !e.hidden));
    check('first open: both wheels play the scroll hint (600ms, minute wheel staggered)', (await hinting()).join() === 'true,true' && (await hintMoving()) === 'wheel-hint'
        && await page.$eval('#wheel-hour .selected', (e) => getComputedStyle(e).animationDuration === '0.6s' && getComputedStyle(e).animationDelay === '0s')
        && await page.$eval('#wheel-minute .selected', (e) => getComputedStyle(e).animationDelay === '0.12s'));
    await page.waitForTimeout(1100);
    const tp = () => page.$eval('#time-picker', (e) => e.dataset.value);
    st = await myStatus();
    check('after the hint: it has stopped, value unchanged (12:15), nothing saved by it', (await hinting()).join() === 'false,false' && (await tp()) === '12:15' && st.laterTime === '12:15'
        && await page.$eval('#wheel-hour', (w) => w.scrollTop === 6 * w.querySelector('.wheel-item').offsetHeight) && !(await page.isChecked('#no-time-checkbox')), JSON.stringify(st));
    await page.click('#time-adjust');
    check('tapping the time again closes the wheels', await page.$eval('#later-picker', (e) => e.hidden));
    await page.click('#time-adjust');
    check('second open: hint plays again', (await hinting()).join() === 'true,true');
    { const b = await page.locator('#wheel-hour').boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.wheel(0, 1); }
    await page.waitForTimeout(50);
    check('hint stops immediately when the wheel is touched/scrolled', (await hinting()).join() === 'false,false');
    await page.waitForTimeout(700);
    check('a 1px nudge snapped back: still 12:15', (await tp()) === '12:15' && (await myStatus()).laterTime === '12:15');
    await page.click('#time-adjust'); await page.click('#time-adjust');
    check('third open: hint plays', (await hinting()).join() === 'true,true');
    await page.waitForTimeout(1000);
    await page.click('#time-adjust'); await page.click('#time-adjust');
    check('fourth open: no hint any more (count kept in localStorage)', (await hinting()).join() === 'false,false' && await page.evaluate(() => localStorage.getItem('skistatus.wheelHint') === '3'));
    check('opened on the saved time with the time on', (await tp()) === '12:15' && !(await page.isChecked('#no-time-checkbox')));
    await page.check('#no-time-checkbox');
    st = await dbSettles((v) => !('laterTime' in v));
    check('ticking No set time removes the saved time', !('laterTime' in st) && st.status === 'later', JSON.stringify(st));

    // ---- scroll wheels
    const wheelInfo = (id) => page.$eval(id, (w) => ({
        role: w.getAttribute('role'), tab: w.tabIndex, label: w.getAttribute('aria-label'),
        options: [...w.querySelectorAll('[role=option]')].map((o) => o.textContent),
        selected: [...w.querySelectorAll('[aria-selected=true]')].map((o) => o.textContent).join(','),
        active: (document.getElementById(w.getAttribute('aria-activedescendant')) || {}).textContent,
        scrollTop: w.scrollTop, height: w.clientHeight, row: w.querySelector('.wheel-item').offsetHeight,
        snap: getComputedStyle(w).scrollSnapType, width: w.getBoundingClientRect().width,
        fadedOpacity: getComputedStyle(w.querySelector('.wheel-item:not(.selected)')).opacity,
        centred: (() => { const r = w.getBoundingClientRect(), c = w.querySelector('.selected').getBoundingClientRect(); return Math.abs((r.top + r.bottom) / 2 - (c.top + c.bottom) / 2) <= 1; })(),
    }));
    let hw = await wheelInfo('#wheel-hour'), mw = await wheelInfo('#wheel-minute');
    check('no arrow buttons left; two wheels instead', (await page.$$('.tp-btn')).length === 0 && (await page.$$('.wheel')).length === 2);
    check('hour wheel lists 06-18, minute wheel 00/15/30/45', hw.options.join() === '06,07,08,09,10,11,12,13,14,15,16,17,18' && mw.options.join() === '00,15,30,45');
    check('wheels are focusable listboxes with labels and an active option', hw.role === 'listbox' && mw.role === 'listbox' && hw.tab === 0 && mw.tab === 0
        && /Hour/.test(hw.label) && /Minute/.test(mw.label) && hw.selected === '12' && hw.active === '12' && mw.selected === '15' && mw.active === '15', JSON.stringify([hw, mw]));
    check('wheels use CSS scroll-snap and show 3 rows', hw.snap.startsWith('y') && hw.height === 3 * hw.row && mw.height === 3 * mw.row, `${hw.snap} ${hw.height} ${hw.row}`);
    check('opened already positioned on 12:15 (no animation), centre row centred', hw.scrollTop === 6 * hw.row && mw.scrollTop === 1 * mw.row && hw.centred && mw.centred, `${hw.scrollTop} ${mw.scrollTop}`);
    check('centre row is full-strength flap tiles, rows above/below faded', Number(hw.fadedOpacity) < 0.5
        && await page.$eval('#wheel-hour .selected', (e) => getComputedStyle(e).opacity === '1' && e.querySelectorAll('.flap-char').length === 2));
    check('wheel rows are >= 44px tall and wide', hw.row >= 44 && hw.width >= 44 && mw.width >= 44);
    const dimmed = () => page.$eval('#time-picker', (e) => e.classList.contains('disabled') && getComputedStyle(e).pointerEvents !== 'none' && Number(getComputedStyle(e).opacity) < 0.5);
    check('with No set time ticked the wheels are dimmed but still usable', await dimmed());

    // Wait for the wheels to settle on a value (the app commits on scroll end).
    const settles = (v) => page.waitForFunction((want) => document.getElementById('time-picker').dataset.value === want, v, { timeout: 5000 }).then(() => true, () => false);
    const centre = async (id) => { const b = await page.locator(id).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
    // Mouse wheel / trackpad: scroll by a number of rows.
    const spin = async (id, rows) => { const c = await centre(id); await page.mouse.move(c.x, c.y); await page.mouse.wheel(0, rows * hw.row); };
    // Finger drag on a touch screen (Chromium's synthetic touch scroll): positive rows = later values.
    const drag = async (id, rows) => { const c = await centre(id); await cdp.send('Input.synthesizeScrollGesture', { x: c.x, y: c.y, yDistance: -rows * hw.row, gestureSourceType: 'touch', speed: 300 }); };

    await spin('#wheel-hour', 1);
    check('mouse wheel: hour scrolls one row and settles on 13', await settles('13:15'), await tp());
    check('one scroll gesture turns the time on (No set time unticked, wheels not dimmed)', !(await page.isChecked('#no-time-checkbox')) && !(await dimmed()));
    await spin('#wheel-minute', 1);
    check('mouse wheel: minute scrolls to 30 -> 13:30', await settles('13:30'), await tp());
    hw = await wheelInfo('#wheel-hour');
    check('after settling the wheel rests exactly on a row, highlighted and announced', hw.scrollTop === 7 * hw.row && hw.selected === '13' && hw.active === '13' && hw.centred, JSON.stringify(hw.scrollTop));

    await page.check('#no-time-checkbox');
    check('ticking No set time again keeps the wheel positions and dims them', (await tp()) === '13:30' && (await wheelInfo('#wheel-hour')).scrollTop === 7 * hw.row && await dimmed());
    await drag('#wheel-minute', 1);
    check('touch drag while dimmed: wheel still scrolls (30 -> 45) and the time comes back on', await settles('13:45') && !(await page.isChecked('#no-time-checkbox')), await tp());
    await drag('#wheel-hour', -3);
    check('touch drag: hour back three rows (13 -> 10)', await settles('10:45'), await tp());

    await spin('#wheel-hour', 30);
    check('non-looping: scrolling past the end stops at 18', await settles('18:45'), await tp());
    check('max is 18:45', (await tp()) === '18:45');
    await spin('#wheel-hour', -30);
    await spin('#wheel-minute', -30);
    check('non-looping: scrolling past the start stops at 06:00', await settles('06:00'), await tp());

    await page.focus('#wheel-hour');
    await page.keyboard.press('End');
    check('keyboard: End -> 18', await settles('18:00'), await tp());
    await page.keyboard.press('Home');
    check('keyboard: Home -> 06', await settles('06:00'), await tp());
    for (let k = 0; k < 8; k++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    check('keyboard: ArrowDown x8, ArrowUp -> 13', await settles('13:00'), await tp());
    await page.keyboard.press('Home'); await page.keyboard.press('ArrowUp');
    check('keyboard: ArrowUp at the first row stays on 06', await settles('06:00'), await tp());
    for (let k = 0; k < 7; k++) await page.keyboard.press('ArrowDown');
    await page.focus('#wheel-minute');
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
    check('keyboard: minute ArrowDown x2 -> 13:30', await settles('13:30'), await tp());
    await page.waitForTimeout(600);
    check('keyboard move ends exactly on the row', (await wheelInfo('#wheel-minute')).scrollTop === 2 * hw.row && (await wheelInfo('#wheel-hour')).scrollTop === 7 * hw.row);

    await page.click('#wheel-minute-45');
    check('tapping the faded row below brings it to the centre (-> 13:45)', await settles('13:45'), await tp());
    await page.waitForTimeout(600);
    await page.click('#wheel-minute-30');
    check('tapping the faded row above brings it back (-> 13:30)', await settles('13:30'), await tp());
    await page.waitForTimeout(600);
    await page.check('#no-time-checkbox');
    await page.click('#wheel-hour-13');
    check('a gesture that ends on the same row still turns the time on', !(await page.isChecked('#no-time-checkbox')) && (await tp()) === '13:30');
    await page.waitForTimeout(400);
    check('picker shows 24h digits as tiles (13:30)', (await tp()) === '13:30'
        && (await page.$eval('#wheel-hour .selected', (e) => e.textContent)) === '13' && (await page.$eval('#wheel-minute .selected', (e) => e.textContent)) === '30');
    await page.waitForTimeout(500);
    await shot2x('9_wheel_picker.png');
    check('wheels kept their place through the screenshot', (await wheelInfo('#wheel-hour')).scrollTop === 7 * hw.row && (await tp()) === '13:30');
    check('tap targets >= 44px (own row, status buttons, wheels open)', (await smallTapTargets(page)).length === 0, (await smallTapTargets(page)).join('; '));
    check('own row + buttons + wheels fit the 844px viewport above the fold, no sideways scroll', await page.evaluate(() =>
        document.getElementById('later-picker').getBoundingClientRect().bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth));
    await shot(page, '3_wheels_inline.png');
    st = await dbSettles((v) => v.laterTime === '13:30');
    check('wheel changes save themselves once the wheel settles (13:30), right shape',
        st && st.name === 'Ben M.' && st.status === 'later' && st.laterTime === '13:30' && st.backcountry === false
        && st.date === today && typeof st.updatedAt === 'number' && Object.keys(st).length === 6, JSON.stringify(st));
    check('own row shows LATER 13:30', await page.$eval('#me-card .flap', (e) => e.getAttribute('aria-label') === 'LATER 13:30'));
    await page.click('#bc-toggle');
    st = await dbSettles((v) => v.backcountry === true);
    check('backcountry toggle keeps the time (changing gear is not setting a status)', st.backcountry === true && st.laterTime === '13:30', JSON.stringify(st));
    check('own row is not duplicated in the board list', !(await boardNames(page)).includes('Ben M.'));
    await page.click('#time-adjust');
    await shot(page, '4_signed_in_board.png');
    await shot2x('15_one_tap_row.png');

    // No set time, then the ghost is offered again by tapping Later
    await page.click('#time-adjust');
    await page.check('#no-time-checkbox');
    st = await dbSettles((v) => !('laterTime' in v));
    check('time is optional: later saved with no laterTime (backcountry kept)', st.status === 'later' && !('laterTime' in st) && st.backcountry === true, JSON.stringify(st));
    check('own row, Later with no time: no time and no ghost shown', !(await page.$('#me-card .flap')) && !(await page.$('#ghost-time')) && (await page.textContent('#me-card .user-name')) === 'Ben M.'
        && await page.$eval('#me-card', (c) => c.querySelector('.status-indicator.later') !== null));
    await shot(page, '5_later_no_time_blank.png');
    await page.click('.status-btn[data-status=later]');
    await page.waitForSelector('#ghost-time');
    check('tapping Later again (no time set) offers the ghost time again and closes the wheels', await page.$eval('#later-picker', (e) => e.hidden) && !('laterTime' in (await myStatus())));
    // the suggestion follows Jackson's clock and stays inside 06:00-18:45
    const ghostAt = async (hh, mm) => { await setClock(page, new Date(denverInstant(today, hh, mm).getTime() + 30000)); return page.$eval('#ghost-time', (g) => g.dataset.time); };
    check('ghost clamps up to 06:00 (03:00 in Jackson)', (await ghostAt(3, 0)) === '06:00');
    check('ghost clamps down to 18:45 (20:10 in Jackson)', (await ghostAt(20, 10)) === '18:45');
    check('on the quarter hour the ghost is the next one (12:15 -> 12:30)', (await ghostAt(12, 15)) === '12:30', await ghostAt(12, 15));
    await setClock(page, NOON07);

    // Skiing
    await page.click('.status-btn[data-status=skiing]');
    await page.waitForSelector('#me-card .status-indicator.skiing');
    const skiing = await dbSettles((v) => v.status === 'skiing');
    check('switching to skiing drops laterTime and backcountry, ghost gone', skiing.status === 'skiing' && !('laterTime' in skiing) && skiing.backcountry === false && !(await page.$('#ghost-time')), JSON.stringify(skiing));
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
        (await page.textContent('#me-card .user-name')) === 'Benny' && await page.isVisible('.status-btn[data-status=skiing]') && await noSheet()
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

    // Wheel hint is skipped under prefers-reduced-motion
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => localStorage.removeItem('skistatus.wheelHint'));
    await page.reload();
    await page.waitForSelector('#me-card .user-name');
    await page.click('.status-btn[data-status=later]');
    await page.click('#ghost-time');
    await page.click('#time-adjust');
    await page.waitForTimeout(100);
    check('prefers-reduced-motion: wheels open with no hint animation', await page.$eval('#later-picker', (e) => !e.hidden)
        && (await page.$$eval('.wheel', (w) => w.some((x) => x.classList.contains('hint')))) === false
        && await page.$eval('#wheel-hour .selected', (e) => getComputedStyle(e).animationName === 'none') && await page.evaluate(() => localStorage.getItem('skistatus.wheelHint') === null));
    await page.emulateMedia({ reducedMotion: null });
    await page.waitForTimeout(600);
    await page.evaluate(() => localStorage.removeItem('skistatus.board'));
    await page.reload();
    await page.waitForSelector('#me-card .user-name');
    await page.waitForSelector('.column .user-card');
    // the kept copy reappears once live data has arrived (the clock is moved only after that)
    await page.waitForFunction(() => localStorage.getItem('skistatus.board') !== null);
    check('after a reload a Later status keeps its saved time and shows no ghost', !!(await page.$('#time-adjust')) && !(await page.$('#ghost-time')));

    // Just after midnight in Jackson
    await setClock(page, denverInstant(tomorrow, 0, 0));
    await page.waitForFunction(() => document.querySelectorAll('.column .user-card').length === 0 && document.getElementById('board-message').textContent !== 'Loading...', null, { timeout: 10000 }).catch(() => {});
    check('Jackson date rollover: board empties without a reload', (await page.textContent('#board-message')) === 'No one has posted today.', await page.textContent('#board-message') + '|' + await page.textContent('#me-card'));
    check('own row resets to NOT SET after rollover, no button selected, no ghost', (await page.textContent('#me-card')).includes('NOT SET')
        && (await page.$$('.status-btn.selected')).length === 0 && !(await page.$('#ghost-time')) && !(await page.$('#time-adjust')));
    await setClock(page, new Date());

    // Sign out: only through settings, and only after a confirmation
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
    const signOutCalls = appSource.split('\n').filter((line) => /signOut\(/.test(line));
    check('app code calls signOut in exactly one place: the confirm button', signOutCalls.length === 1 && signOutCalls[0].includes("$('sign-out-confirm-btn')"), signOutCalls.join(' | '));
    check('app code never deletes the account or changes persistence away from local', !/deleteUser|browserSessionPersistence|inMemoryPersistence/.test(appSource) && /setPersistence\(auth, browserLocalPersistence\)/.test(appSource));
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-modal.active');
    await page.waitForTimeout(400);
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
    await sk.click('.status-btn[data-status=working]');
    await sk.waitForSelector('#me-card .status-indicator.working');
    await sk.waitForTimeout(500);
    const skUid = await dbGet('names/skewed');
    check('device clock 2 days fast: status is stamped with the real Jackson date', (await dbGet(`statuses/${skUid}/date`)) === denverDate(new Date()), await dbGet(`statuses/${skUid}/date`));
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
            progress: document.getElementById('ob-progress').getAttribute('aria-label') || document.getElementById('ob-progress').textContent,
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
    const newPage = async (options, init) => {
        const c = await browser.newContext(options);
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

    // ---- 10a. iPhone Safari, not installed (small iPhone 375x667)
    {
        const { c, pg, errs } = await newPage({ ...SMALL, userAgent: UA_IPHONE });
        await pg.waitForSelector('#onboard:not([hidden])');
        let k = await card(pg);
        check('iPhone Safari first visit: install flow takes over the whole screen before the board', k.open && k.covers && k.step === 'ios-share');
        check('step 1 is one command: TAP SHARE, with the Share icon drawn', k.title === 'TAP SHARE' && await pg.$eval('#ob-visual', (v) => v.querySelectorAll('svg').length === 1));
        check('progress indicator: Step 1 of 6 (flap text + segments)', k.progress === 'Step 1 of 6' && await pg.$eval('#ob-progress', (p) => p.querySelector('.flap').getAttribute('aria-label') === '1 OF 6' && p.querySelectorAll('.ob-seg').length === 6 && p.querySelectorAll('.ob-seg.on').length === 1), k.progress);
        check('animated arrow points to the bottom toolbar on iPhone', k.arrow === 'ob-arrow bottom' && k.arrowAnim === 'ob-bounce' && /bottom/.test(k.sub), `${k.arrow} ${k.arrowAnim}`);
        check('"Already installed? Open SKISTATUS from your home screen." on the first card', k.note.includes('Already installed? Open SKISTATUS from your home screen.'));
        check('cannot tell if Share was tapped, so the button is "I DID IT"', k.primary === 'I DID IT' && !k.primaryDisabled);
        check('sign-in is not offered in the browser tab', !k.googleOffered);
        check('only exit is a quiet "Just look at the board"', k.exit === 'Just look at the board' && !k.back
            && await pg.$eval('#ob-exit', (e) => getComputedStyle(e).color === 'rgb(136, 136, 136)' && parseFloat(getComputedStyle(e).fontSize) <= 16));
        check('primary button is large and at the bottom (thumb reach)', k.primaryHeight >= 60 && k.primaryBottom < 110, `${k.primaryHeight} ${k.primaryBottom}`);
        check('fits a small iPhone (375x667) without scrolling: step 1', k.fits);
        check('tap targets >= 44px in the flow', (await obTargets(pg)).length === 0, (await obTargets(pg)).join());
        await pg.evaluate(() => document.fonts.ready);
        await pg.click('#ob-primary');
        k = await card(pg);
        check('step 2: TAP ADD TO HOME SCREEN with a drawn menu row', k.step === 'ios-add' && k.title === 'TAP ADD TO HOME SCREEN' && k.progress === 'Step 2 of 6'
            && await pg.$eval('.ob-menu-row.on', (r) => r.textContent === 'Add to Home Screen' && !!r.querySelector('svg')) && k.primary === 'I DID IT' && k.back && !k.arrow);
        check('fits 375x667: step 2', k.fits);
        await pg.reload();
        await pg.waitForSelector('#onboard:not([hidden])');
        k = await card(pg);
        check('resumable: after leaving and coming back it reopens on step 2, not step 1', k.step === 'ios-add' && k.saved.step === 1);
        await pg.click('#ob-primary');
        k = await card(pg);
        check('step 3: TAP ADD, then open SKISTATUS from your home screen', k.step === 'ios-open' && k.title === 'TAP ADD' && k.sub === 'Then open SKISTATUS from your home screen.' && k.progress === 'Step 3 of 6');
        check('step 3 has no Continue: the app opening is what finishes install', k.primary === null && !k.googleOffered && /sign in inside the app/.test(k.note));
        check('fits 375x667: step 3', k.fits);
        check('tap targets >= 44px (step 3, with Back)', (await obTargets(pg)).length === 0, (await obTargets(pg)).join());
        await pg.click('#ob-back');
        check('Back returns to step 2', (await card(pg)).step === 'ios-add');
        await pg.click('#ob-primary');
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
    // ---- same path at 390x844, screenshots
    {
        const { c, pg } = await newPage({ ...PHONE2X, userAgent: UA_IPHONE });
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        check('fits 390x844: step 1', (await card(pg)).fits);
        await shot(pg, '10_onboard_ios_step1.png');
        await pg.click('#ob-primary');
        check('fits 390x844: step 2', (await card(pg)).fits);
        await shot(pg, '11_onboard_ios_step2.png');
        await pg.click('#ob-primary');
        check('fits 390x844: step 3', (await card(pg)).fits);
        await shot(pg, '11b_onboard_ios_step3.png');
        await c.close();
    }
    {
        const { c, pg } = await newPage({ ...SMALL, userAgent: UA_IPHONE, reducedMotion: 'reduce' });
        await pg.waitForSelector('#onboard:not([hidden])');
        const k = await card(pg);
        check('prefers-reduced-motion: arrow is shown but not animated', k.arrow === 'ob-arrow bottom' && k.arrowAnim === 'none', k.arrowAnim);
        await c.close();
    }
    {
        const { c, pg } = await newPage({ viewport: { width: 820, height: 1180 }, deviceScaleFactor: 1, hasTouch: true, userAgent: UA_IPAD });
        await pg.waitForSelector('#onboard:not([hidden])');
        const k = await card(pg);
        check('iPad: arrow points to the top toolbar', k.step === 'ios-share' && k.arrow === 'ob-arrow top' && /top/.test(k.sub)
            && await pg.$eval('#ob-arrow', (a) => a.getBoundingClientRect().top < 60 && a.getBoundingClientRect().right > innerWidth - 80));
        await c.close();
    }

    // ---- 10b. iPhone, in-app browser / another browser -> "Open this in Safari"
    for (const [what, ua] of [['in-app browser (Instagram)', UA_INSTAGRAM], ['Chrome on iPhone', UA_CHROME_IOS]]) {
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
        check('Android first visit: INSTALL SKISTATUS takes over; button waits for Chrome ("CHECKING...", disabled)', k.open && k.covers && k.step === 'android-install' && k.title === 'INSTALL SKISTATUS' && k.primary === 'CHECKING...' && k.primaryDisabled && k.progress === 'Step 1 of 4');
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

    // ---- 10e. Installed app (standalone): sign in -> name -> first status -> done
    {
        // Detected through display-mode here, because with navigator.standalone the Firebase
        // SDK switches to its iOS home-screen sign-in path, which the auth emulator's
        // stand-in Google page cannot complete (see the next block).
        const { c, pg, errs } = await newPage({ ...PHONE2X, userAgent: UA_IPHONE }, viaDisplayMode);
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.evaluate(() => document.fonts.ready);
        let k = await card(pg);
        check('installed app picks up where Safari left off: "INSTALLED." "Now sign in." (Step 4 of 6)', k.step === 'signin' && k.title === 'INSTALLED.' && k.sub === 'Now sign in.' && k.progress === 'Step 4 of 6' && k.primary === 'CONTINUE WITH GOOGLE');
        check('installed app: no install steps, no "How to install" link, quiet exit only', !(await pg.isVisible('#how-install-btn')) && k.exit === 'Just look at the board' && !k.back && k.fits);
        await shot(pg, '14b_onboard_app_signin.png');
        await googleSignIn(pg, '#ob-primary');
        await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'name');
        k = await card(pg);
        check('after Google sign-in: PICK YOUR BOARD NAME (Step 5 of 6), inside the flow, no separate sheet', k.title === 'PICK YOUR BOARD NAME' && k.progress === 'Step 5 of 6' && k.primary === 'CONTINUE'
            && !(await pg.$eval('#name-modal', (m) => m.classList.contains('active'))) && (await pg.inputValue('#ob-name-input')).length > 0);
        check('name input >= 16px text and >= 44px tall', await pg.$eval('#ob-name-input', (i) => parseFloat(getComputedStyle(i).fontSize) >= 16 && i.getBoundingClientRect().height >= 44));
        await pg.fill('#ob-name-input', '...');
        await pg.click('#ob-primary');
        check('name step is gated: a bad name does not advance', (await card(pg)).step === 'name' && /letters, numbers/.test((await card(pg)).message));
        await pg.fill('#ob-name-input', 'marko');
        await pg.click('#ob-primary');
        await pg.waitForFunction(() => /taken/.test(document.getElementById('ob-message').textContent));
        check('name step: taken name does not advance', (await card(pg)).step === 'name');
        await pg.reload();
        await pg.waitForSelector('#onboard:not([hidden])');
        await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'name');
        check('resumable in the app: reopening returns to the name step, still signed in', true);
        await pg.fill('#ob-name-input', 'Newbie');
        await pg.keyboard.press('Enter');
        await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'status');
        k = await card(pg);
        check('then SET YOUR FIRST STATUS (Step 6 of 6) with the three statuses', k.title === 'SET YOUR FIRST STATUS' && k.progress === 'Step 6 of 6' && k.primary === null
            && (await pg.$$eval('#ob-visual .status-btn', (b) => b.map((x) => x.textContent.trim()).join())) === 'Skiing,Working,Skiing Later' && k.fits && (await obTargets(pg)).length === 0);
        await shot(pg, '14c_onboard_app_status.png');
        await pg.click('#ob-visual .status-btn[data-ob-status=later]');
        await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'done');
        k = await card(pg);
        check('first status is one tap inside the flow (no sheet)', await pg.$$eval('.modal', (m) => m.every((x) => !x.classList.contains('active'))));
        check('ends on "YOU\'RE ON THE BOARD" with your own row shown', k.title === "YOU'RE ON THE BOARD" && k.primary === 'SEE THE BOARD' && k.exit === null
            && (await pg.textContent('#ob-visual .user-name')) === 'Newbie' && await pg.$eval('#ob-visual .status-indicator', (d) => d.classList.contains('later')));
        await shot(pg, '14d_onboard_app_done.png');
        await pg.click('#ob-primary');
        k = await card(pg);
        check('SEE THE BOARD lands on the board with your row pinned and the time suggestion waiting', !k.open && k.saved.done === true && (await pg.textContent('#me-card .user-name')) === 'Newbie' && !!(await pg.$('#ghost-time')));
        await pg.reload();
        await pg.waitForSelector('#me-card .user-name');
        check('finished flow is remembered: not shown again', !(await card(pg)).open);
        // someone already set up (signed in, named) with no record of the flow: don't walk them through it
        await pg.evaluate(() => localStorage.removeItem('skistatus.onboard'));
        await pg.reload();
        await pg.waitForSelector('#me-card .user-name');
        await pg.waitForTimeout(500);
        k = await card(pg);
        check('already set-up person opening the app: no flow, marked done', !k.open && k.saved.done === true);
        check('installed app flow: no console errors', errs.length === 0, errs.join(' | '));
        await c.close();
    }
    {
        // iPhone home-screen app as Safari reports it. Sign-in itself cannot be finished here
        // (emulator limitation), so this only checks the hand-off card and that the tap
        // opens Google's window.
        const { c, pg } = await newPage({ ...PHONE2X, userAgent: UA_IPHONE }, viaNavigatorStandalone);
        await pg.waitForSelector('#onboard:not([hidden])');
        const k = await card(pg);
        check('iPhone home-screen app (navigator.standalone): "INSTALLED." "Now sign in." (Step 4 of 6)', k.step === 'signin' && k.title === 'INSTALLED.' && k.progress === 'Step 4 of 6');
        const [opened] = await Promise.all([c.waitForEvent('page', { timeout: 10000 }).catch(() => null), pg.click('#ob-primary')]);
        check('iPhone home-screen app: CONTINUE WITH GOOGLE opens the sign-in window', !!opened && /auth\/handler/.test(opened.url()), opened && opened.url());
        await c.close();
    }
    {
        const { c, pg } = await newPage({ ...PHONE2X, userAgent: UA_ANDROID }, viaDisplayMode);
        await pg.waitForSelector('#onboard:not([hidden])');
        let k = await card(pg);
        check('installed on Android (display-mode: standalone): "INSTALLED." "Now sign in." (Step 2 of 4)', k.step === 'signin' && k.title === 'INSTALLED.' && k.progress === 'Step 2 of 4');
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
        const c = await browser.newContext(PHONE);
        await skipIntro(c);
        const pg = await c.newPage();
        const errs = [];
        watchConsole(pg, errs);
        let nameSheetSeen = false;
        await pg.exposeFunction('__nameSheet', () => { nameSheetSeen = true; });
        await pg.addInitScript(() => addEventListener('DOMContentLoaded', () => new MutationObserver(() => {
            if (document.getElementById('name-modal').classList.contains('active')) window.__nameSheet();
        }).observe(document.getElementById('name-modal'), { attributes: true })));
        await pg.goto(APP);
        await pg.waitForSelector('#me-card');
        await pg.click('#me-card');
        await googleSignIn(pg, '#google-btn', bennyEmail);
        await pg.waitForSelector('#me-card .user-name');
        await pg.waitForTimeout(800);
        check('second device, same account: name already there, the name sheet never appears', (await pg.textContent('#me-card .user-name')) === 'Benny' && !nameSheetSeen);
        await pg.click('.status-btn[data-status=skiing]');
        await pg.waitForSelector('#me-card .status-indicator.skiing');
        await pg.waitForTimeout(600);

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
        check('database unreachable: still signed in, own row and one-tap buttons shown, no sign-in prompt', /^Benny/.test(painted.me) && await pg.isVisible('.status-btn[data-status=working]')
            && await pg.$eval('#me-card .status-indicator', (d) => d.classList.contains('skiing')) && await pg.$$eval('.modal', (m) => m.every((x) => !x.classList.contains('active'))));
        await pg.click('.status-btn[data-status=working]');
        check('one tap while the database is unreachable shows on the row straight away', await pg.$eval('#me-card .status-indicator', (d) => d.classList.contains('working')));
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
            && (await pg.textContent('#me-card')).includes('NOT SET'));
        await c.unrouteAll({ behavior: 'ignoreErrors' });
        await pg.reload();
        await pg.waitForSelector('.column .user-card');

        // Fully offline launch: shell and Firebase SDK come from the service worker
        await pg.evaluate(() => navigator.serviceWorker.ready);
        await pg.reload();
        await pg.waitForSelector('.column .user-card');
        check('page is controlled by the service worker', await pg.evaluate(() => !!navigator.serviceWorker.controller));
        await c.setOffline(true);
        await pg.reload().catch(() => {});
        const offlineOk = await pg.waitForSelector('.column .user-card', { timeout: 8000 }).then(() => true, () => false);
        check('no connection at all: the app still opens with the board and own row (shell + SDK from the service worker)', offlineOk
            && (await boardNames(pg)).includes('Marko') && /^Benny/.test(await pg.textContent('#me-card').catch(() => '')));
        if (offlineOk) {
            const t0 = Date.now();
            await pg.click('.status-btn[data-status=later]');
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
