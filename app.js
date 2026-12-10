// SKISTATUS - who's skiing today.
// Static ES module, no build step. Firebase modular SDK is loaded straight from Google's CDN.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js';
import {
    getAuth, setPersistence, browserLocalPersistence, onAuthStateChanged, connectAuthEmulator,
    GoogleAuthProvider, signInWithPopup, signOut,
    sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink,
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
const NAME_RE = /^[A-Za-z0-9 .'-]{1,20}$/;
const EMAIL_KEY = 'skistatus.emailForSignIn';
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
const persistenceReady = setPersistence(auth, browserLocalPersistence).catch(() => {});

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
let statuses = {};          // everything under /statuses, keyed by uid
let statusesLoaded = false;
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
// Date / time helpers (always America/Denver)
// ---------------------------------------------------------------------------

const denverFormat = new Intl.DateTimeFormat('en-US', {
    timeZone: BOARD_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function denverParts(date = new Date()) {
    const parts = {};
    for (const p of denverFormat.formatToParts(date)) parts[p.type] = p.value;
    return parts;
}

// "YYYY-MM-DD" in Jackson, whatever the viewer's own clock/timezone says.
function denverToday(date = new Date()) {
    const p = denverParts(date);
    return `${p.year}-${p.month}-${p.day}`;
}

const pad2 = (n) => String(n).padStart(2, '0');

// Next quarter hour in Jackson, clamped to the picker's range.
function defaultLaterTime(date = new Date()) {
    const p = denverParts(date);
    let total = Number(p.hour) * 60 + Number(p.minute);
    total = (Math.floor(total / MINUTE_STEP) + 1) * MINUTE_STEP;
    total = Math.min(Math.max(total, HOUR_MIN * 60), HOUR_MAX * 60 + (60 - MINUTE_STEP));
    return { hour: Math.floor(total / 60), minute: total % 60 };
}

function formatAgo(timestamp) {
    if (typeof timestamp !== 'number') return '';
    const mins = Math.floor((Date.now() - timestamp) / 60000);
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

// The right-hand side of a row: "LATER 13:30" in flaps, otherwise how long ago it was set.
function statusDetail(uid, entry, signatures) {
    if (entry.status === 'later' && entry.laterTime) {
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
    card.append(indicator(entry), name, statusDetail(uid, entry, signatures));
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
    const todays = Object.entries(statuses).filter(([, s]) =>
        s && typeof s === 'object' && s.date === today && typeof s.name === 'string' && STATUSES.includes(s.status));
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
    else if (!statusesLoaded) message = 'Loading...';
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
const emailInput = $('email-input');
const googleBtn = $('google-btn');
const emailBtn = $('email-btn');
let confirmingEmailLink = false;   // true when an email link was opened on a device that didn't request it

const IN_APP_MESSAGE = "Google sign-in doesn't work inside this app's browser. Use the email link, or open this page in Safari or Chrome.";

function openAuthSheet() {
    setMessage(authMessage, IN_APP_BROWSER ? IN_APP_MESSAGE : '');
    googleBtn.disabled = IN_APP_BROWSER;
    googleBtn.hidden = confirmingEmailLink;
    document.querySelector('#auth-modal .divider').hidden = confirmingEmailLink;
    document.querySelector('label[for="email-input"]').textContent =
        confirmingEmailLink ? 'Confirm your email to finish signing in:' : 'Email me a sign-in link:';
    emailBtn.textContent = confirmingEmailLink ? 'Finish sign-in' : 'Send link';
    emailBtn.disabled = false;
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
            setMessage(authMessage, 'The Google sign-in popup was blocked. Use the email link, or open this page in Safari or Chrome.');
        } else if (code === 'auth/unauthorized-domain') {
            setMessage(authMessage, "This site isn't authorised for sign-in yet (Firebase console, Authorized domains).");
        } else if (code === 'auth/operation-not-allowed') {
            setMessage(authMessage, "Google sign-in isn't switched on yet. Try the email link.");
        } else if (code === 'auth/network-request-failed') {
            setMessage(authMessage, 'No connection. Try again.');
        } else {
            console.error('Google sign-in failed:', err);
            setMessage(authMessage, 'Google sign-in failed. Try the email link.');
        }
    });
});

const pageUrl = () => location.origin + location.pathname + (EMULATOR ? '?emulator=1' : '');

$('email-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = emailInput.value.trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) {
        setMessage(authMessage, 'Enter your email address.');
        return;
    }
    if (confirmingEmailLink) {
        completeEmailLink(email);
        return;
    }
    emailBtn.disabled = true;
    setMessage(authMessage, 'Sending...');
    try {
        await sendSignInLinkToEmail(auth, email, { url: pageUrl(), handleCodeInApp: true });
        // Remembered so the link can finish sign-in without asking again on this device.
        localStorage.setItem(EMAIL_KEY, email);
        setMessage(authMessage, `Link sent to ${email}. Open it on this device. Check spam if it's not there.`, true);
    } catch (err) {
        const code = err && err.code;
        if (code === 'auth/invalid-email' || code === 'auth/missing-email') {
            setMessage(authMessage, "That email address doesn't look right.");
        } else if (code === 'auth/quota-exceeded') {
            setMessage(authMessage, "Today's email-link limit is used up. Use Google, or try again tomorrow.");
        } else if (code === 'auth/operation-not-allowed') {
            setMessage(authMessage, "Email link sign-in isn't switched on yet. Try Google.");
        } else if (code === 'auth/unauthorized-continue-uri' || code === 'auth/unauthorized-domain') {
            setMessage(authMessage, "This site isn't authorised for sign-in yet (Firebase console, Authorized domains).");
        } else if (code === 'auth/network-request-failed') {
            setMessage(authMessage, 'No connection. Try again.');
        } else {
            console.error('Sending sign-in link failed:', err);
            setMessage(authMessage, "Couldn't send the link. Try again.");
        }
    } finally {
        emailBtn.disabled = false;
    }
});

async function completeEmailLink(email) {
    emailBtn.disabled = true;
    try {
        await persistenceReady;
        await signInWithEmailLink(auth, email, location.href);
        localStorage.removeItem(EMAIL_KEY);
        confirmingEmailLink = false;
        // Drop the one-time code from the address bar.
        history.replaceState(null, '', pageUrl());
        closeSheets();
    } catch (err) {
        const code = err && err.code;
        confirmingEmailLink = code === 'auth/invalid-email';
        if (confirmingEmailLink) {
            openAuthSheet();
            setMessage(authMessage, "That isn't the email this link was sent to.");
        } else {
            history.replaceState(null, '', pageUrl());
            openAuthSheet();
            setMessage(authMessage, code === 'auth/invalid-action-code' || code === 'auth/expired-action-code'
                ? 'That sign-in link has expired or was already used. Send a new one.'
                : "Couldn't finish signing in. Send a new link.");
            if (!['auth/invalid-action-code', 'auth/expired-action-code'].includes(code)) console.error(err);
        }
    } finally {
        emailBtn.disabled = false;
    }
}

function handleEmailLinkOnLoad() {
    if (!isSignInWithEmailLink(auth, location.href)) return;
    const email = localStorage.getItem(EMAIL_KEY);
    if (email) {
        completeEmailLink(email);
    } else {
        // Link opened on a different device/browser than the one that asked for it.
        confirmingEmailLink = true;
        openAuthSheet();
    }
}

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
    if (!NAME_RE.test(name) || !/[A-Za-z0-9]/.test(name)) {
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
            if (profile && profile.nameKey) updates[`names/${profile.nameKey}`] = null;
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

function renderTimePicker() {
    $('tp-hour').replaceChildren(flap(pad2(tpHour), false));
    $('tp-minute').replaceChildren(flap(pad2(tpMinute), false));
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
    laterPicker.hidden = status !== 'later';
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
    // Time is optional but filled in by default.
    noTimeCheckbox.checked = Boolean(current && current.status === 'later' && !existing);
    renderTimePicker();
    selectStatus(current ? current.status : null);
    openSheet($('status-modal'));
}

statusBtns.forEach((btn) => btn.addEventListener('click', () => selectStatus(btn.dataset.status)));

timePicker.addEventListener('click', (e) => {
    const btn = e.target.closest('.tp-btn');
    if (!btn) return;
    const hours = HOUR_MAX - HOUR_MIN + 1;
    switch (btn.dataset.step) {
        case 'hour-up': tpHour = HOUR_MIN + (tpHour - HOUR_MIN + 1) % hours; break;
        case 'hour-down': tpHour = HOUR_MIN + (tpHour - HOUR_MIN - 1 + hours) % hours; break;
        case 'minute-up': tpMinute = (tpMinute + MINUTE_STEP) % 60; break;
        case 'minute-down': tpMinute = (tpMinute - MINUTE_STEP + 60) % 60; break;
    }
    renderTimePicker();
});
noTimeCheckbox.addEventListener('change', renderTimePicker);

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

onAuthStateChanged(auth, (nextUser) => {
    user = nextUser;
    authReady = true;
    profile = null;
    profileLoaded = false;
    if (unsubscribeProfile) { unsubscribeProfile(); unsubscribeProfile = null; }

    if (user) {
        if ($('auth-modal').classList.contains('active')) closeSheets();
        unsubscribeProfile = onValue(ref(db, `profiles/${user.uid}`), (snapshot) => {
            profile = snapshot.val();
            profileLoaded = true;
            render();
            // First sign-in: ask for a board name straight away.
            if (!profile && !$('name-modal').classList.contains('active')) openNameSheet();
        }, (err) => {
            console.error('Profile listener error:', err);
        });
    } else {
        // Signed out: the name and status sheets no longer apply (the sign-in sheet may stay).
        $('name-modal').classList.remove('active');
        $('status-modal').classList.remove('active');
    }
    render();
});

handleEmailLinkOnLoad();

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
