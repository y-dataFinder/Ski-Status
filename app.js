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

const BOARD_TZ = 'America/Denver';          // the board runs on Jackson's clock, not the viewer's
const DAY_ROLL_HOUR = 17;                   // the board's day ends at 17:00 in Jackson: from then on it is tomorrow's board
const STATUSES = ['skiing', 'working', 'later'];
const HOUR_MIN = 9, HOUR_MAX = 16;          // Later times that can be picked (24h): 09:00 to 16:45...
const MINUTE_STEP = 15;                     // ...on the quarter hour
const SUGGEST_STEP = 15;                    // the faded suggestion is the next quarter hour (keep a multiple of MINUTE_STEP)
// Shown in the settings sheet so it is easy to tell which version a phone is running.
// Bump it (date + a letter) whenever the app's files change; qc/2_ui_test.js checks it
// is not older than the last commit.
const BUILD = '2026-12-12a';
// Words of letters / digits / . ' - separated by single spaces (same pattern as the rules).
const NAME_RE = /^[A-Za-z0-9.'-]+( [A-Za-z0-9.'-]+)*$/;
const BOARD_KEY = 'skistatus.board';           // last-seen board, painted first on the next launch
const PROFILE_KEY = 'skistatus.profile';       // own board name, so the row shows before the network answers
const DEMO_KEY = 'skistatus.demoDay';          // board day the "your dot changes" demo last played
const LATER_KEY = 'skistatus.laterTime';       // the day's Skiing Later time, kept on this device per account (LATER_KEY.<uid>) as a fallback to the shared record
const WORD_MS = 1200;                          // how long the status word shows after a tap
// The one-line note under a name ("tram laps"). NOTE_MAX is what fits on one line of your
// own row on the narrowest phone supported (375px wide) in the note's font; the database
// rule enforces the same number (database.rules.json), so change both together.
const NOTE_MAX = 32;
const NOTE_IDEAS = ['tram laps\u2026', 'thunder laps\u2026', 'sublette\u2026', 'apr\u00e8s at the deck\u2026'];
const NOTE_IDEA_MS = 2200;                     // how long each example shows in the empty field
const SAVE_DELAY_MS = 800;                     // tapping through statuses saves once, after the last tap
const ONBOARD_KEY = 'skistatus.onboard';       // guided install/setup: where the person got to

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
const IS_IPAD = /iPad/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_ANDROID = /Android/.test(UA);
// Chrome on iPhone can add to the home screen too (iOS 16.4 and later).
const IS_IOS_CHROME = IS_IOS && !IN_APP_BROWSER && /CriOS/.test(UA);
// Which iPhone "how to install" card to show. Only where the browser keeps Share differs:
//   safari - iPhone Safari: at the bottom, as the Share button, behind the three dots,
//            or behind a stacked-squares button left of the address bar. Which one
//            depends on the Safari version AND on the person's tab-layout setting, and
//            a web page cannot read that setting, so the card shows all three.
//   top    - Chrome on iPhone, and iPad Safari: Share is at the top right.
const IOS_VARIANT = (IS_IOS_CHROME || IS_IPAD) ? 'top' : 'safari';
// Where this page is running. "Installed" can only be judged for this window: a browser
// tab cannot tell whether the app is already on the home screen.
const SITUATION = IS_STANDALONE ? 'app'
    : (IS_IOS_SAFARI || IS_IOS_CHROME) ? 'ios-safari'        // an iPhone browser that can install
    : IS_IOS ? 'ios-other'                                   // in-app browsers, other iPhone browsers
    : IS_ANDROID ? (IN_APP_BROWSER ? 'android-other' : 'android')
    : 'desktop';
const ON_PHONE_BROWSER = SITUATION !== 'app' && SITUATION !== 'desktop';
const ON_PHONE_APP = SITUATION === 'app' && (IS_IOS || IS_ANDROID);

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

// Guided install/setup state
let onboard = {};
try { onboard = JSON.parse(localStorage.getItem(ONBOARD_KEY)) || {}; } catch (e) { onboard = {}; }
let obOpen = false;             // is the full-screen flow showing?
let obShown = '';               // which card is currently drawn
let obAutoTried = false;
let obPrimaryAction = null;
let obBackAction = null;
let obCopied = false;
let installPrompt = null;       // Android Chrome's saved "beforeinstallprompt" event
let androidWaited = false;      // true once we've given that event a few seconds to arrive

// Own-row state
let timeIsSet = false;          // false = the time on the row is only a faded suggestion
let timeDirty = false;          // the person moved the digits and it has not been saved yet
let tpHour = HOUR_MIN;
let tpMinute = 0;

const $ = (id) => document.getElementById(id);
const meSlot = $('me-slot');
const boardMessage = $('board-message');
const column1 = $('column-1');
const column2 = $('column-2');

// ---------------------------------------------------------------------------
// Instant open: last-seen board + own profile, kept on this device
// ---------------------------------------------------------------------------
// The board is painted from these straight away, then replaced by live data. Only rows
// stamped with the current board day are ever drawn, so an old copy can never show
// yesterday's statuses.

function readStored(key) {
    try { return JSON.parse(localStorage.getItem(key)) || null; } catch (e) { return null; }
}
function writeStored(key, value) {
    try {
        if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(value));
    } catch (e) { /* private mode / storage full: the app still works, just not instantly */ }
}

let cachedProfile = readStored(PROFILE_KEY);       // { uid, name, nameKey } or null
if (!cachedProfile || typeof cachedProfile.uid !== 'string' || typeof cachedProfile.name !== 'string') cachedProfile = null;
let cacheDate = '';                                // board day the stored board belongs to
let lastBoardJson = '';
{
    const stored = readStored(BOARD_KEY);
    if (stored && stored.statuses && typeof stored.statuses === 'object' && stored.names && typeof stored.names === 'object') {
        statuses = stored.statuses;
        names = stored.names;
        serverOffset = Number(stored.offset) || 0;
        cacheDate = String(stored.date || '');
    }
}

function saveBoard(today, rows) {
    const keep = { date: today, offset: serverOffset, statuses: Object.fromEntries(rows), names: {} };
    for (const [uid, row] of rows) keep.names[nameKeyOf(row.name)] = uid;
    const json = JSON.stringify(keep);
    if (json === lastBoardJson) return;
    lastBoardJson = json;
    cacheDate = today;
    try { localStorage.setItem(BOARD_KEY, json); } catch (e) { /* see writeStored */ }
}

function saveProfile(uid, value) {
    cachedProfile = value ? { uid, name: value.name, nameKey: value.nameKey } : null;
    writeStored(PROFILE_KEY, cachedProfile);
}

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

// The board's day, "YYYY-MM-DD", whatever the viewer's own clock/timezone says. It is
// Jackson's calendar date until 17:00 on Jackson's wall clock and tomorrow's date from
// then on: the board empties at 5pm, and anything posted in the evening is tomorrow's plan.
// The hour is read off the wall clock (never a fixed UTC offset), so daylight-saving
// changes need no special care; "tomorrow" is plain calendar arithmetic.
function boardDay(date) {
    const p = denverParts(date);
    const roll = Number(p.hour) >= DAY_ROLL_HOUR ? 1 : 0;
    return new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) + roll)).toISOString().slice(0, 10);
}

const pad2 = (n) => String(n).padStart(2, '0');

// Next quarter hour in Jackson. Once the board has rolled over to tomorrow (17:00), the
// post is tomorrow's plan, so the suggestion is tomorrow's first slot.
function defaultLaterTime(date) {
    const p = denverParts(date);
    if (Number(p.hour) >= DAY_ROLL_HOUR) return { hour: HOUR_MIN, minute: 0 };
    let total = Number(p.hour) * 60 + Number(p.minute);
    total = (Math.floor(total / SUGGEST_STEP) + 1) * SUGGEST_STEP;
    return toPickable(total);            // early morning suggests 09:00; from 16:30 until the 17:00 rollover it stays 16:45
}

// The nearest time the wheels can show to `total` minutes past midnight: on the grid,
// inside HOUR_MIN:00 .. HOUR_MAX:(last step).
function toPickable(total) {
    const last = HOUR_MAX * 60 + 60 - MINUTE_STEP;
    const snapped = Math.min(Math.max(Math.round(total / MINUTE_STEP) * MINUTE_STEP, HOUR_MIN * 60), last);
    return { hour: Math.floor(snapped / 60), minute: snapped % 60 };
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
// A note as typed -> as stored: one line, single spaces, no more than NOTE_MAX characters.
const cleanNote = (raw) => String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
const noteOf = (entry) => (entry && typeof entry.note === 'string' ? cleanNote(entry.note) : '');
// The note line of a row. textContent only: notes are other people's typing.
function noteLine(text, className = 'user-note') {
    const el = document.createElement('span');
    el.className = className;
    el.textContent = text;
    return el;
}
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

// A time only counts (and only ever shows) while the status is Later.
const signatureOf = (entry) => `${entry.status}|${entry.status === 'later' ? entry.laterTime || '' : ''}|${entry.backcountry ? 1 : 0}`;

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
    const note = noteOf(entry);
    if (note) {                                           // no note: the row keeps its usual height
        card.classList.add('has-note');
        card.append(noteLine(note));
    }
    return card;
}

