// UI QC: drives the app in headless Chromium (Playwright) against the local emulators.
// Never touches the live project: every page load uses ?emulator=1.
//
//   npx firebase-tools emulators:start --only auth,database --project demo-skistatus
//   python3 -m http.server 8000 --bind 127.0.0.1
//   node qc/2_ui_test.js [screenshot-dir]        (needs: npm i playwright, somewhere on NODE_PATH)
//
const { chromium } = require('playwright');
const path = require('path');

const PROJECT = 'demo-skistatus';
const NS = `${PROJECT}-default-rtdb`;
const AUTH = 'http://127.0.0.1:9099';
const DB = 'http://127.0.0.1:9000';
const APP = 'http://localhost:8000/?emulator=1';
const SHOTS = process.argv[2] || null;
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true };

let passed = 0, failed = 0;
function check(label, ok, detail = '') {
    if (ok) { passed++; console.log(`PASS  ${label}`); }
    else { failed++; console.log(`FAIL  ${label} ${detail}`); }
}

const denverDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver' }).format(d);
const ownerPut = (p, body) => fetch(`${DB}/${p}.json?ns=${NS}`, {
    method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: JSON.stringify(body) });
const dbGet = async (p) => (await fetch(`${DB}/${p}.json?ns=${NS}`, { headers: { Authorization: 'Bearer owner' } })).json();
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }); };

async function latestSignInLink(email) {
    const { oobCodes } = await (await fetch(`${AUTH}/emulator/v1/projects/${PROJECT}/oobCodes`)).json();
    const mine = oobCodes.filter((c) => c.email === email && c.requestType === 'EMAIL_SIGNIN');
    return mine[mine.length - 1].oobLink;
}

// Console errors we care about. (Chromium logs failed font fetches etc. as errors too.)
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

