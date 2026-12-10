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
async function googleSignIn(page, button = '#google-btn') {
    const [popup] = await Promise.all([page.waitForEvent('popup', { timeout: 10000 }), page.click(button)]);
    await popup.waitForLoadState();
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
    check('SW cached the app shell and nothing off-origin', sw.keys.length === 1 && sw.cached.length >= 9 && sw.cached.every((u) => u.startsWith('http://localhost:8000/')), sw.cached.join(' '));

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
    check('own row pinned at top with TAP TO SET', (await page.textContent('#me-card')).replace(/\s+/g, ' ').trim() === 'Ben M.TAP TO SET');
    check('own row is the first thing above the board', await page.evaluate(() =>
        document.getElementById('me-card').getBoundingClientRect().bottom <= document.querySelector('.column .user-card').getBoundingClientRect().top));

    // =====================================================================
    // 4. Status sheet + 24h picker (clock moved to 12:07 in Jackson)
    // =====================================================================
    await setClock(page, NOON07);
    await page.click('#me-card');
    await page.waitForSelector('#status-modal.active');
    check('one tap on own row opens the picker', true);
    check('no <input type=time> anywhere', (await page.$$('input[type=time]')).length === 0);
    check('time picker hidden until Skiing Later is chosen', await page.$eval('#later-picker', (e) => e.hidden));
    await page.click('.status-btn[data-status=later]');
    check('Skiing Later reveals the picker', await page.$eval('#later-picker', (e) => !e.hidden));
    const tp = () => page.$eval('#time-picker', (e) => e.dataset.value);
    check('default = next quarter hour in Jackson (12:07 -> 12:15)', (await tp()) === '12:15', await tp());
    check('No set time is checked by default', await page.isChecked('#no-time-checkbox'));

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
    const cdp = await ctx.newCDPSession(page);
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
    if (SHOTS) {
        // 2x screenshot of the sheet for review
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(SHOTS, '9_wheel_picker.png') });
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        await page.waitForTimeout(300);
        check('wheels kept their place through the screenshot', (await wheelInfo('#wheel-hour')).scrollTop === 7 * hw.row && (await tp()) === '13:30');
    }
    check('tap targets >= 44px (status sheet)', (await smallTapTargets(page)).length === 0, (await smallTapTargets(page)).join('; '));
    check('status sheet fits the 844px viewport', await page.$eval('#status-modal .modal-content', (el) => el.scrollHeight <= el.clientHeight + 1 && el.getBoundingClientRect().top >= 0));
    await shot(page, '3_status_sheet_later_picker.png');
    await page.check('#backcountry-checkbox');
    await page.click('#save-status-btn');
    await page.waitForSelector('#me-card .flap');
    check('own row shows LATER 13:30', await page.$eval('#me-card .flap', (e) => e.getAttribute('aria-label') === 'LATER 13:30'));
    await page.waitForTimeout(500);
    const saved = await dbGet(`statuses/${uid}`);
    check('saved status has the right shape',
        saved && saved.name === 'Ben M.' && saved.status === 'later' && saved.laterTime === '13:30' && saved.backcountry === true
        && saved.date === today && typeof saved.updatedAt === 'number' && Object.keys(saved).length === 6, JSON.stringify(saved));
    check('own row is not duplicated in the board list', !(await boardNames(page)).includes('Ben M.'));
    await shot(page, '4_signed_in_board.png');

    // Reopen: values are prefilled; switch to "No set time"
    await page.click('#me-card');
    await page.waitForSelector('#status-modal.active');
    check('reopening positions the wheels on the saved time, time on', (await page.$eval('#wheel-hour', (w) => w.scrollTop / w.querySelector('.wheel-item').offsetHeight)) === 7
        && (await page.$eval('#wheel-minute', (w) => w.scrollTop / w.querySelector('.wheel-item').offsetHeight)) === 2 && !(await page.isChecked('#no-time-checkbox')));
    check('reopening prefills later / 13:30 / backcountry', (await tp()) === '13:30'
        && await page.$eval('.status-btn[data-status=later]', (e) => e.classList.contains('selected'))
        && await page.isChecked('#backcountry-checkbox'));
    await page.check('#no-time-checkbox');
    await page.click('#save-status-btn');
    await page.waitForFunction(() => !document.querySelector('#me-card .flap'));
    await page.waitForTimeout(500);
    const noTime = await dbGet(`statuses/${uid}`);
    check('time is optional: later saved with no laterTime', noTime.status === 'later' && !('laterTime' in noTime), JSON.stringify(noTime));
    check('own row, Skiing Later with no time: right side blank', await page.$eval('#me-card', (c) =>
        c.children.length === 2 && c.textContent === 'Ben M.' && c.querySelector('.status-indicator.later') !== null));
    await shot(page, '5_later_no_time_blank.png');

    // Skiing
    await page.click('#me-card');
    await page.click('.status-btn[data-status=skiing]');
    check('picker hides again for Skiing', await page.$eval('#later-picker', (e) => e.hidden));
    await page.click('#save-status-btn');
    await page.waitForSelector('#me-card .status-indicator.skiing');
    await page.waitForTimeout(500);
    const skiing = await dbGet(`statuses/${uid}`);
    check('switching to skiing drops laterTime', skiing.status === 'skiing' && !('laterTime' in skiing), JSON.stringify(skiing));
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
    await page.click('#change-name-btn');
    await page.waitForSelector('#name-modal.active');
    check('change-name sheet prefilled with current name', (await page.inputValue('#name-input')) === 'Ben M.');
    await page.fill('#name-input', 'Benny');
    await page.click('#name-save-btn');
    await page.waitForSelector('#name-modal', { state: 'hidden' });
    check('old name key released', (await dbGet('names/ben m,')) === null);
    check('new name key reserved', (await dbGet('names/benny')) === uid);
    check('today\'s status carries the new name', (await dbGet(`statuses/${uid}/name`)) === 'Benny');
    check('own row shows new name', (await page.textContent('#me-card .user-name')) === 'Benny');
    await page.click('#change-name-btn');
    await page.fill('#name-input', 'BENNY');
    await page.click('#name-save-btn');
    await page.waitForSelector('#name-modal', { state: 'hidden' });
    await page.waitForTimeout(300);
    check('case-only rename works and status follows', (await dbGet(`statuses/${uid}/name`)) === 'BENNY' && (await dbGet('names/benny')) === uid);
    await page.click('#change-name-btn');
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
    await page.waitForFunction(() => document.getElementById('me-card') && /PROFILE/.test(document.getElementById('me-card').textContent));
    check('profile read denied: says so instead of a blank space', (await page.textContent('#me-card')) === "CAN'T LOAD YOUR PROFILE - TAP TO RETRY"
        && await page.$eval('#name-modal', (e) => !e.classList.contains('active')));
    check('profile read denied: board still shown, sign out still available', (await boardNames(page)).includes('Marko') && await page.isVisible('#sign-out-btn'));
    await shot(page, '6_profile_error.png');
    await setRules(RULES);
    await page.click('#me-card');
    await page.waitForSelector('#me-card .user-name');
    check('tap to retry recovers once the profile is readable', (await page.textContent('#me-card .user-name')) === 'Benny');
    errors.length = 0;

    // Just after midnight in Jackson
    await setClock(page, denverInstant(tomorrow, 0, 0));
    await page.waitForFunction(() => document.querySelectorAll('.column .user-card').length === 0);
    check('Jackson date rollover: board empties without a reload', (await page.textContent('#board-message')) === 'No one has posted today.');
    check('own row resets to TAP TO SET after rollover', (await page.textContent('#me-card')).includes('TAP TO SET'));
    await page.click('#me-card');
    await page.click('.status-btn[data-status=later]');
    check('default time clamps up to 06:00 (00:00 in Jackson)', (await tp()) === '06:00', await tp());
    await page.click('#cancel-btn');
    await setClock(page, denverInstant(today, 20, 10));
    await page.click('#me-card');
    check('reopened sheet shows saved status (skiing), not stale picks', await page.$eval('.status-btn[data-status=skiing]', (e) => e.classList.contains('selected')));
    await page.click('.status-btn[data-status=later]');
    check('default time clamps down to 18:45 (20:10 in Jackson)', (await tp()) === '18:45', await tp());
    await page.click('#cancel-btn');
    await setClock(page, denverInstant(today, 12, 15));
    await page.click('#me-card');
    await page.click('.status-btn[data-status=later]');
    check('on the quarter hour, default is the next one (12:15 -> 12:30)', (await tp()) === '12:30', await tp());
    await page.click('#cancel-btn');

    // Sign out
    await page.click('#sign-out-btn');
    await page.waitForFunction(() => document.getElementById('me-card') && document.getElementById('me-card').textContent === 'SIGN IN TO POST');
    check('sign out returns to SIGN IN TO POST', true);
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
    await sk.click('#me-card');
    await sk.click('.status-btn[data-status=working]');
    await sk.click('#save-status-btn');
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
        await shot(pg, '15_onboard_app_signin.png');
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
        await shot(pg, '16_onboard_app_status.png');
        await pg.click('#ob-visual .status-btn[data-ob-status=later]');
        await pg.waitForSelector('#status-modal.active');
        await pg.waitForTimeout(400);   // slide-up animation
        check('tapping a status opens the status sheet on top, already on that status', await pg.$eval('.status-btn[data-status=later]', (b) => b.classList.contains('selected'))
            && await pg.evaluate(() => { const b = document.getElementById('save-status-btn').getBoundingClientRect(); return (document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) || {}).id === 'save-status-btn'; }));
        await pg.click('#save-status-btn');
        await pg.waitForFunction(() => document.getElementById('onboard').dataset.step === 'done');
        k = await card(pg);
        check('ends on "YOU\'RE ON THE BOARD" with your own row shown', k.title === "YOU'RE ON THE BOARD" && k.primary === 'SEE THE BOARD' && k.exit === null
            && (await pg.textContent('#ob-visual .user-name')) === 'Newbie' && await pg.$eval('#ob-visual .status-indicator', (d) => d.classList.contains('later')));
        await shot(pg, '17_onboard_app_done.png');
        await pg.click('#ob-primary');
        k = await card(pg);
        check('SEE THE BOARD lands on the board with your row pinned', !k.open && k.saved.done === true && (await pg.textContent('#me-card .user-name')) === 'Newbie');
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