// ---- Your own row -------------------------------------------------------------------
// Built once and updated in place (the scrollable time digits would lose their position
// if the row were rebuilt on every render).
//   [dot] name [BC]            ... 5m ago
//   [dot] name [BC]  LATER @ 13:30 x        (digits scroll; faded = a suggestion, not saved)

const mineCard = document.createElement('div');
mineCard.id = 'me-card';
mineCard.className = 'user-card me-card mine';

const dotBtn = document.createElement('button');        // tap to cycle the status
dotBtn.type = 'button';
dotBtn.id = 'status-dot';
dotBtn.className = 'dot-btn';
const dot = document.createElement('span');
dotBtn.append(dot);

const mineName = document.createElement('span');
mineName.className = 'user-name';
// The whole name cell (the letters and the blank stretch after a short name) is the
// "edit my note" target, together with the note line under it. The dot changes the status.
const mineNameText = document.createElement('span');
mineNameText.className = 'me-name-text';
mineName.append(mineNameText);

const bcBtn = document.createElement('button');         // small backcountry switch
bcBtn.type = 'button';
bcBtn.id = 'bc-toggle';
bcBtn.setAttribute('aria-label', 'Backcountry gear');
const bcRing = document.createElement('span');
bcRing.className = 'bc-ring';
bcBtn.append(bcRing, 'BC');

const mineHint = flap('TAP TO SET', false);           // shown, faded, until a status is set today
mineHint.classList.add('me-hint');
const mineWord = document.createElement('span');       // SKIING / LATER / WORKING, briefly after a tap
mineWord.className = 'me-word';
const mineAgo = document.createElement('span');
mineAgo.className = 'last-updated';

// LATER @ HH:MM, where HH and MM are one-row scroll wheels.
const timeInline = document.createElement('span');
timeInline.id = 'time-inline';
timeInline.className = 'time-inline';
timeInline.hidden = true;
const laterWord = flap('LATER', false);
laterWord.classList.add('later-word');
const atSign = flap('@', false);
const makeWheelEl = (id, label) => {
    const el = document.createElement('div');
    el.id = id;
    el.className = 'wheel inline';
    el.setAttribute('role', 'listbox');
    el.setAttribute('aria-label', label);
    el.tabIndex = 0;
    return el;
};
const hourEl = makeWheelEl('wheel-hour', 'Hour (24-hour). Scroll to change');
const minuteEl = makeWheelEl('wheel-minute', 'Minute. Scroll to change');
const colon = document.createElement('span');
colon.className = 'tp-colon';
colon.setAttribute('aria-hidden', 'true');
colon.textContent = ':';
const clearBtn = document.createElement('button');
clearBtn.type = 'button';
clearBtn.id = 'time-clear';
clearBtn.className = 'time-clear';
clearBtn.setAttribute('aria-label', 'Remove the time');
clearBtn.textContent = 'x';
timeInline.append(laterWord, atSign, hourEl, colon, minuteEl, clearBtn);

// Your note: a second line under your name. Tap your name (or the note) to edit it in place.
const mineNote = document.createElement('span');
mineNote.id = 'me-note';
mineNote.className = 'me-note';
mineNote.hidden = true;
const mineNoteText = noteLine('');
// Shown, fainter than a real note, while you have a status today but no note: it says the
// line is there to be used. Only ever on your own row.
const mineNoteHint = noteLine('+ note', 'user-note note-hint');
mineNoteHint.setAttribute('aria-hidden', 'true');       // the name's label already says "Tap to add a note"
const noteInput = document.createElement('input');
noteInput.type = 'text';
noteInput.id = 'note-input';
noteInput.className = 'note-input';
noteInput.maxLength = NOTE_MAX;
noteInput.autocomplete = 'off';
noteInput.setAttribute('autocapitalize', 'off');
noteInput.setAttribute('enterkeyhint', 'done');
noteInput.setAttribute('aria-label', `Your note for today, up to ${NOTE_MAX} characters`);
const noteCount = document.createElement('span');       // "27/30", only near the limit
noteCount.id = 'note-count';
noteCount.className = 'note-count';
noteCount.hidden = true;
mineNote.append(mineNoteText, mineNoteHint, noteInput, noteCount);
let editingNote = false;
let noteOpenAtPress = false;    // was the field open when this press on the row began?
let noteIdeaTimer = null;

mineCard.append(dotBtn, mineName, bcBtn, mineHint, mineWord, mineAgo, timeInline, mineNote);

const STATUS_WORD = { skiing: 'Skiing', working: 'Working', later: 'Later' };
let dotFlip = false;            // play the flip on the next render (a tap just changed the status)
let wordStatus = null;          // status whose word is showing right now (just tapped), else null
let wordTimer = null;
let demoStatus = null;          // colour the dot is showing during the opening demo, else null
let demoTimers = [];

// Once a day (and on the first visit) your dot flips green -> yellow -> red and settles
// back on what it was: it shows that the row is the control. Nothing is saved.
function stopDemo() {
    demoTimers.forEach(clearTimeout);
    demoTimers = [];
    if (demoStatus !== null) { demoStatus = null; render(); }
}
function maybePlayDemo() {
    const today = boardDay();
    if (readStored(DEMO_KEY) === today) return;
    writeStored(DEMO_KEY, today);
    if (reducedMotion) return;
    const step = (status, at) => demoTimers.push(setTimeout(() => { demoStatus = status; dotFlip = true; render(); }, at));
    step('skiing', 250);
    step('later', 550);
    step('working', 850);
    demoTimers.push(setTimeout(() => { demoTimers = []; demoStatus = null; dotFlip = true; render(); }, 1150));
}
let demoTried = false;


function renderMe(mine) {
    // Until sign-in state is known, assume the person from last time is still signed in.
    const myUid = user ? user.uid : (!authReady && cachedProfile ? cachedProfile.uid : null);
    const mineProfile = user ? profile : (!authReady ? cachedProfile : null);

    const cta = (text, onClick, error = false) => {
        const card = document.createElement('button');
        card.type = 'button';
        card.id = 'me-card';
        card.className = error ? 'user-card me-card cta error' : 'user-card me-card cta';
        card.textContent = text;
        card.addEventListener('click', onClick);
        meSlot.replaceChildren(card);
    };

    if (!myUid) {
        if (!authReady) meSlot.replaceChildren();
        // In a phone browser, posting starts with installing (sign-in lives in the app).
        else cta('SIGN IN TO POST', ON_PHONE_BROWSER ? openOnboard : openAuthSheet);
        return;
    }
    if (!mineProfile) {
        if (profileError) cta("CAN'T LOAD YOUR PROFILE - TAP TO RETRY", () => watchProfile(), true);
        else if (profileLoaded) cta('PICK A BOARD NAME', openNameSheet);
        else meSlot.replaceChildren();
        return;
    }

    if (meSlot.firstChild !== mineCard) meSlot.replaceChildren(mineCard);
    mineNameText.textContent = mineProfile.name;

    // Play the opening demo once the row is really on screen (not behind the setup cards).
    if (!demoTried && authReady && user && !obOpen) { demoTried = true; maybePlayDemo(); }

    // The dot: an empty ring until a status is set today.
    const status = mine ? mine.status : 'none';
    const shown = demoStatus || status;
    dot.className = `status-indicator ${shown}${!demoStatus && mine && mine.backcountry ? ' backcountry' : ''}`;
    dotBtn.setAttribute('aria-label', mine ? `Your status: ${STATUS_WORD[status]}. Tap to change` : 'No status yet. Tap to set Skiing');
    mineCard.classList.toggle('demo', demoStatus !== null);
    if (dotFlip) {
        dotFlip = false;
        dotBtn.classList.remove('flip');
        void dotBtn.offsetWidth;                // restart the animation
        dotBtn.classList.add('flip');
    }

    bcBtn.hidden = !mine;
    bcBtn.className = mine && mine.backcountry ? 'bc-toggle on' : 'bc-toggle';
    bcBtn.setAttribute('aria-pressed', String(Boolean(mine && mine.backcountry)));

    // Right-hand side. Just after a tap it is the status word; otherwise the usual content.
    const word = mine && wordStatus === mine.status ? wordStatus : null;
    mineWord.hidden = !word;
    mineHint.hidden = Boolean(mine);
    const showAgo = Boolean(mine) && !word && mine.status !== 'later';
    mineAgo.hidden = !showAgo;
    if (showAgo) mineAgo.textContent = formatAgo(mine.updatedAt);
    updateTimeInline(mine && !word && mine.status === 'later' ? mine : null);

    // The note line: the note, the field while it is being edited, or a faint "+ note"
    // when there is a status today but no note yet. A note needs a status (it is stored
    // on today's status), so before the first tap of the day there is no line at all, the
    // row keeps its height and the name is not a note button yet.
    if (!mine && editingNote) closeNote(false);
    const note = noteOf(mine);
    mineNote.hidden = !mine;
    mineNoteText.hidden = editingNote || !note;
    mineNoteText.textContent = note;
    mineNoteHint.hidden = editingNote || Boolean(note);
    noteInput.hidden = !editingNote;
    if (!editingNote) noteCount.hidden = true;
    mineCard.classList.toggle('can-note', Boolean(mine));
    if (mine) {
        mineName.tabIndex = 0;
        mineName.setAttribute('role', 'button');
        mineName.setAttribute('aria-label', `${mineProfile.name}. ${note ? `Your note: ${note}. Tap to change it` : 'Tap to add a note'}`);
    } else {
        mineName.removeAttribute('tabindex');
        mineName.removeAttribute('role');
        mineName.removeAttribute('aria-label');
    }
}

