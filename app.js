// SKISTATUS - who's skiing today.
// Static ES module, no build step. Firebase modular SDK is loaded straight from Google's CDN.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js';
import {
    getAuth, setPersistence, browserLocalPersistence, onAuthStateChanged, connectAuthEmulator,
    GoogleAuthProvider, signInWithPopup, signOut,
} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js';
import {
    getDatabase, connectDatabaseEmulator, ref, onValue, get, set, update, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// Web API keys are public identifiers, not secrets. Access is controlled by
// database.rules.json and the Authorized domains list in the Firebase console.
const firebaseConfig = {
    apiKey: "AIzaSyCZJ_y_9OQYJ948RumjvjNjgPu35m5CI4k",
    authDomain: "split-flapski.firebaseapp.com",
    databaseURL: "https://split-flapski-default-rtdb.firebaseio.com",
    projectId: "split-flapski",
    storageBucket: "split-flapski.firebasestorage.app",
    messagingSenderId: "906271890596",
    appId: "1:906271890596:web:e03bd304e97ff7c323da31"
};

// Local testing only: http://localhost:8000/?emulator=1 talks to the Firebase Local
// Emulator Suite instead of the live project. Ignored on any non-local host.
const IS_LOCAL_HOST = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const EMULATOR = IS_LOCAL_HOST && new URLSearchParams(location.search).get('emulator') === '1';
const EMULATOR_PROJECT = 'demo-skistatus';

const BOARD_TZ = 'America/Denver';          // "today" is Jackson's date, not the viewer's
const STATUSES = ['skiing', 'working', 'later'];
const HOUR_MIN = 6, HOUR_MAX = 18;          // Skiing Later picker range (24h)
const MINUTE_STEP = 15;
// Words of letters / digits / . ' - separated by single spaces (same pattern as the rules).
const NAME_RE = /^[A-Za-z0-9.'-]+( [A-Za-z0-9.'-]+)*$/;
const IOS_HINT_KEY = 'skistatus.iosHintDismissed';

// ---------------------------------------------------------------------------
// Firebase
// ---------------------------------------------------------------------------

const app = initializeApp(EMULATOR
    ? { apiKey: 'demo-key', authDomain: 'localhost', projectId: EMULATOR_PROJECT,
        databaseURL: `http://127.0.0.1:9000?ns=${EMULATOR_PROJECT}-default-rtdb` }
    : firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);
if (EMULATOR) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectDatabaseEmulator(db, '127.0.0.1', 9000);
}
// Stay signed in across visits (survives closing the tab / the installed app).
setPersistence(auth, browserLocalPersistence).catch(() => {});

// ---------------------------------------------------------------------------
// Environment detection
// ---------------------------------------------------------------------------

