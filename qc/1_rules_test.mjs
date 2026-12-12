// Rules QC: runs database.rules.json through the Firebase Local Emulator Suite over REST.
// No dependencies (Node 18+ fetch). Never touches the live project.
//
//   npx firebase-tools emulators:start --only auth,database --project demo-skistatus
//   node qc/1_rules_test.mjs
//
const PROJECT = 'demo-skistatus';
const NS = `${PROJECT}-default-rtdb`;
const AUTH = 'http://127.0.0.1:9099';
const DB = 'http://127.0.0.1:9000';

let passed = 0, failed = 0;
function check(label, ok, detail = '') {
    if (ok) { passed++; console.log(`PASS  ${label}`); }
    else { failed++; console.log(`FAIL  ${label} ${detail}`); }
}

async function signUp(email) {
    const r = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'emulator-only-pw', returnSecureToken: true }),
    });
    const j = await r.json();
    if (!j.idToken) throw new Error('signUp failed: ' + JSON.stringify(j));
    return { uid: j.localId, token: j.idToken };
}

// Returns the HTTP status of a database call. token=null means unauthenticated.
async function db(method, path, body, token) {
    const q = new URLSearchParams({ ns: NS });
    if (token) q.set('auth', token);
    const r = await fetch(`${DB}/${path}.json?${q}`, {
        method, headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: await r.json().catch(() => null) };
}
const ok = (r) => r.status === 200;
const denied = (r) => r.status === 401 || r.status === 403;

const TS = { '.sv': 'timestamp' };
const status = (name, extra = {}) => ({ name, status: 'skiing', backcountry: false, date: '2026-12-10', updatedAt: TS, ...extra });
// Claim a name the way the app does: one multi-path update at the root.
const claim = (u, name, key = name.toLowerCase().replace(/\./g, ',')) =>
    db('PATCH', '', { [`names/${key}`]: u.uid, [`profiles/${u.uid}`]: { name, nameKey: key } }, u.token);

// Start clean (owner token bypasses rules; emulator only).
await fetch(`${DB}/.json?ns=${NS}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: 'null' });
await fetch(`${AUTH}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });

const a = await signUp('a@example.com');
const b = await signUp('b@example.com');

// ---- reads
check('public can read /statuses', ok(await db('GET', 'statuses')));
check('public can read /names', ok(await db('GET', 'names')));
check('public cannot read /profiles', denied(await db('GET', 'profiles')));
check('public cannot read root', denied(await db('GET', '')));
check('public cannot read old /users', denied(await db('GET', 'users')));
check('public cannot read old /metadata', denied(await db('GET', 'metadata')));
check('signed-in cannot read old /users', denied(await db('GET', 'users', undefined, a.token)));

// ---- names + profiles
check('status write before having a profile denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben'), a.token)));
check('A claims name "Ben" (names + profile in one update)', ok(await claim(a, 'Ben')));
check('A can read own profile', ok(await db('GET', `profiles/${a.uid}`, undefined, a.token)));
check('B cannot read A profile', denied(await db('GET', `profiles/${a.uid}`, undefined, b.token)));
check('B cannot claim "ben" (taken, case-insensitive key)', denied(await claim(b, 'BEN')));
check('B cannot overwrite names/ben directly', denied(await db('PUT', 'names/ben', b.uid, b.token)));
check('B cannot delete names/ben', denied(await db('DELETE', 'names/ben', undefined, b.token)));
check('B cannot register a name under A uid', denied(await db('PATCH', '', { 'names/zed': a.uid, [`profiles/${b.uid}`]: { name: 'Zed', nameKey: 'zed' } }, b.token)));
check('B cannot write profile without owning the name key', denied(await db('PUT', `profiles/${b.uid}`, { name: 'Ben', nameKey: 'ben' }, b.token)));
check('B cannot write A profile', denied(await db('PUT', `profiles/${a.uid}`, { name: 'Ben', nameKey: 'ben' }, b.token)));
check('B cannot claim a bare name with no profile', denied(await db('PUT', 'names/squat', b.uid, b.token)));
check('name with bad characters denied', denied(await claim(b, 'Bad<Name>', 'bad<name>')));
check('21-char name denied', denied(await claim(b, 'A'.repeat(21))));
check('nameKey that is not the lowercased name denied', denied(await claim(b, 'Marko', 'somethingelse')));
check('profile with extra field denied', denied(await db('PATCH', '', { 'names/marko': b.uid, [`profiles/${b.uid}`]: { name: 'Marko', nameKey: 'marko', admin: true } }, b.token)));
check('unauthenticated cannot claim a name', denied(await db('PUT', 'names/anon', 'x')));
check('B claims "Marko"', ok(await claim(b, 'Marko')));
check('name with dot/apostrophe/hyphen ok (rename, old key released)', ok(await db('PATCH', '', {
    'names/marko': null, "names/j,r, o'neil-x": b.uid, [`profiles/${b.uid}`]: { name: "J.R. O'Neil-X", nameKey: "j,r, o'neil-x" } }, b.token)));