// ---- Editing your note, in place ------------------------------------------------------
function refreshNoteCount() {
    const used = noteInput.value.length;
    noteCount.hidden = used < NOTE_MAX - 5;
    noteCount.textContent = `${used}/${NOTE_MAX}`;
}
function openNote() {
    const mine = myStatusToday();
    if (!mine || editingNote) return;
    stopDemo();
    editingNote = true;
    noteInput.value = noteOf(mine);
    refreshNoteCount();
    // The empty field shows examples, one after another (one, still, under reduced motion).
    let idea = 0;
    noteInput.placeholder = NOTE_IDEAS[0];
    clearInterval(noteIdeaTimer);
    if (!reducedMotion) noteIdeaTimer = setInterval(() => { idea = (idea + 1) % NOTE_IDEAS.length; noteInput.placeholder = NOTE_IDEAS[idea]; }, NOTE_IDEA_MS);
    render();
    noteInput.focus();                                    // inside the tap, so the phone keyboard opens
}
// save: true = keep what was typed (Enter, or tapping away); false = throw it away (Escape).
function closeNote(save) {
    if (!editingNote) return;
    editingNote = false;
    clearInterval(noteIdeaTimer);
    const mine = myStatusToday();
    const typed = cleanNote(noteInput.value);
    if (document.activeElement === noteInput) noteInput.blur();
    if (save && mine && typed !== noteOf(mine)) setMine(mine.status, mine.laterTime || null, Boolean(mine.backcountry), 0, typed);   // '' removes the note
    else render();
}
noteInput.addEventListener('input', () => {
    if (/[\r\n]/.test(noteInput.value)) noteInput.value = noteInput.value.replace(/[\r\n]+/g, ' ');     // pasted line breaks
    refreshNoteCount();
});
noteInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); closeNote(true); }
    else if (e.key === 'Escape') { e.preventDefault(); closeNote(false); }
});
noteInput.addEventListener('blur', () => closeNote(true));
mineName.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && myStatusToday()) { e.preventDefault(); openNote(); }
});

const validToday = ([, s], today) => s && typeof s === 'object' && s.date === today && typeof s.name === 'string' && STATUSES.includes(s.status);
// [uid, status] pairs that belong on today's board (also used by the WHY screen's preview).
const todaysRows = (today) => Object.entries(statuses).filter((row) => validToday(row, today) && names[nameKeyOf(row[1].name)] === row[0]);

function render() {
    const today = boardDay();
    lastRenderedDate = today;
    const myUid = user ? user.uid : (!authReady && cachedProfile ? cachedProfile.uid : null);

    // Only statuses stamped with the current board day are on the board. Nothing is ever
    // wiped: at 17:00 in Jackson the earlier entries just stop matching.
    // A row must also hold the reservation for the name it shows (/names), so two people
    // can never appear under the same name. The rules enforce this too.
    const valid = (row) => validToday(row, today);
    const todays = todaysRows(today);
    const mine = myUid && valid([myUid, statuses[myUid]]) ? statuses[myUid] : null;
    const signatures = new Map(todays.map(([uid, s]) => [uid, signatureOf(s)]));
    if (mine) signatures.set(myUid, signatureOf(mine));

    const others = todays
        .filter(([uid]) => uid !== myUid)
        .sort((a, b) => a[1].name.localeCompare(b[1].name, 'en', { sensitivity: 'base' }));

    renderMe(mine);

    column1.replaceChildren();
    column2.replaceChildren();
    const midpoint = Math.ceil(others.length / 2);
    others.forEach(([uid, entry], i) => {
        (i < midpoint ? column1 : column2).appendChild(userCard(uid, entry, signatures));
    });

    const live = statusesLoaded && namesLoaded;
    if (live && !boardError) saveBoard(today, todays);
    let message = '';
    if (boardError) message = boardError;
    else if (!live && !earlyLoaded && cacheDate !== today) message = 'Loading...';      // nothing from today to show yet
    else if (todays.length === 0 && !mine) message = 'No one has posted today.';
    boardMessage.textContent = message;
    boardMessage.hidden = !message;

    $('settings-btn').hidden = !user;

    prevSignatures = signatures;

    maybeAutoOpenOnboard();
    renderOnboard();
    updateWhy();
}

// ---------------------------------------------------------------------------
// Sheets (modals)
// ---------------------------------------------------------------------------

const sheets = ['auth-modal', 'name-modal', 'settings-modal'].map($);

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

// Start Google sign-in; problems are written into messageEl.
function googleSignIn(messageEl) {
    // Popup, not redirect: redirect sign-in breaks on Safari when the site (github.io) and
    // authDomain (firebaseapp.com) differ. The popup must open directly from the tap.
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    setMessage(messageEl, '');
    signInWithPopup(auth, provider).catch((err) => {
        const code = err && err.code;
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request'
            || code === 'auth/user-cancelled') return;
        if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment'
            || code === 'auth/web-storage-unsupported') {
            setMessage(messageEl, 'The sign-in popup was blocked. Allow popups for this site, or open it in Safari or Chrome.');
        } else if (code === 'auth/unauthorized-domain') {
            setMessage(messageEl, "This site isn't authorised for sign-in yet (Firebase console, Authorized domains).");
        } else if (code === 'auth/operation-not-allowed') {
            setMessage(messageEl, "Google sign-in isn't switched on yet (Firebase console).");
        } else if (code === 'auth/network-request-failed') {
            setMessage(messageEl, 'No connection. Try again.');
        } else {
            console.error('Google sign-in failed:', err);
            setMessage(messageEl, 'Sign-in failed. Try again.');
        }
    });
}
googleBtn.addEventListener('click', () => googleSignIn(authMessage));

$('auth-cancel-btn').addEventListener('click', closeSheets);

// ---------------------------------------------------------------------------
// Settings (change name, sign out)
// ---------------------------------------------------------------------------
// Nobody is ever signed out by the app itself. Signing out takes three deliberate taps:
// the "..." button, Sign out, and the confirmation.

function openSettings() {
    $('settings-main').hidden = false;
    $('sign-out-confirm').hidden = true;
    $('settings-account').textContent = user && user.email ? `Signed in as ${user.email}` : '';
    $('settings-build').textContent = `Build ${BUILD}`;
    openSheet($('settings-modal'));
}
$('settings-btn').addEventListener('click', openSettings);
$('settings-close-btn').addEventListener('click', closeSheets);
$('sign-out-btn').addEventListener('click', () => {
    $('settings-main').hidden = true;
    $('sign-out-confirm').hidden = false;
});
$('sign-out-cancel-btn').addEventListener('click', openSettings);
$('sign-out-confirm-btn').addEventListener('click', () => { closeSheets(); signOut(auth); });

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

$('change-name-btn').addEventListener('click', openNameSheet);     // lives in the settings sheet
$('name-cancel-btn').addEventListener('click', closeSheets);

// Validate and save a board name. Used by the name sheet and by the setup flow; messages
// go to messageEl. Resolves true when the name is saved (or unchanged).
async function saveName(raw, messageEl, button) {
    if (!user) return false;
    const uid = user.uid;
    const name = cleanName(raw);
    if (name.length > 20 || !NAME_RE.test(name) || !/[A-Za-z0-9]/.test(name)) {
        setMessage(messageEl, "1-20 characters: letters, numbers, spaces and . - ' only.");
        return false;
    }
    const key = nameKeyOf(name);
    if (profile && profile.name === name) return true;

    button.disabled = true;
    setMessage(messageEl, 'Saving...');
    try {
        // One multi-path update: the name reservation, the profile, and the release of the
        // old name all land together or not at all.
        const updates = { [`profiles/${uid}`]: { name, nameKey: key } };
        if (!profile || profile.nameKey !== key) {
            const holder = (await get(ref(db, `names/${key}`))).val();
            if (holder && holder !== uid) {
                setMessage(messageEl, 'That name is taken. Try another.');
                return false;
            }
            if (!holder) updates[`names/${key}`] = uid;
            // Release the old name, but only if it really is ours.
            if (profile && profile.nameKey && names[profile.nameKey] === uid) updates[`names/${profile.nameKey}`] = null;
        }
        if (statuses[uid]) updates[`statuses/${uid}/name`] = name;
        await update(ref(db), updates);
        setMessage(messageEl, '');
        return true;
    } catch (err) {
        if (err && (err.code === 'PERMISSION_DENIED' || /permission/i.test(err.message || ''))) {
            // Someone else reserved it between our check and our write.
            setMessage(messageEl, 'That name is taken. Try another.');
        } else {
            console.error('Saving name failed:', err);
            setMessage(messageEl, "Couldn't save. Check your connection and try again.");
        }
        return false;
    } finally {
        button.disabled = false;
    }
}