const UA = navigator.userAgent;
const IS_IOS = /iPhone|iPad|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_STANDALONE = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
// Embedded webviews (links opened inside Instagram, Facebook, etc). Google refuses to sign in there.
const IN_APP_BROWSER = /FBAN|FBAV|FB_IAB|Instagram|Line\/|Snapchat|LinkedInApp|GSA\/|; wv\)/.test(UA)
    || (/iPhone|iPad|iPod/.test(UA) && !/Safari\//.test(UA));
const IS_IOS_SAFARI = IS_IOS && !IN_APP_BROWSER && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(UA);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let user = null;            // Firebase auth user, or null
let authReady = false;      // has the first auth state arrived?
let profile = null;         // { name, nameKey } for the signed-in user
let profileLoaded = false;
let profileError = false;   // own profile could not be read
let statuses = {};          // everything under /statuses, keyed by uid
let statusesLoaded = false;
let names = {};             // everything under /names: nameKey -> uid
let namesLoaded = false;
let serverOffset = 0;       // server clock minus this device's clock, in ms
let boardError = '';
let lastRenderedDate = '';
let prevSignatures = new Map();   // uid -> status signature, so only changed rows flip
let unsubscribeProfile = null;

let selectedStatus = null;
let tpHour = HOUR_MIN;
let tpMinute = 0;

const $ = (id) => document.getElementById(id);
const meSlot = $('me-slot');
const boardMessage = $('board-message');
const column1 = $('column-1');
const column2 = $('column-2');

// ---------------------------------------------------------------------------
// Date / time helpers (always America/Denver, always the server's clock)
// ---------------------------------------------------------------------------

// A phone with the wrong date or time must not post into (or look at) the wrong day, so
// "now" is this device's clock corrected by the offset Firebase reports.
const serverNow = () => Date.now() + serverOffset;

const denverFormat = new Intl.DateTimeFormat('en-US', {
    timeZone: BOARD_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function denverParts(date = new Date(serverNow())) {
    const parts = {};
    for (const p of denverFormat.formatToParts(date)) parts[p.type] = p.value;
    return parts;
}

// "YYYY-MM-DD" in Jackson, whatever the viewer's own clock/timezone says.
function denverToday(date) {
    const p = denverParts(date);
    return `${p.year}-${p.month}-${p.day}`;
}

const pad2 = (n) => String(n).padStart(2, '0');

// Next quarter hour in Jackson, clamped to the picker's range.
function defaultLaterTime(date) {
    const p = denverParts(date);
    let total = Number(p.hour) * 60 + Number(p.minute);
    total = (Math.floor(total / MINUTE_STEP) + 1) * MINUTE_STEP;
    total = Math.min(Math.max(total, HOUR_MIN * 60), HOUR_MAX * 60 + (60 - MINUTE_STEP));
    return { hour: Math.floor(total / 60), minute: total % 60 };
}

function formatAgo(timestamp) {
    if (typeof timestamp !== 'number') return '';
    const mins = Math.floor((serverNow() - timestamp) / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return `${mins}m ago`;
    return `${Math.floor(mins / 60)}h ago`;
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

const cleanName = (raw) => String(raw || '').replace(/\s+/g, ' ').trim();
// Key under /names: lowercased so uniqueness is case-insensitive. "." is not allowed in
// Realtime Database keys, so it becomes "," (which is not allowed in names, so no clashes).
const nameKeyOf = (name) => name.toLowerCase().replace(/\./g, ',');

function suggestName() {
    const candidates = [profile && profile.name, localStorage.getItem('userName'),
        user && user.displayName && user.displayName.split(' ')[0]];
    for (const c of candidates) {
        const cleaned = cleanName(String(c || '').replace(/[^A-Za-z0-9 .'-]/g, '')).slice(0, 20).trim();
        if (cleaned) return cleaned;
    }
    return '';
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

// Split-flap text: one tile per character.
function flap(text, animate) {
    const el = document.createElement('span');
    el.className = animate ? 'flap flip' : 'flap';
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', text);
    [...text].forEach((ch, i) => {
        const tile = document.createElement('span');
        tile.className = ch === ' ' ? 'flap-char space' : 'flap-char';
        tile.textContent = ch === ' ' ? '' : ch;
        tile.setAttribute('aria-hidden', 'true');
        if (animate) tile.style.animationDelay = `${i * 35}ms`;
        el.appendChild(tile);
    });
    return el;
}

function indicator(entry) {
    const dot = document.createElement('span');
    dot.className = `status-indicator ${entry ? entry.status : 'none'}`;
    if (entry && entry.backcountry) dot.classList.add('backcountry');
    return dot;
}

const signatureOf = (entry) => `${entry.status}|${entry.laterTime || ''}|${entry.backcountry ? 1 : 0}`;

// The right-hand side of a row: "LATER 13:30" in flaps; nothing for Skiing Later with no
// time; otherwise how long ago it was set.
function statusDetail(uid, entry, signatures) {
    if (entry.status === 'later') {
        if (!entry.laterTime) return '';
        const changed = prevSignatures.get(uid) !== signatures.get(uid);
        return flap(`LATER ${entry.laterTime}`, changed);
    }
    const ago = document.createElement('span');
    ago.className = 'last-updated';
    ago.textContent = formatAgo(entry.updatedAt);
    return ago;
}

function userCard(uid, entry, signatures) {
    const card = document.createElement('div');
    card.className = 'user-card';
    const name = document.createElement('span');
    name.className = 'user-name';
    name.textContent = entry.name;
    card.append(indicator(entry), name, statusDetail(uid, entry, signatures));   // '' appends nothing visible
    return card;
}

function renderMe(mine, signatures) {
    meSlot.replaceChildren();
    if (!authReady) return;

    const card = document.createElement('button');
    card.type = 'button';
    card.id = 'me-card';
    card.className = 'user-card me-card';

    if (!user) {
        card.classList.add('cta');
        card.textContent = 'SIGN IN TO POST';
        card.addEventListener('click', openAuthSheet);
    } else if (profileError) {
        card.classList.add('cta', 'error');
        card.textContent = "CAN'T LOAD YOUR PROFILE - TAP TO RETRY";
        card.addEventListener('click', watchProfile);
    } else if (!profileLoaded) {
        return;
    } else if (!profile) {
        card.classList.add('cta');
        card.textContent = 'PICK A BOARD NAME';
        card.addEventListener('click', openNameSheet);
    } else {
        const name = document.createElement('span');
        name.className = 'user-name';
        name.textContent = profile.name;
        card.append(indicator(mine), name);
        if (mine) {
            card.append(statusDetail(user.uid, mine, signatures));
        } else {
            const hint = document.createElement('span');
            hint.className = 'me-hint';
            hint.textContent = 'TAP TO SET';
            card.append(hint);
        }
        card.setAttribute('aria-label', `${profile.name}: update your status`);
        card.addEventListener('click', openStatusSheet);
    }
    meSlot.appendChild(card);
}

function render() {
    const today = denverToday();
    lastRenderedDate = today;

    // Only statuses stamped with today's Jackson date are on the board. Nothing is ever
    // wiped: yesterday's entries just stop matching.
    // A row must also hold the reservation for the name it shows (/names), so two people
    // can never appear under the same name. The rules enforce this too.
    const todays = Object.entries(statuses).filter(([uid, s]) =>
        s && typeof s === 'object' && s.date === today && typeof s.name === 'string' && STATUSES.includes(s.status)
        && names[nameKeyOf(s.name)] === uid);
    const signatures = new Map(todays.map(([uid, s]) => [uid, signatureOf(s)]));

    const mineEntry = user ? todays.find(([uid]) => uid === user.uid) : null;
    const others = todays
        .filter(([uid]) => !user || uid !== user.uid)
        .sort((a, b) => a[1].name.localeCompare(b[1].name, 'en', { sensitivity: 'base' }));

    renderMe(mineEntry ? mineEntry[1] : null, signatures);

    column1.replaceChildren();
    column2.replaceChildren();
    const midpoint = Math.ceil(others.length / 2);
    others.forEach(([uid, entry], i) => {
        (i < midpoint ? column1 : column2).appendChild(userCard(uid, entry, signatures));
    });

    let message = '';
    if (boardError) message = boardError;
    else if (!statusesLoaded || !namesLoaded) message = 'Loading...';
    else if (todays.length === 0) message = 'No one has posted today.';
    boardMessage.textContent = message;
    boardMessage.hidden = !message;

    $('change-name-btn').hidden = !(user && profile);
    $('sign-out-btn').hidden = !user;

    prevSignatures = signatures;
}

// ---------------------------------------------------------------------------
// Sheets (modals)
// ---------------------------------------------------------------------------

const sheets = ['auth-modal', 'name-modal', 'status-modal'].map($);

function openSheet(el) {
    sheets.forEach((s) => s.classList.toggle('active', s === el));
}

function closeSheets() {
    sheets.forEach((s) => s.classList.remove('active'));
}

function setMessage(el, text, ok = false) {
    el.textContent = text || '';
    el.classList.toggle('ok', ok);
}

sheets.forEach((s) => s.addEventListener('click', (e) => { if (e.target === s) closeSheets(); }));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });

// ---------------------------------------------------------------------------
// Sign in
// ---------------------------------------------------------------------------

const authMessage = $('auth-message');
const googleBtn = $('google-btn');

function openAuthSheet() {
    // Google refuses to sign in inside embedded browsers (links opened in Instagram etc).
    setMessage(authMessage, IN_APP_BROWSER ? 'Open in Safari or Chrome to sign in with Google.' : '');
    googleBtn.disabled = IN_APP_BROWSER;
    openSheet($('auth-modal'));
}

googleBtn.addEventListener('click', () => {
    // Popup, not redirect: redirect sign-in breaks on Safari when the site (github.io) and
    // authDomain (firebaseapp.com) differ. The popup must open directly from this tap.
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    setMessage(authMessage, '');
    signInWithPopup(auth, provider).catch((err) => {
        const code = err && err.code;
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request'
            || code === 'auth/user-cancelled') return;
        if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment'
            || code === 'auth/web-storage-unsupported') {
            setMessage(authMessage, 'The sign-in popup was blocked. Allow popups for this site, or open it in Safari or Chrome.');
        } else if (code === 'auth/unauthorized-domain') {
            setMessage(authMessage, "This site isn't authorised for sign-in yet (Firebase console, Authorized domains).");
        } else if (code === 'auth/operation-not-allowed') {
            setMessage(authMessage, "Google sign-in isn't switched on yet (Firebase console).");
        } else if (code === 'auth/network-request-failed') {
            setMessage(authMessage, 'No connection. Try again.');
        } else {
            console.error('Google sign-in failed:', err);
            setMessage(authMessage, 'Sign-in failed. Try again.');
        }
    });
});

$('auth-cancel-btn').addEventListener('click', closeSheets);
$('sign-out-btn').addEventListener('click', () => signOut(auth));

// ---------------------------------------------------------------------------
// Board name
// ---------------------------------------------------------------------------

const nameInput = $('name-input');
const nameMessage = $('name-message');
const nameSaveBtn = $('name-save-btn');

function openNameSheet() {
    if (!user) return;
    nameInput.value = suggestName();
    setMessage(nameMessage, '');
    nameSaveBtn.disabled = false;
    openSheet($('name-modal'));
    nameInput.focus();
}

$('change-name-btn').addEventListener('click', openNameSheet);
$('name-cancel-btn').addEventListener('click', closeSheets);

$('name-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!user) return;
    const uid = user.uid;
    const name = cleanName(nameInput.value);
    if (name.length > 20 || !NAME_RE.test(name) || !/[A-Za-z0-9]/.test(name)) {
        setMessage(nameMessage, "1-20 characters: letters, numbers, spaces and . - ' only.");
        return;
    }
    const key = nameKeyOf(name);
    if (profile && profile.name === name) { closeSheets(); return; }

    nameSaveBtn.disabled = true;
    setMessage(nameMessage, 'Saving...');
    try {
        // One multi-path update: the name reservation, the profile, and the release of the
        // old name all land together or not at all.
        const updates = { [`profiles/${uid}`]: { name, nameKey: key } };
        if (!profile || profile.nameKey !== key) {
            const holder = (await get(ref(db, `names/${key}`))).val();
            if (holder && holder !== uid) {
                setMessage(nameMessage, 'That name is taken. Try another.');
                return;
            }
            if (!holder) updates[`names/${key}`] = uid;
            // Release the old name, but only if it really is ours.
            if (profile && profile.nameKey && names[profile.nameKey] === uid) updates[`names/${profile.nameKey}`] = null;
        }
        if (statuses[uid]) updates[`statuses/${uid}/name`] = name;
        await update(ref(db), updates);
        closeSheets();
    } catch (err) {
        if (err && (err.code === 'PERMISSION_DENIED' || /permission/i.test(err.message || ''))) {
            // Someone else reserved it between our check and our write.
            setMessage(nameMessage, 'That name is taken. Try another.');
        } else {
            console.error('Saving name failed:', err);
            setMessage(nameMessage, "Couldn't save. Check your connection and try again.");
        }
    } finally {
        nameSaveBtn.disabled = false;
    }
});

// ---------------------------------------------------------------------------
// Status sheet + 24-hour time picker
// ---------------------------------------------------------------------------

const statusBtns = [...document.querySelectorAll('.status-btn')];
const laterPicker = $('later-picker');
const timePicker = $('time-picker');
const noTimeCheckbox = $('no-time-checkbox');
const backcountryCheckbox = $('backcountry-checkbox');
const statusMessage = $('status-message');

// --- Scroll wheels (hour, minute) ---------------------------------------------------
// Each wheel is a scroll box with CSS scroll-snap; the row parked in the centre is the
// value. Row i is centred when scrollTop === i * rowHeight, so the value is read back
// with a division. No library.

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

function buildWheel(el, values) {
    const spacer = () => {
        const s = document.createElement('div');
        s.className = 'wheel-spacer';
        s.setAttribute('aria-hidden', 'true');
        return s;
    };
    const items = values.map((v) => {
        const item = document.createElement('div');
        item.className = 'wheel-item';
        item.id = `${el.id}-${pad2(v)}`;
        item.setAttribute('role', 'option');
        item.append(flap(pad2(v), false));
        return item;
    });
    el.append(spacer(), ...items, spacer());

    const wheel = { el, values, index: 0 };
    let settleTimer = null;
    let travellingTo = null;     // scrollTop a key press / tap is animating towards, if any
    const last = values.length - 1;
    const rowHeight = () => items[0].offsetHeight || 50;
    const nearest = () => clamp(Math.round(el.scrollTop / rowHeight()), 0, last);

    // Highlight row i (the others fade) and tell screen readers which one is active.
    const mark = (i) => {
        items.forEach((item, j) => {
            item.classList.toggle('selected', j === i);
            item.setAttribute('aria-selected', String(j === i));
        });
        el.setAttribute('aria-activedescendant', items[i].id);
    };

    // Take whatever row is in the centre as the value. A changed value means the person
    // moved the wheel, which switches the time on.
    wheel.commit = () => {
        clearTimeout(settleTimer);
        travellingTo = null;
        const i = nearest();
        if (i !== wheel.index) {
            wheel.index = i;
            noTimeCheckbox.checked = false;
        }
        mark(wheel.index);
        syncTime();
    };

    // Put row i in the centre. Only works while the wheel is on screen.
    wheel.setIndex = (i, smooth = false) => {
        wheel.index = clamp(i, 0, last);
        mark(wheel.index);
        const top = wheel.index * rowHeight();
        const animate = smooth && !reducedMotion && Math.abs(el.scrollTop - top) > 1;
        travellingTo = animate ? top : null;
        el.scrollTo({ top, behavior: animate ? 'smooth' : 'instant' });
        syncTime();
    };
    // Choose a value without scrolling (for while the wheel is hidden); place() scrolls to it.
    wheel.preset = (v) => { wheel.index = Math.max(0, values.indexOf(v)); mark(wheel.index); };
    wheel.place = () => wheel.setIndex(wheel.index);
    wheel.value = () => values[wheel.index];

    // While scrolling, the highlight follows the centre row; the value is committed when
    // the scroll settles. "scrollend" says so directly where supported; the timer covers
    // browsers without it (older Safari).
    // While a key press / tap is still animating to its row, the rows passing through the
    // centre are not the answer (and pressing a key again interrupts the animation, which
    // also fires "scrollend"), so those are ignored until the wheel arrives or goes quiet.
    el.addEventListener('scroll', () => {
        if (travellingTo === null) mark(nearest());
        clearTimeout(settleTimer);
        settleTimer = setTimeout(wheel.commit, 150);
    }, { passive: true });
    el.addEventListener('scrollend', () => {
        if (travellingTo === null || Math.abs(el.scrollTop - travellingTo) <= 1) wheel.commit();
    });

    // Any deliberate gesture on a wheel switches the time on, even if it ends on the same row.
    const timeOn = () => { noTimeCheckbox.checked = false; syncTime(); };
    const byHand = () => { travellingTo = null; timeOn(); };     // a finger or mouse wheel takes over
    el.addEventListener('wheel', byHand, { passive: true });
    el.addEventListener('touchmove', byHand, { passive: true });
    el.addEventListener('click', (e) => {
        const item = e.target.closest('.wheel-item');
        if (!item) return;
        timeOn();
        wheel.setIndex(items.indexOf(item), true);      // tap a faded row to bring it to the centre
    });
    el.addEventListener('keydown', (e) => {
        const target = { ArrowUp: wheel.index - 1, ArrowDown: wheel.index + 1,
            PageUp: wheel.index - 3, PageDown: wheel.index + 3, Home: 0, End: last }[e.key];
        if (target === undefined) return;
        e.preventDefault();
        timeOn();
        wheel.setIndex(target, true);
    });

    mark(0);
    return wheel;
}

const HOUR_VALUES = Array.from({ length: HOUR_MAX - HOUR_MIN + 1 }, (_, i) => HOUR_MIN + i);
const MINUTE_VALUES = Array.from({ length: 60 / MINUTE_STEP }, (_, i) => i * MINUTE_STEP);
const hourWheel = buildWheel($('wheel-hour'), HOUR_VALUES);
const minuteWheel = buildWheel($('wheel-minute'), MINUTE_VALUES);

// Copy the wheels' values into tpHour/tpMinute and refresh the dimmed state.
function syncTime() {
    tpHour = hourWheel.value();
    tpMinute = minuteWheel.value();
    timePicker.classList.toggle('disabled', noTimeCheckbox.checked);
    timePicker.dataset.value = `${pad2(tpHour)}:${pad2(tpMinute)}`;
}

function selectStatus(status) {
    selectedStatus = status;
    statusBtns.forEach((b) => {
        const on = b.dataset.status === status;
        b.classList.toggle('selected', on);
        b.setAttribute('aria-pressed', String(on));
    });
    const wasHidden = laterPicker.hidden;
    laterPicker.hidden = status !== 'later';
    if (status === 'later' && wasHidden) {
        // A hidden box cannot be scrolled, so the wheels are positioned (instantly, no
        // animation) at the moment they appear.
        hourWheel.place();
        minuteWheel.place();
    }
    setMessage(statusMessage, '');
}

function openStatusSheet() {
    if (!user || !profile) return;
    const mine = statuses[user.uid];
    const current = mine && mine.date === denverToday() ? mine : null;

    backcountryCheckbox.checked = Boolean(current && current.backcountry);
    const existing = current && current.status === 'later' && /^\d\d:\d\d$/.test(current.laterTime || '')
        ? current.laterTime : null;
    if (existing) {
        tpHour = Math.min(Math.max(Number(existing.slice(0, 2)), HOUR_MIN), HOUR_MAX);
        tpMinute = Math.floor(Number(existing.slice(3)) / MINUTE_STEP) * MINUTE_STEP;
    } else {
        ({ hour: tpHour, minute: tpMinute } = defaultLaterTime());
    }
    // Time is optional and off by default; moving a wheel turns it on.
    noTimeCheckbox.checked = !existing;
    hourWheel.preset(tpHour);
    minuteWheel.preset(tpMinute);
    syncTime();
    laterPicker.hidden = true;
    openSheet($('status-modal'));                    // sheet first: wheels need to be on screen
    selectStatus(current ? current.status : null);   // reveals + positions the wheels if "later"
}

statusBtns.forEach((btn) => btn.addEventListener('click', () => selectStatus(btn.dataset.status)));

noTimeCheckbox.addEventListener('change', syncTime);     // ticking it keeps the wheel positions

$('cancel-btn').addEventListener('click', closeSheets);

$('save-status-btn').addEventListener('click', () => {
    if (!user || !profile) return;
    if (!selectedStatus) {
        setMessage(statusMessage, 'Pick a status.');
        return;
    }
    const entry = {
        name: profile.name,
        status: selectedStatus,
        backcountry: backcountryCheckbox.checked,
        date: denverToday(),
        updatedAt: serverTimestamp(),
    };
    if (selectedStatus === 'later') {
        // Saved mid-scroll? Take the rows that are in the centre right now.
        hourWheel.commit();
        minuteWheel.commit();
    }
    if (selectedStatus === 'later' && !noTimeCheckbox.checked) {
        entry.laterTime = `${pad2(tpHour)}:${pad2(tpMinute)}`;
    }
    // The SDK shows the change on the board immediately and syncs in the background
    // (also when briefly offline), so the sheet can close right away.
    set(ref(db, `statuses/${user.uid}`), entry).catch((err) => {
        console.error('Saving status failed:', err);
        showBanner("Couldn't save your status. Try again.", 6000);
    });
    closeSheets();
});

// ---------------------------------------------------------------------------
// Banner (offline / errors)
// ---------------------------------------------------------------------------

const banner = $('connection-status');
let bannerTimer = null;

function showBanner(text, autoHideMs = 0) {
    clearTimeout(bannerTimer);
    banner.textContent = text;
    banner.hidden = !text;
    if (text && autoHideMs) bannerTimer = setTimeout(() => { banner.hidden = true; }, autoHideMs);
}

// ---------------------------------------------------------------------------
// Live data
// ---------------------------------------------------------------------------

onValue(ref(db, 'statuses'), (snapshot) => {
    statuses = snapshot.val() || {};
    statusesLoaded = true;
    boardError = '';
    render();
}, (err) => {
    console.error('Board listener error:', err);
    boardError = "Can't load the board. Reload to try again.";
    render();
});

onValue(ref(db, 'names'), (snapshot) => {
    names = snapshot.val() || {};
    namesLoaded = true;
    render();
}, (err) => {
    console.error('Names listener error:', err);
    boardError = "Can't load the board. Reload to try again.";
    render();
});

onValue(ref(db, '.info/serverTimeOffset'), (snapshot) => {
    serverOffset = Number(snapshot.val()) || 0;
    render();
});

// ".info/connected" is false for a moment on every page load, so only say "offline"
// if it stays false for a few seconds.
let offlineTimer = null;
onValue(ref(db, '.info/connected'), (snapshot) => {
    clearTimeout(offlineTimer);
    if (snapshot.val() === true) {
        showBanner('');
    } else {
        offlineTimer = setTimeout(() => showBanner('OFFLINE - RECONNECTING'), 5000);
    }
});

function watchProfile() {
    if (unsubscribeProfile) { unsubscribeProfile(); unsubscribeProfile = null; }
    if (!user) return;
    profileError = false;
    unsubscribeProfile = onValue(ref(db, `profiles/${user.uid}`), (snapshot) => {
        profile = snapshot.val();
        profileLoaded = true;
        profileError = false;
        render();
        // First sign-in: ask for a board name straight away.
        if (!profile && !$('name-modal').classList.contains('active')) openNameSheet();
    }, (err) => {
        // Without this the signed-in user would just see nothing where their row should be.
        console.error('Profile listener error:', err);
        profileError = true;
        render();
    });
}

onAuthStateChanged(auth, (nextUser) => {
    user = nextUser;
    authReady = true;
    profile = null;
    profileLoaded = false;
    profileError = false;
    if (user) {
        if ($('auth-modal').classList.contains('active')) closeSheets();
    } else {
        // Signed out: the name and status sheets no longer apply.
        $('name-modal').classList.remove('active');
        $('status-modal').classList.remove('active');
    }
    watchProfile();
    render();
});

// Keep "today" honest: re-check when the tab comes back, and on a slow tick so the board
// empties itself when the date rolls over in Jackson (the tick also refreshes "5m ago").
document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
window.addEventListener('pageshow', render);
setInterval(() => {
    if (document.hidden && denverToday() === lastRenderedDate) return;
    render();
}, 30000);

// ---------------------------------------------------------------------------
// Install (PWA)
// ---------------------------------------------------------------------------

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js', { scope: './' })
            .catch((err) => console.warn('Service worker not registered:', err));
    });
}

// Android / desktop Chrome: the browser tells us when the app is installable.
const installBtn = $('install-btn');
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    installBtn.hidden = false;
});
installBtn.addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    installPrompt = null;
    installBtn.hidden = true;
});
window.addEventListener('appinstalled', () => { installBtn.hidden = true; });

// iPhone Safari has no install prompt, so show a one-time pointer to the Share menu.
if (IS_IOS_SAFARI && !IS_STANDALONE && !localStorage.getItem(IOS_HINT_KEY)) {
    $('ios-hint').hidden = false;
    document.body.classList.add('has-hint');
    $('ios-hint-close').addEventListener('click', () => {
        localStorage.setItem(IOS_HINT_KEY, '1');
        $('ios-hint').hidden = true;
        document.body.classList.remove('has-hint');
    });
}