check('released name "marko" is gone', (await db('GET', 'names/marko')).json === null);
check('B renames back to "Marko"', ok(await db('PATCH', '', {
    "names/j,r, o'neil-x": null, 'names/marko': b.uid, [`profiles/${b.uid}`]: { name: 'Marko', nameKey: 'marko' } }, b.token)));

// ---- statuses
check('A writes own status', ok(await db('PUT', `statuses/${a.uid}`, status('Ben'), a.token)));
check('A writes later + laterTime 13:30', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'later', laterTime: '13:30' }), a.token)));
check('A writes later with no time', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'later' }), a.token)));
check('A writes working + backcountry', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'working', backcountry: true }), a.token)));
check('B cannot write A status', denied(await db('PUT', `statuses/${a.uid}`, status('Ben'), b.token)));
check('B cannot delete A status', denied(await db('DELETE', `statuses/${a.uid}`, undefined, b.token)));
check('unauthenticated cannot write a status', denied(await db('PUT', `statuses/${a.uid}`, status('Ben'))));
check('B cannot post under A name', denied(await db('PUT', `statuses/${b.uid}`, status('Ben'), b.token)));
for (const bad of ['25:00', '1:30', '13:60', '1330', '13:30pm', '']) {
    check(`bad laterTime "${bad}" denied`, denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'later', laterTime: bad }), a.token)));
}
check('laterTime as number denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'later', laterTime: 1330 }), a.token)));
// Since build 2026-12-11d the day's time may stay on the record under any status (only Later shows it).
check('laterTime kept with status skiing ok', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { laterTime: '13:30' }), a.token)));
check('laterTime kept with status working (+ note, backcountry) ok', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'working', laterTime: '09:00', note: 'desk till 3', backcountry: true }), a.token)));
for (const bad of ['25:00', '1:30', '13:60', '']) {
    check(`bad laterTime "${bad}" still denied with status skiing`, denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { laterTime: bad }), a.token)));
}
check('laterTime as number still denied with status working', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'working', laterTime: 1330 }), a.token)));
check('the record still holds the last good kept time', (await db('GET', `statuses/${a.uid}/laterTime`)).json === '09:00');
check('older builds: skiing with no laterTime still ok (the time is dropped)', ok(await db('PUT', `statuses/${a.uid}`, status('Ben'), a.token)) && (await db('GET', `statuses/${a.uid}/laterTime`)).json === null);
check('a status dated tomorrow ok (posted after 17:00; the date rule is format-only)', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { date: '2026-12-11' }), a.token)));
check('unknown status value denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'napping' }), a.token)));
check('old status value "free" denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'free' }), a.token)));
check('bad date denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { date: '12/10/2026' }), a.token)));
check('non-boolean backcountry denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { backcountry: 'yes' }), a.token)));
check('extra field denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { token: 'abc' }), a.token)));
check('missing field (no date) denied', denied(await db('PUT', `statuses/${a.uid}`, { name: 'Ben', status: 'skiing', backcountry: false, updatedAt: TS }, a.token)));
check('client-chosen updatedAt denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { updatedAt: 12345 }), a.token)));
// ---- the one-line note (1..32 characters, on the owner's own status)
check('A writes a status with a note', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { note: 'tram laps' }), a.token)));
check('note of exactly 32 characters ok', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { note: 'x'.repeat(32) }), a.token)));
check('note under later + time ok', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'later', laterTime: '13:30', note: 'thunder till 2' }), a.token)));
check('note under working ok', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'working', note: 'desk till 3' }), a.token)));
check('33-character note denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { note: 'x'.repeat(33) }), a.token)));
check('empty note denied (no note = no field)', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { note: '' }), a.token)));
check('note as number denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { note: 42 }), a.token)));
check('note as boolean denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { note: true }), a.token)));
check('note as object denied', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { note: { a: 'b' } }), a.token)));
check('B cannot write a note onto A status', denied(await db('PUT', `statuses/${a.uid}/note`, 'hacked', b.token)));
check('B cannot replace A status to add a note', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { note: 'hacked' }), b.token)));
check('unauthenticated cannot write a note', denied(await db('PUT', `statuses/${a.uid}/note`, 'anon')));
check('a note with no status under it denied', denied(await db('PUT', `statuses/${b.uid}/note`, 'no status yet', b.token)));
check('note with a bad date denied (same date rule)', denied(await db('PUT', `statuses/${a.uid}`, status('Ben', { note: 'tram laps', date: '12/10/2026' }), a.token)));
check('A status still carries the last good note', (await db('GET', `statuses/${a.uid}/note`)).json === 'desk till 3');
check('A can remove the note by saving the status without it', ok(await db('PUT', `statuses/${a.uid}`, status('Ben'), a.token)) && (await db('GET', `statuses/${a.uid}/note`)).json === null);
check('A can delete own status', ok(await db('DELETE', `statuses/${a.uid}`, undefined, a.token)));