$('name-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (await saveName(nameInput.value, nameMessage, nameSaveBtn)) closeSheets();
});

// ---------------------------------------------------------------------------
// Changing your status: tap the dot, scroll the time
// ---------------------------------------------------------------------------

let pendingEntry = null;        // what the row shows that has not been sent to Firebase yet
let pendingRevert;              // what to go back to if that save fails
let writeTimer = null;
let pendingTaps = 0;            // dot taps made in the instant before sign-in state loaded
let placing = false;            // true while the code (not a finger) is positioning the digits
let timeWriteTimer = null;
let ghostWasShowing = false;    // was the faded suggestion on screen at the last render?

// The day's Skiing Later time lasts the day, like the note: it stays on the shared record
// when the status moves off Later (it is only ever SHOWN while the status is Later), so
// tapping the dot away from Later and back - on this device or any other - brings the time
// back. The record is the only truth about it: whenever your own record for the board day
// is seen, what this device remembers is made to match (a time, or none).
// The copy remembered on this device, { date, time } under LATER_KEY.<uid>, is only a
// stand-in for the one case where the record could not take the time: the database rules
// from before build 2026-12-11d refused it off Later, and the status was saved without it
// (see flushWrite). Such an entry is marked `local: true` and survives a record that
// carries no time; any other entry does not. It only counts on the same board day.
const LATER_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const laterKey = () => `${LATER_KEY}.${user.uid}`;
// Builds before 2026-12-11d kept one entry for the whole device, { uid, date, time }, and
// never left the time on the record: carried over as a `local` entry.
{
    const old = readStored(LATER_KEY);
    if (old && typeof old.uid === 'string' && /^[\w-]+$/.test(old.uid)) writeStored(`${LATER_KEY}.${old.uid}`, { date: old.date, time: old.time, local: true });
    writeStored(LATER_KEY, null);
}
function keptLater() {
    const kept = user && readStored(laterKey());
    return kept && kept.date === boardDay() && LATER_RE.test(kept.time || '') ? kept : null;
}
const rememberedLaterTime = () => (keptLater() || {}).time || null;
// `time` null forgets it (the x was tapped: a time taken off on purpose must not come back).
// `local`: the record could not take the time, so this entry is all there is (see above).
function rememberLaterTime(time, local = false) {
    if (user) writeStored(laterKey(), time ? { date: boardDay(), time, ...(local ? { local: true } : {}) } : null);
}
// The time on today's record, whatever the status is (null if there is none).
const recordLaterTime = (mine) => (mine && LATER_RE.test(mine.laterTime || '') ? mine.laterTime : null);
// Has the database answered in this session (the live board, or the early public read)?
// Until it has, your record as this device knows it is only the copy kept from last time,
// and the time may have been taken off on another device since. Taps never wait for the
// answer; they just do not carry a time from that copy (or from what is remembered here,
// unless it is a `local` entry, which is this device's own truth).
let recordSeen = false;
// The time that goes with the next change of status: what comes back on Later, and what
// rides along on Skiing / Working.
function carriedLaterTime(mine) {
    if (recordSeen) return recordLaterTime(mine) || rememberedLaterTime();
    const kept = keptLater();
    return kept && kept.local ? kept.time : null;
}
// Make what is remembered here match your record for the board day, whichever device
// wrote it: its time, or none (taken off with the x somewhere, then perhaps moved on to
// Skiing or Working). The one exception is a `local` entry while the status is not Later.
function followLaterTime(mine) {
    if (!mine) return;
    const time = recordLaterTime(mine);
    const kept = keptLater();
    if (!time && mine.status !== 'later' && kept && kept.local) return;
    if (time !== (kept ? kept.time : null) || (kept && kept.local)) rememberLaterTime(time);
}

// Change your own status. The row and board show it at once. The save to Firebase
// follows after `delay` ms, so tapping the dot through several statuses saves only the
// one you stop on.
// `note`: leave out to keep today's note as it is; pass text to set it, '' to remove it.
function setMine(status, laterTime = null, backcountry = false, delay = 0, note) {
    if (!user || !profile) return;
    const uid = user.uid;
    // The note lasts the day, like backcountry: it rides along with every status change.
    // A new day's first status starts without one (yesterday's status does not count).
    const keptNote = note === undefined ? noteOf(myStatusToday()) : cleanNote(note);
    // Off Later the time is only a passenger: one from the kept copy of the board is not passed on (see recordSeen).
    if (!recordSeen && status !== 'later') laterTime = carriedLaterTime(null);
    if (!pendingEntry) pendingRevert = statuses[uid];
    pendingEntry = { name: profile.name, status, backcountry, date: boardDay() };
    // The time rides along on every status (see rememberedLaterTime); only Later shows it.
    if (laterTime) pendingEntry.laterTime = laterTime;
    // Every Later save is the latest word on the time: a time is remembered, no time forgets it.
    if (status === 'later' || laterTime) rememberLaterTime(laterTime || null);
    if (keptNote) pendingEntry.note = keptNote;
    statuses = { ...statuses, [uid]: { ...pendingEntry, updatedAt: serverNow() } };
    clearTimeout(writeTimer);
    if (delay) writeTimer = setTimeout(flushWrite, delay); else flushWrite();
    render();
}

function flushWrite() {
    clearTimeout(writeTimer);
    if (!pendingEntry || !user) return;
    const uid = user.uid;
    const entry = { ...pendingEntry, updatedAt: serverTimestamp() };
    const before = pendingRevert;
    pendingEntry = null;
    // The SDK also queues this while briefly offline.
    set(ref(db, `statuses/${uid}`), entry).catch((err) => {
        // Database rules from before build 2026-12-11d refuse a time on any status but Later.
        // Until the new rules are published, save the same status without the time (this
        // device still remembers it), so nobody sees a failed save over it.
        if (entry.laterTime && entry.status !== 'later' && err && (err.code === 'PERMISSION_DENIED' || /permission/i.test(err.message || ''))) {
            const { laterTime, ...plain } = entry;
            // The record will not carry it, so this device's copy has to (unless a newer change says otherwise).
            if (!pendingEntry || pendingEntry.laterTime === laterTime) rememberLaterTime(laterTime, true);
            return set(ref(db, `statuses/${uid}`), plain);
        }
        throw err;
    }).catch((err) => {
        console.error('Saving status failed:', err);
        if (pendingEntry) return;               // a newer change is already on its way
        const copy = { ...statuses };
        if (before) copy[uid] = before; else delete copy[uid];
        statuses = copy;
        render();
        showBanner("Couldn't save your status. Try again.", 6000);
    });
}
// Leaving the app inside the wait: save now rather than lose the tap.
document.addEventListener('visibilitychange', () => { if (document.hidden) flushWrite(); });
window.addEventListener('pagehide', flushWrite);

// Each tap on the dot moves to the next status. Backcountry stays as it is, and coming
// back to Later brings back the time set earlier in the day (if it was not taken off with the x).
const NEXT_STATUS = { skiing: 'later', later: 'working', working: 'skiing' };
function cycleStatus() {
    if (!authReady) { pendingTaps += 1; return; }       // held until sign-in state has loaded
    const mine = myStatusToday();
    stopDemo();
    dotFlip = true;
    // Show what the tap did: the status word flaps on the right for a moment.
    const next = mine ? NEXT_STATUS[mine.status] : 'skiing';
    wordStatus = next;
    mineWord.replaceChildren(flap(next.toUpperCase(), true));
    clearTimeout(wordTimer);
    wordTimer = setTimeout(() => { wordStatus = null; render(); }, WORD_MS);
    timeIsSet = false;
    timeDirty = false;
    clearTimeout(timeWriteTimer);
    // Backcountry stays as it is for the rest of the day; a new day's first status starts
    // with it off (`mine` is null then, because yesterday's status does not count).
    if (recordSeen) followLaterTime(mine);      // what the record says now (a time, or on Later none) is what comes back
    setMine(next, carriedLaterTime(mine), Boolean(mine && mine.backcountry), SAVE_DELAY_MS);
}
// The dot changes the status. The name area (the whole name cell, blank stretch included,
// and the note line under it) opens the note field once there is a status to hang a note
// on; before that it sets Skiing like the dot. The time digits, the x and the BC toggle
// keep their own jobs; what is left of the row (the right-hand text, the edges) still
// changes the status.
// The strip of the note line that runs under the dot belongs to the dot, not the note.
const inNoteArea = (e) => Boolean(e.target.closest('.user-name'))
    || (Boolean(e.target.closest('#me-note')) && e.clientX >= mineName.getBoundingClientRect().left);
mineCard.addEventListener('click', (e) => {
    if (e.target.closest('#time-inline, #bc-toggle, #note-input')) return;
    // A click, not a touch: scrolling the board with a finger on the name never opens it.
    // A tap that closed the field (tapping away saves it) does nothing more.
    if (noteOpenAtPress) { noteOpenAtPress = false; return; }
    if (myStatusToday() && inNoteArea(e)) { openNote(); return; }
    cycleStatus();
});
// Any touch stops the opening demo.
mineCard.addEventListener('pointerdown', stopDemo, { passive: true });
// Noted on the way down (capture), before the field loses focus and closes itself.
mineCard.addEventListener('pointerdown', (e) => { noteOpenAtPress = editingNote && e.target !== noteInput; }, { capture: true, passive: true });