(async () => {
    const NOW = new Date('2026-12-10T19:07:00Z');           // 12:07 in Jackson (MST)
    const today = denverDate(NOW);
    const yesterday = denverDate(new Date(NOW.getTime() - 86400000));

    // ---- seed (owner token bypasses rules; emulator only)
    await ownerPut('', null);
    await fetch(`${AUTH}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
    const ts = NOW.getTime() - 5 * 60000;
    await ownerPut('', {
        names: { marko: 'seed1', 'wolfgang von trapp-x': 'seed2', alice: 'seed3', ghost: 'seed4' },
        statuses: {
            seed1: { name: 'Marko', status: 'skiing', backcountry: true, date: today, updatedAt: ts },
            seed2: { name: 'Wolfgang von Trapp-X', status: 'later', laterTime: '13:30', backcountry: false, date: today, updatedAt: ts },
            seed3: { name: 'Alice', status: 'working', backcountry: false, date: today, updatedAt: ts },
            seed4: { name: 'Ghost', status: 'skiing', backcountry: false, date: yesterday, updatedAt: ts - 86400000 },
        },
    });

    const browser = await chromium.launch();

    // =====================================================================
    // 1. Signed out, phone viewport
    // =====================================================================
    const ctx = await browser.newContext(PHONE);
    const page = await ctx.newPage();
    const errors = [];
    watchConsole(page, errors);
    await page.clock.setFixedTime(NOW);
    await page.goto(APP);
    await page.waitForSelector('.column .user-card');
    await page.waitForSelector('#me-card');

    const names = await page.$$eval('.column .user-name', (els) => els.map((e) => e.textContent));
    check('board renders today\'s 3 statuses, alphabetical', JSON.stringify(names) === JSON.stringify(['Alice', 'Marko', 'Wolfgang von Trapp-X']), JSON.stringify(names));
    check('status dated yesterday is hidden', !names.includes('Ghost'));
    check('LATER 13:30 shown in split-flap tiles', await page.$eval('.column .flap', (e) => e.getAttribute('aria-label') === 'LATER 13:30' && e.querySelectorAll('.flap-char').length === 11));
    check('backcountry ring on Marko', await page.$$eval('.column .user-card', (c) => c[1].querySelector('.status-indicator').className.includes('skiing backcountry')));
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
        return { scope: reg.scope, state: reg.active && reg.active.state, cached: await (await caches.open('skistatus-shell-v1')).keys().then((k) => k.map((r) => r.url)) };
    });
    check('service worker registered with scope ./', sw.scope === 'http://localhost:8000/' && !!sw.state, JSON.stringify(sw.scope));
    check('SW cached the app shell and nothing off-origin', sw.cached.length >= 9 && sw.cached.every((u) => u.startsWith('http://localhost:8000/')), sw.cached.join(' '));

    check('tap targets >= 44px (signed out)', (await smallTapTargets(page)).length === 0, (await smallTapTargets(page)).join('; '));
    await shot(page, '1_signed_out_390x844.png');
    check('no console errors on signed-out load', errors.length === 0, errors.join(' | '));

    // =====================================================================
    // 2. Email magic link, same device
    // =====================================================================
    await page.click('#me-card');
    await page.waitForSelector('#auth-modal.active');
    await page.waitForTimeout(400);   // let the slide-up animation finish
    check('sign-in sheet is a bottom sheet on a phone', await page.$eval('#auth-modal .modal-content', (el) => {
        const r = el.getBoundingClientRect(); return Math.round(r.bottom) === innerHeight && Math.round(r.width) === innerWidth; }));
    check('inputs are >= 16px (no iOS zoom on focus)', await page.$$eval('input[type=text], input[type=email]', (els) => els.every((e) => parseFloat(getComputedStyle(e).fontSize) >= 16)));
    check('tap targets >= 44px (sign-in sheet)', (await smallTapTargets(page)).length === 0, (await smallTapTargets(page)).join('; '));
    await shot(page, '2_sign_in_sheet.png');
    await page.fill('#email-input', 'ben@example.com');
    await page.click('#email-btn');
    await page.waitForFunction(() => document.getElementById('auth-message').textContent.startsWith('Link sent'));
    check('email link sent; email remembered in localStorage', await page.evaluate(() => localStorage.getItem('skistatus.emailForSignIn') === 'ben@example.com'));
    const link = await latestSignInLink('ben@example.com');
    check('link continues to this page', decodeURIComponent(link).includes('continueUrl=http://localhost:8000/?emulator=1') || link.includes(encodeURIComponent('http://localhost:8000/?emulator=1')), link);

    await page.goto(link);
    await page.waitForSelector('#name-modal.active');
    check('email link signs in and asks for a board name', true);
    check('one-time code removed from the address bar', page.url() === APP, page.url());
    check('remembered email cleared after sign-in', await page.evaluate(() => localStorage.getItem('skistatus.emailForSignIn') === null));

    // =====================================================================
    // 3. Board name: validation + uniqueness
    // =====================================================================
    await page.fill('#name-input', 'Bad<Name>');
    await page.click('#name-save-btn');
    check('invalid characters rejected', (await page.textContent('#name-message')).includes('letters, numbers'));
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
    check('name reserved under lowercased key', (await dbGet('names/ben m,')) === uid);
    check('profile written', JSON.stringify(await dbGet(`profiles/${uid}`)) === JSON.stringify({ name: 'Ben M.', nameKey: 'ben m,' }));
    await page.waitForFunction(() => document.querySelector('#me-card .user-name'));
    check('own row pinned at top with TAP TO SET', (await page.textContent('#me-card')).replace(/\s+/g, ' ').trim() === 'Ben M.TAP TO SET');
    check('own row is the first thing above the board', await page.evaluate(() =>
        document.getElementById('me-card').getBoundingClientRect().bottom <= document.querySelector('.column .user-card').getBoundingClientRect().top));

    // =====================================================================
    // 4. Status sheet + 24h picker
    // =====================================================================
    await page.click('#me-card');
    await page.waitForSelector('#status-modal.active');
    check('one tap on own row opens the picker', true);
    check('no <input type=time> anywhere', (await page.$$('input[type=time]')).length === 0);
    check('time picker hidden until Skiing Later is chosen', await page.$eval('#later-picker', (e) => e.hidden));
    await page.click('.status-btn[data-status=later]');
    check('Skiing Later reveals the picker', await page.$eval('#later-picker', (e) => !e.hidden));
    const tp = () => page.$eval('#time-picker', (e) => e.dataset.value);
    check('default = next quarter hour in Jackson (12:07 -> 12:15)', (await tp()) === '12:15', await tp());
    await page.click('[data-step=hour-up]');
    await page.click('[data-step=minute-up]');
    check('steppers: hour up, minute up -> 13:30', (await tp()) === '13:30', await tp());
    for (let i = 0; i < 6; i++) await page.click('[data-step=hour-up]');
    check('hour wraps 18 -> 06', (await tp()) === '06:30', await tp());
    await page.click('[data-step=hour-down]');
    check('hour wraps 06 -> 18', (await tp()) === '18:30', await tp());
    await page.click('[data-step=minute-up]'); await page.click('[data-step=minute-up]');
    check('minutes step 00/15/30/45 and wrap', (await tp()) === '18:00', await tp());
    await page.click('[data-step=minute-down]');
    check('max is 18:45', (await tp()) === '18:45', await tp());
    for (let i = 0; i < 5; i++) await page.click('[data-step=hour-down]');
    await page.click('[data-step=minute-down]');
    check('picker shows 24h digits as tiles (13:30)', (await tp()) === '13:30'
        && (await page.$eval('#tp-hour', (e) => e.textContent)) === '13' && (await page.$eval('#tp-minute', (e) => e.textContent)) === '30');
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
    check('own row is not duplicated in the board list', !(await page.$$eval('.column .user-name', (els) => els.map((e) => e.textContent))).includes('Ben M.'));
    await shot(page, '4_signed_in_board.png');

    // Reopen: values are prefilled; switch to "No set time"
    await page.click('#me-card');
    await page.waitForSelector('#status-modal.active');
    check('reopening prefills later / 13:30 / backcountry', (await tp()) === '13:30'
        && await page.$eval('.status-btn[data-status=later]', (e) => e.classList.contains('selected'))
        && await page.isChecked('#backcountry-checkbox'));
    await page.check('#no-time-checkbox');
    await page.click('#save-status-btn');
    await page.waitForFunction(() => !document.querySelector('#me-card .flap'));
    await page.waitForTimeout(500);
    const noTime = await dbGet(`statuses/${uid}`);
    check('time is optional: later saved with no laterTime', noTime.status === 'later' && !('laterTime' in noTime), JSON.stringify(noTime));

    // Skiing
    await page.click('#me-card');
    await page.click('.status-btn[data-status=skiing]');
    check('picker hides again for Skiing', await page.$eval('#later-picker', (e) => e.hidden));
    await page.click('#save-status-btn');
    await page.waitForSelector('#me-card .status-indicator.skiing');
    await page.waitForTimeout(500);
    const skiing = await dbGet(`statuses/${uid}`);
    check('switching to skiing drops laterTime', skiing.status === 'skiing' && !('laterTime' in skiing), JSON.stringify(skiing));

    // =====================================================================
    // 5. Rules as seen from the real client (signed in as Ben)
    // =====================================================================
    const clientWrites = await page.evaluate(async (args) => {
        const { getApp } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js');
        const { getDatabase, ref, set, serverTimestamp } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js');
        const db = getDatabase(getApp());
        const attempt = (p, v) => set(ref(db, p), v).then(() => 'ok', (e) => e.code || String(e));
        const base = { name: 'Ben M.', status: 'later', backcountry: false, date: args.today, updatedAt: serverTimestamp() };
        return {
            other: await attempt('statuses/seed1', { ...base, name: 'Marko', status: 'working' }),
            badTime: await attempt(`statuses/${args.uid}`, { ...base, laterTime: '25:99' }),
            stealName: await attempt('names/marko', args.uid),
            own: await attempt(`statuses/${args.uid}`, { ...base, status: 'skiing' }),
        };
    }, { uid, today });
    check('client: writing another uid\'s status denied', clientWrites.other === 'PERMISSION_DENIED', clientWrites.other);
    check('client: bad laterTime denied', clientWrites.badTime === 'PERMISSION_DENIED', clientWrites.badTime);
    check('client: taking someone else\'s name denied', clientWrites.stealName === 'PERMISSION_DENIED', clientWrites.stealName);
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

    // =====================================================================
    // 7. Session survives a reload; date rollover empties the board
    // =====================================================================
    await page.reload();
    await page.waitForSelector('#me-card .user-name');
    check('still signed in after reload', (await page.textContent('#me-card .user-name')) === 'Benny');
    check('no console errors through the signed-in flow', errors.length === 0, errors.join(' | '));

    // Move the clock to just after midnight in Jackson and bring the tab back to the foreground.
    await page.clock.setFixedTime(new Date('2026-12-11T07:00:30Z'));     // 00:00:30 MST on the 11th
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => document.querySelectorAll('.column .user-card').length === 0);
    check('Jackson date rollover: board empties without a reload', (await page.textContent('#board-message')) === 'No one has posted today.');
    check('own row resets to TAP TO SET after rollover', (await page.textContent('#me-card')).includes('TAP TO SET'));
    await page.click('#me-card');
    await page.click('.status-btn[data-status=later]');
    check('default time clamps up to 06:00 (00:00 in Jackson)', (await tp()) === '06:00', await tp());
    await page.click('#cancel-btn');
    await page.clock.setFixedTime(new Date('2026-12-11T03:10:00Z'));     // 20:10 MST on the 10th
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.click('#me-card');
    await page.click('.status-btn[data-status=later]');
    check('default time clamps down to 18:45 (20:10 in Jackson)', (await tp()) === '18:45', await tp());
    await page.click('#cancel-btn');
    await page.clock.setFixedTime(new Date('2026-12-10T19:15:00Z'));     // exactly 12:15
    await page.click('#me-card');
    await page.click('.status-btn[data-status=working]');
    await page.click('.status-btn[data-status=later]');
    await page.click('#cancel-btn');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.click('#me-card');
    check('reopened sheet shows saved status (skiing), not stale picks', await page.$eval('.status-btn[data-status=skiing]', (e) => e.classList.contains('selected')));
    await page.click('.status-btn[data-status=later]');
    check('on the quarter hour, default is the next one (12:15 -> 12:30)', (await tp()) === '12:30', await tp());
    await page.click('#cancel-btn');

    // Sign out
    await page.click('#sign-out-btn');
    await page.waitForFunction(() => document.getElementById('me-card') && document.getElementById('me-card').textContent === 'SIGN IN TO POST');
    check('sign out returns to SIGN IN TO POST', true);
    check('signed-out viewer now sees Benny in the list', (await page.$$eval('.column .user-name', (els) => els.map((e) => e.textContent))).includes('Benny'));
    await ctx.close();

    // =====================================================================
    // 8. Viewer in another timezone still gets Jackson's date
    // =====================================================================
    const tokyo = await browser.newContext({ ...PHONE, timezoneId: 'Asia/Tokyo' });
    const tpage = await tokyo.newPage();
    await tpage.clock.setFixedTime(NOW);                     // already Dec 11 in Tokyo
    await tpage.goto(APP);
    await tpage.waitForSelector('.column .user-card');
    const tnames = await tpage.$$eval('.column .user-name', (els) => els.map((e) => e.textContent));
    check('Tokyo viewer (already tomorrow there) sees Jackson\'s today', tnames.includes('Marko') && !tnames.includes('Ghost'), JSON.stringify(tnames));
    await tokyo.close();

    // =====================================================================
    // 9. Email link opened on a different device -> asks for the email
    // =====================================================================
    const ctxA = await browser.newContext(PHONE);
    const a = await ctxA.newPage();
    await a.goto(APP);
    await a.click('#me-card');
    await a.fill('#email-input', 'friend@example.com');
    await a.click('#email-btn');
    await a.waitForFunction(() => document.getElementById('auth-message').textContent.startsWith('Link sent'));
    const link2 = await latestSignInLink('friend@example.com');
    await ctxA.close();

    const ctxB = await browser.newContext(PHONE);            // fresh storage = "another device"
    const b = await ctxB.newPage();
    await b.goto(link2);
    await b.waitForSelector('#auth-modal.active');
    check('other device: prompted to confirm email', (await b.textContent('label[for=email-input]')).includes('Confirm your email')
        && await b.$eval('#google-btn', (e) => e.hidden));
    await b.fill('#email-input', 'wrong@example.com');
    await b.click('#email-btn');
    await b.waitForFunction(() => document.getElementById('auth-message').textContent.includes("isn't the email"));
    check('other device: wrong email rejected, can retry', true);
    await b.fill('#email-input', 'friend@example.com');
    await b.click('#email-btn');
    await b.waitForSelector('#name-modal.active');
    check('other device: correct email completes sign-in', true);
    // a used link must fail gracefully
    const ctxC = await browser.newContext(PHONE);
    const c = await ctxC.newPage();
    await c.goto(link2);
    await c.waitForSelector('#auth-modal.active');
    await c.fill('#email-input', 'friend@example.com');
    await c.click('#email-btn');
    await c.waitForFunction(() => /expired|already used/.test(document.getElementById('auth-message').textContent));
    check('already-used link: clear message, back to normal sign-in', await c.$eval('#google-btn', (e) => !e.hidden));
    await ctxC.close();
    await ctxB.close();

    // =====================================================================
    // 10. Google popup (auth emulator's fake Google account page)
    // =====================================================================
    const ctxG = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const g = await ctxG.newPage();
    const gErrors = [];
    watchConsole(g, gErrors);
    await g.goto(APP);
    await g.waitForSelector('#me-card');
    check('desktop: two-column board', await g.evaluate(() => getComputedStyle(document.querySelector('.board-columns')).gridTemplateColumns.split(' ').length === 2));
    check('desktop: sheet is a centred dialog, not a bottom sheet', await (async () => {
        await g.click('#me-card');
        return g.$eval('#auth-modal .modal-content', (el) => el.getBoundingClientRect().bottom < innerHeight - 20);
    })());
    try {
        const [popup] = await Promise.all([g.waitForEvent('popup', { timeout: 10000 }), g.click('#google-btn')]);
        await popup.waitForLoadState();
        await popup.click('text=Add new account', { timeout: 10000 });
        await popup.click('#autogen-button', { timeout: 10000 });
        await popup.click('#sign-in', { timeout: 10000 });
        await g.waitForSelector('#name-modal.active', { timeout: 15000 });
        check('Google signInWithPopup completes (emulator) and asks for a board name', true);
        check('board name prefilled from Google display name', (await g.inputValue('#name-input')).length > 0, await g.inputValue('#name-input'));
    } catch (e) {
        check('Google signInWithPopup completes (emulator)', false, e.message.split('\n')[0]);
    }
    await shot(g, '5_desktop_1280.png');
    check('no console errors on desktop Google flow', gErrors.length === 0, gErrors.join(' | '));
    await ctxG.close();

    // =====================================================================
    // 11. In-app browser + iPhone hint + ?emulator flag off by default
    // =====================================================================
    const ctxI = await browser.newContext({ ...PHONE,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0' });
    const i = await ctxI.newPage();
    await i.goto(APP);
    await i.click('#me-card');
    check('in-app browser: Google disabled, told to use email link or Safari/Chrome',
        await i.$eval('#google-btn', (e) => e.disabled) && /email link.*Safari or Chrome/.test(await i.textContent('#auth-message')));
    check('in-app browser: no Add to Home Screen hint', await i.$eval('#ios-hint', (e) => e.hidden));
    await ctxI.close();

    const ctxS = await browser.newContext({ ...PHONE,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
    const s = await ctxS.newPage();
    await s.goto(APP);
    await s.waitForSelector('.column .user-card');
    check('iPhone Safari: Add to Home Screen hint shown', (await s.textContent('#ios-hint')).includes('Share') && await s.$eval('#ios-hint', (e) => !e.hidden));
    check('iPhone Safari: Google sign-in enabled', await (async () => { await s.click('#me-card'); const d = await s.$eval('#google-btn', (e) => !e.disabled); await s.click('#auth-cancel-btn'); return d; })());
    check('tap targets >= 44px (hint visible)', (await smallTapTargets(s)).length === 0, (await smallTapTargets(s)).join('; '));
    await shot(s, '6_iphone_hint.png');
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

    // Emulator flag: without ?emulator=1 the app must target the real project (checked by
    // watching where requests go, with all Firebase traffic blocked so nothing is sent).
    const liveHosts = new Set();
    await ctxAnd.route(/firebaseio\.com|googleapis\.com\/identitytoolkit|securetoken|firebasedatabase\.app/, (r) => { liveHosts.add(new URL(r.request().url()).host); r.abort(); });
    const off = await ctxAnd.newPage();
    const emuHits = [];
    off.on('request', (r) => { if (/127\.0\.0\.1:(9000|9099)/.test(r.url())) emuHits.push(r.url()); });
    off.on('websocket', (w) => { if (/127\.0\.0\.1:9000/.test(w.url())) emuHits.push(w.url()); else liveHosts.add(new URL(w.url()).host); });
    await off.goto('http://localhost:8000/');
    await off.waitForTimeout(3000);
    check('emulator flag is off by default (no emulator traffic without ?emulator=1)', emuHits.length === 0, emuHits.join(' '));
    await ctxAnd.close();

    await browser.close();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