// ---- attacks found in review (A = "Ben" with no status, B = "Marko")
const rename = (u, oldKey, name, extra = {}) => {
    const key = name.toLowerCase().replace(/\./g, ',');
    return db('PATCH', '', { [`names/${oldKey}`]: null, [`names/${key}`]: u.uid, [`profiles/${u.uid}`]: { name, nameKey: key }, ...extra }, u.token);
};
// 1. freeing a name that is still in use
check('cannot delete own name while profile still points at it', denied(await db('DELETE', 'names/ben', undefined, a.token)));
// 2. holding more than one name
check('cannot take a second name without releasing the first', denied(await db('PATCH', '', { 'names/ben2': a.uid, [`profiles/${a.uid}`]: { name: 'Ben2', nameKey: 'ben2' } }, a.token)));
check('still exactly one name held by A', JSON.stringify(Object.entries((await db('GET', 'names')).json).filter(([, v]) => v === a.uid).map(([k]) => k)) === '["ben"]');
// 5. sloppy names
for (const bad of ['Bob ', ' Bob', '   ', '...', "-'", 'Bo  b']) {
    check(`name "${bad}" denied`, denied(await rename(b, 'marko', bad)));
}
check('empty name denied', denied(await db('PUT', `profiles/${b.uid}`, { name: '', nameKey: '' }, b.token)));
check('B is still "Marko" after the bad renames', (await db('GET', `profiles/${b.uid}/name`, undefined, b.token)).json === 'Marko' && (await db('GET', 'names/marko')).json === b.uid);
check('writing profile name alone (key no longer matches) denied', denied(await db('PUT', `profiles/${a.uid}/name`, 'Zed', a.token)));
check('writing profile nameKey alone denied', denied(await db('PUT', `profiles/${a.uid}/nameKey`, 'marko', a.token)));
check('case-only rename ben -> BEN ok (same key)', ok(await db('PUT', `profiles/${a.uid}`, { name: 'BEN', nameKey: 'ben' }, a.token)));
check('and back to Ben', ok(await db('PUT', `profiles/${a.uid}`, { name: 'Ben', nameKey: 'ben' }, a.token)));
// 3. status left showing a name that has been given up
check('A posts a status as Ben', ok(await db('PUT', `statuses/${a.uid}`, status('Ben', { status: 'later', laterTime: '13:30' }), a.token)));
check('rename that leaves the status under the old name denied', denied(await rename(a, 'ben', 'Bob')));
check('case-only rename that leaves the status under the old spelling denied', denied(await db('PUT', `profiles/${a.uid}`, { name: 'BEN', nameKey: 'ben' }, a.token)));
check('changing only the status name denied', denied(await db('PUT', `statuses/${a.uid}/name`, 'Marko', a.token)));
check('rename that carries the status name along ok', ok(await rename(a, 'ben', 'Bob', { [`statuses/${a.uid}/name`]: 'Bob' })));
check('"ben" is free again and B could not be shadowed: status says Bob', (await db('GET', 'names/ben')).json === null && (await db('GET', `statuses/${a.uid}/name`)).json === 'Bob');
check('flipping status to skiing while laterTime remains ok (the time rides along)', ok(await db('PUT', `statuses/${a.uid}/status`, 'skiing', a.token)) && (await db('GET', `statuses/${a.uid}/laterTime`)).json === '13:30');
check('B cannot write a laterTime onto A status', denied(await db('PUT', `statuses/${a.uid}/laterTime`, '10:00', b.token)));
// 4. profile delete must not orphan the name or the status
check('profile delete that keeps the name reserved denied', denied(await db('DELETE', `profiles/${a.uid}`, undefined, a.token)));
check('profile + name delete that leaves a status behind denied', denied(await db('PATCH', '', { 'names/bob': null, [`profiles/${a.uid}`]: null }, a.token)));
check('full account wipe (status, name, profile together) ok', ok(await db('PATCH', '', { 'names/bob': null, [`profiles/${a.uid}`]: null, [`statuses/${a.uid}`]: null }, a.token)));
check('nothing of A left behind', !Object.values((await db('GET', 'names')).json || {}).includes(a.uid) && (await db('GET', `statuses/${a.uid}`)).json === null);
check('A can start again as "Ben"', ok(await claim(a, 'Ben')));

// ---- everything else locked
check('signed-in cannot write old /users', denied(await db('PUT', 'users/Ben', { status: 'free', token: 'x' }, a.token)));
check('signed-in cannot write /metadata', denied(await db('PUT', 'metadata/lastResetDate', 'x', a.token)));
check('signed-in cannot wipe /statuses', denied(await db('DELETE', 'statuses', undefined, a.token)));
check('signed-in cannot write an arbitrary path', denied(await db('PUT', 'whatever', 1, a.token)));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