bcBtn.addEventListener('click', () => {
    const mine = myStatusToday();
    if (mine) setMine(mine.status, mine.laterTime || null, !mine.backcountry, 0);
});

// --- Scroll wheels (hour, minute) ---------------------------------------------------
// Each wheel is a short scroll box with CSS scroll-snap; the row parked in the middle is
// the value, and the values either side peek in faintly so it reads as scrollable. Row i is centred when scrollTop === i * rowHeight, so the value is read back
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
    el.append(spacer(), ...items, spacer());       // spacers let the first and last value reach the middle

    const wheel = { el, values, index: 0 };
    let settleTimer = null;
    let travellingTo = null;     // scrollTop a key press / tap is animating towards, if any
    let silent = false;          // the next settle was caused by place(), not by a person
    let touching = false;        // a finger is on the wheel right now
    const last = values.length - 1;
    const rowHeight = () => items[0].offsetHeight || 26;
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
        settleTimer = null;
        travellingTo = null;
        const i = nearest();
        const byCode = silent;
        silent = false;
        // The scroll came from the code positioning the wheel, not from a person: nothing to save.
        if (byCode && i === wheel.index) { mark(i); return; }
        if (i !== wheel.index) {
            wheel.index = i;
            timeIsSet = true;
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
        silent = placing && Math.abs(el.scrollTop - top) > 1;
        el.scrollTo({ top, behavior: animate ? 'smooth' : 'instant' });
        syncTime();
    };
    // Choose a value without scrolling (for while the wheel is hidden); place() scrolls to it.
    wheel.preset = (v) => { wheel.index = Math.max(0, values.indexOf(v)); mark(wheel.index); };
    wheel.place = () => wheel.setIndex(wheel.index);
    wheel.value = () => values[wheel.index];
    wheel.busy = () => touching || settleTimer !== null || travellingTo !== null;      // mid-gesture or mid-scroll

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
    const timeOn = () => { timeIsSet = true; syncTime(); };
    const byHand = () => { travellingTo = null; silent = false; timeOn(); };     // a finger or mouse wheel takes over
    el.addEventListener('wheel', byHand, { passive: true });
    el.addEventListener('touchmove', byHand, { passive: true });
    // Nothing about the row's look or layout changes while a finger is down: on a phone
    // that can cut the scroll gesture short. The look catches up when the finger lifts.
    el.addEventListener('touchstart', () => { touching = true; }, { passive: true });
    const lifted = () => { touching = false; setTimeout(refreshTimeLook, 0); };
    el.addEventListener('touchend', lifted, { passive: true });
    el.addEventListener('touchcancel', lifted, { passive: true });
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
const hourWheel = buildWheel(hourEl, HOUR_VALUES);
const minuteWheel = buildWheel(minuteEl, MINUTE_VALUES);

// Copy the wheels' values into tpHour/tpMinute. When a person (not the code) moved them,
// save the new time shortly after they stop.
function syncTime() {
    tpHour = hourWheel.value();
    tpMinute = minuteWheel.value();
    timeInline.dataset.value = `${pad2(tpHour)}:${pad2(tpMinute)}`;
    refreshTimeLook();
    if (placing || timeInline.hidden) return;
    timeDirty = true;
    clearTimeout(timeWriteTimer);
    timeWriteTimer = setTimeout(writeTime, 350);
}

// Faded (suggestion) or solid (saved), and whether the small x shows. Held back while a
// wheel is being moved, so nothing shifts under the finger.
function refreshTimeLook() {
    if (hourWheel.busy() || minuteWheel.busy()) return;
    timeInline.classList.toggle('ghost', !timeIsSet);
    clearBtn.style.visibility = timeIsSet ? 'visible' : 'hidden';      // keeps its space, so the digits never jump
    clearBtn.tabIndex = timeIsSet ? 0 : -1;
}

function writeTime() {
    // Still moving: wait for it to stop, so the save never interrupts the gesture.
    if (hourWheel.busy() || minuteWheel.busy()) { timeWriteTimer = setTimeout(writeTime, 200); return; }
    timeDirty = false;
    const mine = myStatusToday();
    if (!mine || mine.status !== 'later') return;
    const want = timeIsSet ? `${pad2(tpHour)}:${pad2(tpMinute)}` : null;
    // The wheels resting where they were put for a saved time they cannot show is not a change.
    const resting = /^\d\d:\d\d$/.test(mine.laterTime || '') ? toPickable(Number(mine.laterTime.slice(0, 2)) * 60 + Number(mine.laterTime.slice(3))) : null;
    const untouched = want && resting && want === `${pad2(resting.hour)}:${pad2(resting.minute)}`;
    if ((mine.laterTime || null) !== want && !untouched) setMine('later', want, Boolean(mine.backcountry), 0);
    else render();
}

// Bring the inline time in line with the status. `mine` is today's Later status, or null.
function updateTimeInline(mine) {
    const wasHidden = timeInline.hidden;
    timeInline.hidden = !mine;
    if (!mine) { timeDirty = false; ghostWasShowing = false; return; }
    // While the person is mid-scroll, or their change is about to be saved, leave it alone.
    if (!timeDirty && !hourWheel.busy() && !minuteWheel.busy()) {
        const saved = /^\d\d:\d\d$/.test(mine.laterTime || '') ? mine.laterTime : null;
        timeIsSet = Boolean(saved);
        let hour, minute;
        if (saved) {
            // A saved time the wheels cannot show (07:00 or 10:20 from an older build): the
            // wheels sit on the nearest one they can. The saved time itself is left alone
            // until the person moves the digits (see writeTime).
            ({ hour, minute } = toPickable(Number(saved.slice(0, 2)) * 60 + Number(saved.slice(3))));
        } else {
            ({ hour, minute } = defaultLaterTime());     // the suggestion: next quarter hour in Jackson
        }
        if (wasHidden || hour !== tpHour || minute !== tpMinute) {
            // Positioned instantly, with no animation, and without counting as a change.
            placing = true;
            hourWheel.preset(hour);
            minuteWheel.preset(minute);
            hourWheel.place();
            minuteWheel.place();
            placing = false;
        }
        placing = true;
        syncTime();
        placing = false;
    }
    refreshTimeLook();
    timeInline.setAttribute('aria-label', timeIsSet ? `Later at ${timeInline.dataset.value}` : `Suggested time ${timeInline.dataset.value}, not saved. Tap or scroll to use it`);
    // The suggestion has just appeared (status became Later, or the time was removed).
    const ghostNow = !timeIsSet;
    if (ghostNow && !ghostWasShowing) playRoll();
    ghostWasShowing = ghostNow;
}

// Tapping anywhere on a faded suggestion accepts it.
timeInline.addEventListener('click', (e) => {
    if (timeIsSet || e.target === clearBtn) return;
    timeIsSet = true;
    syncTime();
});

// The small x takes the time off again (back to plain Later, with the suggestion faded).
clearBtn.addEventListener('click', () => {
    const mine = myStatusToday();
    timeIsSet = false;
    timeDirty = false;
    clearTimeout(timeWriteTimer);
    if (mine && mine.status === 'later') setMine('later', null, Boolean(mine.backcountry), 0);
});

// Every time the faded suggestion appears, its digits roll in like a slot machine and
// settle on the suggested time, to show that they can be swiped. It is a CSS transform on
// the rows, not a real scroll, so no value changes and nothing is accepted or saved. Any
// touch, scroll or key stops it at once and the person's own movement takes over.
const wheelEls = [hourWheel.el, minuteWheel.el];
const stopRoll = () => wheelEls.forEach((w) => w.classList.remove('roll'));
function playRoll() {
    if (reducedMotion) return;
    stopRoll();
    void hourWheel.el.offsetWidth;              // restart the animation if it was mid-way
    wheelEls.forEach((w) => w.classList.add('roll'));
}
for (const w of wheelEls) {
    for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) w.addEventListener(type, stopRoll, { passive: true });
}
minuteWheel.el.addEventListener('animationend', stopRoll);     // the minute wheel finishes last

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
// If a listener is cut off (for example the sign-in token could not be refreshed while
// offline), what is on screen stays, and the listener is quietly attached again. Nobody
// is asked to reload or sign in again.

function listen(path, onData) {
    let delay = 5000;
    const attach = () => onValue(ref(db, path), (snapshot) => {
        delay = 5000;
        onData(snapshot.val() || {});
        if (statusesLoaded && namesLoaded) boardError = '';
        render();
    }, (err) => {
        console.warn(`Listener on /${path} stopped, retrying:`, err && err.code);
        if (cacheDate !== boardDay() && !(statusesLoaded && namesLoaded)) boardError = "Can't load the board. Retrying...";
        render();
        setTimeout(attach, delay);
        delay = Math.min(delay * 2, 60000);
    });
    attach();
}
listen('statuses', (value) => {
    statuses = value;
    statusesLoaded = true;
    recordSeen = true;
    // A change of your own that is still waiting to be saved stays on screen.
    if (pendingEntry && user) statuses = { ...statuses, [user.uid]: { ...pendingEntry, updatedAt: serverNow() } };
    followLaterTime(myStatusToday());
});
listen('names', (value) => { names = value; namesLoaded = true; });

