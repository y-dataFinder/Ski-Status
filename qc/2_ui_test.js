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

// Google sign-in through the auth emulator's stand-in account page.
async function googleSignIn(page) {
    const [popup] = await Promise.all([page.waitForEvent('popup', { timeout: 10000 }), page.click('#google-btn')]);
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
    // 10. In-app browser + iPhone hint + install button + ?emulator flag off by default
    // =====================================================================
    const ctxI = await browser.newContext({ ...PHONE,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0' });
    const i = await ctxI.newPage();
    await i.goto(APP);
    await i.click('#me-card');
    check('in-app browser: Google disabled, "Open in Safari or Chrome to sign in with Google"',
        await i.$eval('#google-btn', (e) => e.disabled) && (await i.textContent('#auth-message')) === 'Open in Safari or Chrome to sign in with Google.');
    check('in-app browser: no Add to Home Screen hint', await i.$eval('#ios-hint', (e) => e.hidden));
    await shot(i, '8_in_app_browser.png');
    await ctxI.close();

    const ctxS = await browser.newContext({ ...PHONE,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
    const s = await ctxS.newPage();
    await s.goto(APP);
    await s.waitForSelector('.column .user-card');
    check('iPhone Safari: Add to Home Screen hint shown', (await s.textContent('#ios-hint')).includes('Share') && await s.$eval('#ios-hint', (e) => !e.hidden));
    check('iPhone Safari: Google sign-in enabled, no message', await (async () => {
        await s.click('#me-card'); const d = await s.$eval('#google-btn', (e) => !e.disabled) && (await s.textContent('#auth-message')) === ''; await s.click('#auth-cancel-btn'); return d; })());
    check('tap targets >= 44px (hint visible)', (await smallTapTargets(s)).length === 0, (await smallTapTargets(s)).join('; '));
    await shot(s, '10_iphone_hint.png');
    await s.click('#ios-hint-close');
    await s.reload();
    await s.waitForSelector('.column .user-card');
    check('hint stays dismissed after reload', await s.$eval('#ios-hint', (e) => e.hidden));
    await ctxS.close();

    // Android install button: fire a synthetic beforeinstallprompt
    const ctxAnd = await browser.newContext(PHONE);
    const an = await ctxAnd.newPage();
    await an.goto(APP);
    await an.waitForSelector('#me-card');
    check('Install button hidden by default', await an.$eval('#install-btn', (e) => e.hidden));
    await an.evaluate(() => {
        const e = new Event('beforeinstallprompt', { cancelable: true });
        e.prompt = () => { window.__prompted = true; };
        e.userChoice = Promise.resolve({ outcome: 'accepted' });
        window.dispatchEvent(e);
    });
    check('Install button appears on beforeinstallprompt', await an.$eval('#install-btn', (e) => !e.hidden));
    await an.click('#install-btn');
    check('Install button calls prompt() then hides', await an.evaluate(() => window.__prompted === true) && await an.$eval('#install-btn', (e) => e.hidden));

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