onValue(ref(db, '.info/serverTimeOffset'), (snapshot) => {
    serverOffset = Number(snapshot.val()) || 0;
    render();
});

// ".info/connected" is false for a moment on every page load, so only say "offline"
// if it stays false for a few seconds.
// The WHY screen's preview must not wait for sign-in to start up. The live listeners above
// share one connection with Firebase Auth, and that connection is not opened until Auth has
// finished initialising; on a phone browser Auth first fetches Google's sign-in helper
// (apis.google.com), which on a slow network takes longer than the preview is willing to
// wait. /statuses and /names are public, so in a browser tab (never in the installed app)
// they are also read once over plain HTTPS, with no sign-in involved. Whatever arrives
// first is shown; the live listeners take over as soon as they deliver, and a failed read
// here changes nothing.
let earlyLoaded = false;        // the one-off public read has filled in statuses and names
if (SITUATION !== 'app') {
    const publicUrl = (path) => (EMULATOR
        ? `http://127.0.0.1:9000/${path}.json?ns=${EMULATOR_PROJECT}-default-rtdb`
        : `${firebaseConfig.databaseURL}/${path}.json`);
    const read = (path) => fetch(publicUrl(path)).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))));
    Promise.all([read('statuses'), read('names')]).then(([s, n]) => {
        if (statusesLoaded && namesLoaded) return;          // the live board got there first
        if (!statusesLoaded) {
            statuses = s && typeof s === 'object' ? s : {};
            if (pendingEntry && user) statuses = { ...statuses, [user.uid]: { ...pendingEntry, updatedAt: serverNow() } };
        }
        if (!namesLoaded) names = n && typeof n === 'object' ? n : {};
        if (!statusesLoaded) { recordSeen = true; followLaterTime(myStatusToday()); }
        earlyLoaded = true;
        render();
    }).catch(() => { /* the live listeners, the stored copy or the example cover it */ });
}

let offlineTimer = null;
onValue(ref(db, '.info/connected'), (snapshot) => {
    clearTimeout(offlineTimer);
    if (snapshot.val() === true) {
        showBanner('');
    } else {
        offlineTimer = setTimeout(() => showBanner('OFFLINE - RECONNECTING'), 5000);
    }
});

let profileRetryTimer = null;
let profileRetryDelay = 5000;
function watchProfile() {
    clearTimeout(profileRetryTimer);
    if (unsubscribeProfile) { unsubscribeProfile(); unsubscribeProfile = null; }
    if (!user) return;
    const uid = user.uid;
    unsubscribeProfile = onValue(ref(db, `profiles/${uid}`), (snapshot) => {
        profile = snapshot.val();
        profileLoaded = true;
        profileError = false;
        profileRetryDelay = 5000;
        saveProfile(uid, profile);
        render();
        // The name is asked for once: the very first sign-in on this account. After that
        // it lives in the database, so every other device already has it.
        if (!profile && !obOpen && !$('name-modal').classList.contains('active')) openNameSheet();
    }, (err) => {
        // Keep showing the name we already know and try again quietly. Only with nothing
        // to show does the row say so (tap to retry).
        console.warn('Profile listener stopped, retrying:', err && err.code);
        if (!profile) profileError = true;
        render();
        profileRetryTimer = setTimeout(watchProfile, profileRetryDelay);
        profileRetryDelay = Math.min(profileRetryDelay * 2, 60000);
    });
}

onAuthStateChanged(auth, (nextUser) => {
    user = nextUser;
    authReady = true;
    // Start from the name remembered on this device, if it belongs to this account.
    const known = user && cachedProfile && cachedProfile.uid === user.uid ? cachedProfile : null;
    profile = known ? { name: known.name, nameKey: known.nameKey } : null;
    profileLoaded = Boolean(known);
    profileError = false;
    if (user) {
        if ($('auth-modal').classList.contains('active')) closeSheets();
    } else {
        // Signed out (only ever by the person's own choice): forget the remembered name.
        saveProfile(null, null);
        $('name-modal').classList.remove('active');
        $('settings-modal').classList.remove('active');
    }
    watchProfile();
    render();
    for (; pendingTaps > 0; pendingTaps -= 1) if (user && profile) cycleStatus();
});

// Keep "today" honest: re-check when the tab comes back, and on a slow tick so the board
// empties itself when the board day rolls over (17:00 in Jackson; the tick also refreshes "5m ago").
document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
window.addEventListener('pageshow', render);
setInterval(() => {
    if (document.hidden && boardDay() === lastRenderedDate) return;
    render();
}, 30000);

// ---------------------------------------------------------------------------
// Service worker (installable, opens without a connection, updates itself quietly)
// ---------------------------------------------------------------------------
// A new version downloads in the background and waits. It takes over when the app is in
// the background or the next time it is opened; the page is never reloaded and nobody is
// asked to do anything.

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js', { scope: './' }).then((reg) => {
            const applyWhenHidden = () => { if (document.hidden && reg.waiting) reg.waiting.postMessage('activate'); };
            reg.addEventListener('updatefound', () => {
                if (reg.installing) reg.installing.addEventListener('statechange', applyWhenHidden);
            });
            document.addEventListener('visibilitychange', () => {
                if (document.hidden) applyWhenHidden(); else reg.update().catch(() => {});
            });
            applyWhenHidden();
        }).catch((err) => console.warn('Service worker not registered:', err));
    });
}

// ---------------------------------------------------------------------------
// Guided install + setup (one step per full-screen card)
// ---------------------------------------------------------------------------
// In a phone browser the cards walk through installing to the home screen. Sign-in is
// deliberately not offered there: on iPhone a home-screen app keeps its own storage, so
// signing in to the Safari tab would not carry over. The installed app then picks up
// with: sign in -> board name -> first status -> done.

const obEl = $('onboard');
const ob = {
    title: $('ob-title'), sub: $('ob-sub'), visual: $('ob-visual'),
    note: $('ob-note'), message: $('ob-message'), primary: $('ob-primary'), exit: $('ob-exit'),
    back: $('ob-back'), arrow: $('ob-arrow'),
};
const SITE_URL = location.origin + location.pathname;
const ALREADY_INSTALLED = 'Already installed? Open SKISTATUS from your home screen.';

// Drawn icons (inline SVG, so nothing extra to download).
const ICON_SHARE = '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M24 29V5M15 13l9-9 9 9"/><path d="M17 19h-6v24h26V19h-6"/></svg>';
const ICON_ADD = '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="7" width="34" height="34" rx="7"/><path d="M24 15v18M15 24h18"/></svg>';
const ICON_DOTS = '<svg viewBox="0 0 48 48" fill="currentColor" aria-hidden="true"><circle cx="24" cy="10" r="4"/><circle cx="24" cy="24" r="4"/><circle cx="24" cy="38" r="4"/></svg>';
const ICON_INSTALL = '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="12" y="4" width="24" height="40" rx="4"/><path d="M24 14v14M18 23l6 6 6-6"/></svg>';
const APP_ICON = '<div class="ob-app"><img src="icons/icon-192.png" alt="" width="84" height="84"><span>SKISTATUS</span></div>';

function saveOnboard(patch) {
    onboard = { ...onboard, ...patch };
    try { localStorage.setItem(ONBOARD_KEY, JSON.stringify(onboard)); } catch (e) { /* private mode: just not remembered */ }
}

function myStatusToday() {
    const s = user && statuses[user.uid];
    return s && s.date === boardDay() && STATUSES.includes(s.status) ? s : null;
}

// Which card applies right now. Browser paths resume from the remembered step; the
// in-app path is worked out from what is actually true (signed in? named? posted?).
function onboardStep() {
    switch (SITUATION) {
        case 'ios-safari': return (onboard.step || 0) >= 1 ? 'ios-open' : onboard.why ? 'ios-install' : 'why';
        case 'ios-other':
        case 'android-other': return 'open-browser';
        case 'android': return (onboard.step || 0) >= 1 ? 'android-open' : onboard.why ? 'android-install' : 'why';
        case 'desktop': return onboard.why ? 'desktop' : 'why';
        default:
            if (!authReady) return null;
            if (!user) return 'signin';
            if (profileError || !profileLoaded) return null;
            if (profile) return 'finished';                // signed in and named: nothing left to do
            return namesLoaded ? 'name' : null;            // wait for the list of taken names
    }
}

// Fill the card. Everything not passed is cleared, so no step leaks into the next.
function setCard({ step, title, sub = '', visual = '', notes = [], primary = null, disabled = false,
    action = null, arrow = '', back = null, exit = 'Just look at the board' }) {
    obEl.dataset.step = step;
    ob.title.textContent = title;
    ob.sub.textContent = sub;
    ob.sub.hidden = !sub;
    if (typeof visual === 'string') ob.visual.innerHTML = visual; else ob.visual.replaceChildren(visual);
    ob.visual.hidden = !visual;
    ob.note.replaceChildren(...notes.map((text) => { const p = document.createElement('p'); p.textContent = text; return p; }));
    ob.primary.hidden = !primary;
    ob.primary.textContent = primary || '';
    ob.primary.disabled = disabled;
    obPrimaryAction = action;
    ob.arrow.className = arrow ? `ob-arrow ${arrow}` : 'ob-arrow';
    ob.arrow.hidden = !arrow;
    ob.back.style.visibility = back ? 'visible' : 'hidden';
    obBackAction = back;
    ob.exit.hidden = !exit;
    ob.exit.textContent = exit || '';
}

const goToStep = (step) => { saveOnboard({ step }); renderOnboard(); };

// ---------------------------------------------------------------------------
// The two install screens: WHY (what the app is, with a made-up sample board) and, on
// iPhone, HOW (the two or three buttons to tap, as big icons).
// ---------------------------------------------------------------------------
const ICON_MORE = '<svg viewBox="0 0 48 48" fill="currentColor" aria-hidden="true"><circle cx="10" cy="24" r="4"/><circle cx="24" cy="24" r="4"/><circle cx="38" cy="24" r="4"/></svg>';
// HOW, per variant: whether Share may also sit behind the three dots or the stacked squares, and where to look for it.
const IOS_HOW = {
    safari: { dots: true, where: 'at the bottom of Safari' },
    top: { dots: false, where: 'at the top right' },
};
// Three rounded squares stacked on each other: the button some Safari layouts put to the
// left of the address bar. Its menu holds Share.
const ICON_STACK = '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<rect x="18" y="18" width="24" height="24" rx="5"/><path d="M34 12H16a4 4 0 0 0-4 4v18"/><path d="M28 6H10a4 4 0 0 0-4 4v18"/></svg>';
// Made-up people, so nobody mistakes the preview for the real board.
const SAMPLE_BOARD = [['skiing', 'ALEX', 'SKIING'], ['later', 'SAM', '@ 10:30'], ['working', 'JO', 'WORKING']];

// The WHY screen's board. It shows today's REAL board (up to three people and a count)
// when there is one, because "your friends are on here" is the reason to install. The
// made-up example is the fallback: nobody has posted today, the read failed, or it has
// taken more than WHY_WAIT_MS. The screen never waits on the network, and a stored copy
// of today's board is used at once.
const WHY_WAIT_MS = 1500;
const WHY_ORDER = { skiing: 0, later: 1, working: 2 };
let whyMode = '';               // what the WHY board is showing: '' (undecided), 'real' or 'example'
let whyShown = '';              // the rows painted, to skip repaints that change nothing
let whyTimer = null;

function whyRow(status, name, text, backcountry, note = '') {
    const row = document.createElement('div');
    row.className = 'ob-sample-row';
    const who = document.createElement('span');
    who.className = 'ob-sample-name';
    who.textContent = name;                               // people type their own names: text only, never HTML
    row.append(indicator({ status, backcountry }), who, flap(text, true));     // the tiles flip once, then stay still
    if (note) { row.classList.add('has-note'); row.append(noteLine(note, 'user-note ob-sample-note')); }
    return row;
}

function paintWhyExample(board) {
    whyMode = 'example';
    board.className = 'ob-sample';
    board.setAttribute('aria-label', 'Example board: Alex is skiing, Sam is skiing later at 10:30, Jo is working');
    const tag = document.createElement('span');
    tag.className = 'ob-sample-tag';
    tag.textContent = 'EXAMPLE';
    board.replaceChildren(tag, ...SAMPLE_BOARD.map(([status, name, text]) => whyRow(status, name, text, false)));
}

function paintWhyReal(board, rows) {
    const time = (s) => (s.status === 'later' && /^\d\d:\d\d$/.test(s.laterTime || '') ? s.laterTime : '');
    // skiing first, then later (earliest time first, no time last), then working
    const sorted = rows.map(([, s]) => s).sort((a, b) => WHY_ORDER[a.status] - WHY_ORDER[b.status]
        || (time(a) || '99').localeCompare(time(b) || '99') || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    const onHill = sorted.filter((s) => s.status !== 'working').length;
    const top = sorted.slice(0, 3);
    const shown = JSON.stringify([top.map((s) => [s.name, signatureOf(s), noteOf(s)]), onHill]);
    if (whyMode === 'real' && shown === whyShown) return;
    whyMode = 'real';
    whyShown = shown;
    board.className = 'ob-sample real';
    board.setAttribute('aria-label', "Today's board");
    const count = document.createElement('p');
    count.className = 'ob-sample-count';
    count.textContent = onHill > 0 ? `${onHill} on the hill today` : 'Nobody on the hill yet today';
    board.replaceChildren(...top.map((s) => whyRow(s.status, s.name,
        s.status === 'later' ? (time(s) ? `@ ${time(s)}` : 'LATER') : s.status.toUpperCase(), s.backcountry, noteOf(s))), count);
}

// Called when the WHY card is built and again whenever board data arrives.
function updateWhy() {
    const board = document.getElementById('ob-why-board');
    if (!board || whyMode === 'example') return;          // once the example is up it stays (no late jump)
    const today = boardDay();
    const live = statusesLoaded && namesLoaded && !boardError;
    if (!live && !earlyLoaded && cacheDate !== today) return;      // nothing known yet: the timer decides
    const rows = todaysRows(today);
    if (rows.length) paintWhyReal(board, rows);
    // "Really nobody today" is only taken from the live board: the early read has no server
    // clock yet, so on a phone with the wrong date it could look empty when it is not.
    else if (live) paintWhyExample(board);
}

function buildWhy() {
    const wrap = document.createElement('div');
    wrap.className = 'ob-why';
    const board = document.createElement('div');
    board.id = 'ob-why-board';
    board.className = 'ob-sample waiting';                // keeps its space while undecided
    board.setAttribute('role', 'img');
    const pitch = document.createElement('p');
    pitch.className = 'ob-pitch';
    pitch.textContent = 'Tap your dot to tell your crew.';
    wrap.append(board, pitch);
    whyMode = '';
    whyShown = '';
    clearTimeout(whyTimer);
    whyTimer = setTimeout(() => { if (!whyMode && board.isConnected) paintWhyExample(board); }, WHY_WAIT_MS);
    return wrap;
}

function buildHow(variant) {
    const { dots, where } = IOS_HOW[variant];
    const wrap = document.createElement('div');
    wrap.className = 'ob-how';
    // "Share it like a text" is something everyone has done; the icons show what the
    // Share button looks like in their browser. No arrow: the button is not always in
    // the same place (see IOS_VARIANT).
    wrap.innerHTML = `<p class="ob-lead">Share this page like you're texting it to a friend</p>`
        + `<div class="ob-look"><div class="ob-icons">`
        + `<span class="ob-share-glyph">${ICON_SHARE}</span><span class="sr-only">the Share button</span>`
        + (dots ? `<span class="ob-or">or</span><span class="ob-safari-dots">${ICON_MORE}</span><span class="sr-only">the three dots</span>`
            + `<span class="ob-or">or</span><span class="ob-safari-stack">${ICON_STACK}</span><span class="sr-only">the stacked squares</span>` : '')
        + `</div><p class="ob-where">${where}</p></div>`
        + `<p class="ob-then">then tap ${ICON_ADD} Add to Home Screen</p>`;
    // People tap the drawn icons on this page instead of the browser's real button. A tap
    // anywhere on the instructions goes nowhere: the icons and the "at the bottom" line
    // light up for a moment, to say "look for these there".
    const look = wrap.querySelector('.ob-look');
    let timer = null;
    wrap.addEventListener('click', () => {
        look.classList.remove('pulse');
        void look.offsetWidth;                            // restart the pulse if it was mid-way
        look.classList.add('pulse');
        clearTimeout(timer);
        timer = setTimeout(() => look.classList.remove('pulse'), 1800);
    });
    return wrap;
}

// WHY screen button. No tap count on iPhone: how many taps it takes depends on a Safari
// setting the page cannot read.
const WHY_BUTTON = SITUATION === 'ios-safari' ? 'GET IT'
    : SITUATION === 'android' ? 'GET THE APP'
    : 'ADD TO HOME SCREEN';
// On Android it is Chrome's real install prompt when Chrome offers one.
function whyNext() {
    saveOnboard({ why: true });
    if (SITUATION === 'android' && installPrompt) { androidInstall(); return; }
    renderOnboard();
}

function renderOnboard() {
    if (!obOpen) return;
    const step = onboardStep();
    if (!step) return;                       // still loading: leave the current card alone
    if (step === 'finished') {
        // Signed in with a name: straight to the board (its dot pulses to show where to tap).
        saveOnboard({ done: true });
        closeOnboard();
        return;
    }
    // Only rebuild when the card really changes (a rebuild would wipe a half-typed name).
    const variant = step === 'android-install' ? (installPrompt ? 'prompt' : androidWaited ? 'manual' : 'wait')
        : step === 'open-browser' ? String(obCopied) : '';
    const key = `${step}/${variant}`;
    if (key === obShown) return;
    if (obShown.split('/')[0] !== step) setMessage(ob.message, '');
    obShown = key;

    switch (step) {
        case 'why':
            // First screen everywhere the app is not installed yet: what it is, in one look.
            setCard({ step, title: 'SKISTATUS', sub: "See who's on the hill, and when.", visual: buildWhy(),
                primary: WHY_BUTTON, action: whyNext,
                exit: SITUATION === 'desktop' ? 'Use it here anyway' : 'Just look at the board' });
            updateWhy();
            break;
        case 'ios-install': {
            // HOW: the instruction in the top half (the share sheet covers the bottom half),
            // and only quiet links below.
            setCard({ step, title: 'ADD TO HOME SCREEN', visual: buildHow(IOS_VARIANT) });
            const added = document.createElement('button');
            added.type = 'button';
            added.id = 'ob-added';
            added.className = 'link-btn';
            added.textContent = 'Added it? Open SKISTATUS from your home screen';
            added.addEventListener('click', () => goToStep(1));
            ob.note.replaceChildren(added);
            break;
        }
        case 'ios-open':
            setCard({ step, title: 'NOW OPEN SKISTATUS', sub: 'It is on your home screen.',
                visual: APP_ICON, notes: ['You sign in inside the app, not in this tab.'], back: () => goToStep(0) });
            break;
        case 'open-browser': {
            const browser = SITUATION === 'ios-other' ? 'Safari' : 'Chrome';
            const url = document.createElement('div');
            url.className = 'ob-url';
            url.textContent = SITE_URL;
            setCard({ step, title: `OPEN THIS IN ${browser.toUpperCase()}`,
                sub: `Installing only works from ${browser}.`, visual: url,
                notes: [`Copy the link, open ${browser}, paste it in the address bar.`, ALREADY_INSTALLED],
                primary: obCopied ? 'COPIED' : 'COPY LINK', action: copyLink });
            ob.primary.classList.toggle('copied', obCopied);
            break;
        }
        case 'android-install':
            if (installPrompt) {
                setCard({ step, title: 'INSTALL SKISTATUS', sub: 'One tap puts it on your home screen.',
                    visual: `<div class="ob-tile">${ICON_INSTALL}</div>`, notes: [ALREADY_INSTALLED],
                    primary: 'INSTALL', action: androidInstall });
            } else if (!androidWaited) {
                setCard({ step, title: 'INSTALL SKISTATUS', sub: 'One tap puts it on your home screen.',
                    visual: `<div class="ob-tile">${ICON_INSTALL}</div>`, notes: [ALREADY_INSTALLED],
                    primary: 'CHECKING...', disabled: true });
            } else {
                // Chrome never offered its install prompt: usually because the app is already
                // installed, sometimes because Chrome has not decided yet. Show the manual way.
                setCard({ step, title: 'TAP THE MENU, THEN INSTALL APP',
                    sub: 'Looks like it may already be installed. Open it from your home screen.',
                    visual: `<div class="ob-menu" aria-hidden="true"><div class="ob-menu-row on">Chrome menu, top right${ICON_DOTS}</div>`
                        + `<div class="ob-menu-row on">Install app${ICON_INSTALL}</div><div class="ob-menu-row">or: Add to Home screen</div></div>`,
                    primary: 'I DID IT', action: () => goToStep(1), arrow: 'top' });
            }
            break;
        case 'android-open':
            setCard({ step, title: 'INSTALLED.', sub: 'Open SKISTATUS from your home screen.',
                visual: APP_ICON, notes: ['You sign in inside the app, not in this tab.'], back: () => goToStep(0) });
            break;
        case 'desktop':
            setCard({ step, title: 'MADE FOR YOUR PHONE', sub: "Scan this with your phone's camera.",
                visual: `<img class="ob-qr" src="icons/qr.svg" alt="QR code for ${SITE_URL}" width="220" height="220">`,
                notes: [SITE_URL.replace(/^https?:\/\//, '')], exit: 'Use it here anyway' });
            break;
        case 'signin':
            setCard({ step, title: ON_PHONE_APP ? 'INSTALLED.' : 'SIGN IN', sub: ON_PHONE_APP ? 'Now sign in.' : 'Sign in to post your status.',
                visual: APP_ICON, primary: 'CONTINUE WITH GOOGLE', action: () => googleSignIn(ob.message) });
            break;
        case 'name': {
            const wrap = document.createElement('div');
            wrap.className = 'ob-form';
            const input = document.createElement('input');
            Object.assign(input, { type: 'text', id: 'ob-name-input', maxLength: 20, placeholder: 'Your name',
                autocomplete: 'nickname', spellcheck: false, value: suggestName() });      // Google first name, tidied to the name rules
            input.setAttribute('aria-label', 'Board name');
            input.setAttribute('autocapitalize', 'words');
            const save = () => saveName(input.value, ob.message, ob.primary);
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
            wrap.append(input);
            setCard({ step, title: 'YOUR BOARD NAME', sub: 'This is how your friends see you. Change it if you like.',
                visual: wrap, notes: ["1-20 characters. Letters, numbers, spaces and . - '"], primary: 'CONTINUE', action: save });
            // Someone already has that first name: say so now, and leave the field to edit.
            const holder = input.value && names[nameKeyOf(input.value)];
            if (holder && holder !== user.uid) setMessage(ob.message, 'That name is taken. Try another.');
            break;
        }
    }
    if (step !== 'open-browser') ob.primary.classList.remove('copied');
}

function openOnboard() {
    closeSheets();
    obOpen = true;
    obShown = '';
    obEl.hidden = false;
    document.body.classList.add('ob-open');
    renderOnboard();
}

function closeOnboard() {
    obOpen = false;
    obEl.hidden = true;
    document.body.classList.remove('ob-open');
    render();
}

// Open by itself on a first visit. Finishing or leaving is remembered.
function maybeAutoOpenOnboard() {
    if (obOpen || onboard.done || onboard.exited) return;
    if (SITUATION !== 'app') {
        if (!obAutoTried) { obAutoTried = true; openOnboard(); }
        return;
    }
    if (!authReady || (user && !profileLoaded) || profileError) return;      // not known yet
    if (!onboard.started) {
        // Someone already set up before this flow existed: nothing to walk them through.
        if (user && profile) { saveOnboard({ done: true }); return; }
        saveOnboard({ started: true });
    }
    openOnboard();
}

// Put text on the clipboard. Returns true if it worked.
async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch (err) {
        // Older in-app browsers: select-and-copy through a temporary text box.
        const box = document.createElement('textarea');
        box.value = text;
        box.setAttribute('readonly', '');
        box.style.position = 'fixed';
        box.style.opacity = '0';
        document.body.append(box);
        box.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { /* fall through */ }
        box.remove();
        return ok;
    }
}

// Invite (bottom-left corner): the phone's own share sheet where there is one, otherwise
// the link is copied. Cancelling the share sheet is not a failure, so nothing is copied then.
const SHARE = { title: 'SKISTATUS', text: "See who's on the hill, and when.", url: 'https://y-datafinder.github.io/Ski-Status/' };
const inviteBtn = $('invite-btn');
let inviteTimer = null;
inviteBtn.addEventListener('click', async () => {
    if (navigator.share) {
        try { await navigator.share(SHARE); return; } catch (err) {
            if (err && err.name === 'AbortError') return;        // the person closed the share sheet
        }
    }
    const ok = await copyText(SHARE.url);
    inviteBtn.textContent = ok ? 'LINK COPIED' : 'COULD NOT COPY';
    clearTimeout(inviteTimer);
    inviteTimer = setTimeout(() => { inviteBtn.textContent = 'INVITE'; }, 2000);
});

async function copyLink() {
    if (!(await copyText(SITE_URL))) {
        setMessage(ob.message, 'Could not copy. Press and hold the link above to copy it.');
        return;
    }
    obCopied = true;
    renderOnboard();
}

async function androidInstall() {
    const prompt = installPrompt;
    if (!prompt) return;
    prompt.prompt();
    const choice = await prompt.userChoice.catch(() => null);
    installPrompt = null;                    // a prompt can only be used once
    if (choice && choice.outcome === 'accepted') {
        saveOnboard({ step: 1 });
    } else {
        androidWaited = true;                // declined: show the menu route instead
    }
    renderOnboard();
}

ob.primary.addEventListener('click', () => { if (obPrimaryAction) obPrimaryAction(); });
ob.back.addEventListener('click', () => { if (obBackAction) obBackAction(); });
ob.exit.addEventListener('click', () => { saveOnboard({ exited: true }); closeOnboard(); });
$('how-install-btn').hidden = SITUATION === 'app';
$('how-install-btn').addEventListener('click', openOnboard);

// Android Chrome announces that the app can be installed; "appinstalled" confirms it happened.
window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    renderOnboard();
});
window.addEventListener('appinstalled', () => {
    installPrompt = null;
    if (SITUATION === 'android') saveOnboard({ step: 1 });
    renderOnboard();
});
// No prompt after a few seconds: stop waiting and show the manual steps.
setTimeout(() => { androidWaited = true; renderOnboard(); }, 4000);

// First paint: whatever was on the board last time, before any network answer.
render();
