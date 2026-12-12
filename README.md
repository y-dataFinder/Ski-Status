# SKISTATUS

A minimalist split-flap "who's skiing today" board for a friend group in Jackson, WY.
Black background, VT323 type, one row per person.

Live: https://y-datafinder.github.io/Ski-Status/ (GitHub Pages, served from `main`)

## Objective

Answer one question at a glance, on a phone: who is skiing today, who is working, and who
is heading up later (and when).

## How it works

- **Static files only.** `index.html`, `styles.css`, `app.js`. No build step, no npm
  framework. The Firebase modular SDK (v12) is imported as ES modules straight from
  Google's CDN (`https://www.gstatic.com/firebasejs/...`).
- **Sign-in (Firebase Auth).** Google only, through a popup. Anyone with the link to the
  site can read the board; posting needs a sign-in. Sessions persist on the device.
  Inside in-app browsers (a link opened in Instagram, etc.) Google refuses to sign in,
  so the app says "Open in Safari or Chrome to sign in with Google".
- **Board name.** Asked for on first sign-in: 1-20 characters, letters / numbers / space /
  `. - '`, single spaces between words. Unique regardless of case, one name per person.
  Asked exactly once per account: it is stored in the database, so a second device
  already has it. Can be changed later ("..." in the footer, "Change name").
- **Statuses: tap your dot.** Your own row is pinned at the top. Each tap on the dot
  (a 44px target) moves to the next status: Skiing (green) -> Later (yellow) ->
  Working (red) -> Skiing. With no status today the dot is an empty ring, the right
  side shows faded split-flap tiles `TAP TO SET`, and a tap anywhere on the row sets
  Skiing. Once there is a status, the name area of the row belongs to the note (see
  below); the right-hand text of the row still steps the status like the dot. The row changes at once and the status
  word (`SKIING` / `LATER` / `WORKING`) flaps on the right for 1.2 s (`WORD_MS`) so
  each tap shows what it did. The save follows 800 ms after the last tap
  (`SAVE_DELAY_MS`), so tapping through writes only the status you stop on.
  - *Demo on open.* The first time the board shows each Jackson day, your dot flips
    green -> yellow -> red and settles back on what it was (about 1 s). Nothing is
    saved; any touch stops it; skipped under reduced motion. This replaced the old
    pulsing ring.
  - *Later* saves with no time, and a faded `@ 13:30` (the next quarter hour in
    Jackson, kept inside 09:00-16:45) rolls in on your row like a slot machine, every time it
    appears, to show that it can be swiped. The roll is only an animation: nothing is
    accepted or saved, and a touch stops it. The hour and minute digits are scrollable
    (swipe, mouse wheel, arrow keys; hours 09 to 16, minutes 00 / 15 / 30 / 45; the
    wheels stop at each end, they do not wrap round) and the
    values either side peek in faintly above and below. Tapping or scrolling the faded
    time accepts it; it saves when the digits settle. A small `x` removes the time
    again. Ignored, nothing beyond "Later" is saved.
  - *The time survives a stray tap.* Tapping the dot away from Later and back again the
    same day brings the time back, solid, on your row and on the board. Taking the
    time off with the `x` forgets it: it does not come back. A new day starts with no
    set time. See assumption 20 for where it is kept.
  - On a phone your own row shows `@ 13:30` without the word LATER so it stays on one
    line (the yellow dot already says it); wider screens show `LATER @ 13:30`. A long
    name pushes the time to a second line.
  - *Backcountry gear* is a small toggle on your own row. Once on, it stays on
    through status changes for the rest of that Jackson day; the first status of a new
    day starts with it off. Nothing about it is kept on the device.
  - On the board a timed row reads `LATER 13:30`; Later with no time shows nothing on
    the right; Skiing and Working show how long ago they were set.
- **A one-line note under your name** ("tram laps", "thunder till 2").
  - *On the board:* a second line under the name, smaller and dimmer, starting under
    the name (not the dot) and running the width of the row. It shows under any status.
    A row with no note keeps its usual height. The line never wraps and has no
    ellipsis.
  - *Limit: 32 characters* (`NOTE_MAX` in `app.js`, and the same number in
    `database.rules.json`; change both together). It is what fits on one line of your
    own row on a 375px-wide phone, the narrowest supported (see assumption 15).
  - *"+ note":* on your own row only, when you have a status today but no note, the
    note line shows a faint `+ note` (same font and size as a note, dimmer). It is
    there to say the line can be used; tapping it opens the field. Before your first
    status of the day there is no hint (the row says `TAP TO SET`; a note needs a
    status). Other people's rows never show it and keep their usual height.
  - *Editing:* tap anywhere in the name area of your own row: the name, the blank
    stretch after a short name, the note or the `+ note` hint, or the blank end of
    that line. A one-line field opens in place of the note line; there is no popup. Empty, it shows faded examples
    in turn ("tram laps...", "thunder laps...", "sublette...", "apres at the deck...";
    one still example under reduced motion). A tiny counter (`28/32`) appears only
    within 5 characters of the limit. Enter, or tapping away, saves; Escape cancels;
    saving an empty field removes the note. Spaces are trimmed and line breaks become
    spaces. The field opens on a tap, never on a scroll that starts in the name area.
  - Your dot changes your status exactly as before, and the time digits, the `x` and
    the BC toggle keep their own jobs. The strip of the note line directly under the
    dot counts as the dot. Other people's names do nothing when tapped.
  - *Stored* as `note` on your own `/statuses/{uid}` record, with the same Jackson date
    stamp, so it goes each morning with the status. Like backcountry, it stays through
    status and time changes for the rest of that day.
  - A note needs a status to hang on: before your first tap of the day, tapping your
    name sets Skiing like the rest of the row; from then on the name area opens the
    note field.
  - The WHY screen's real-board preview shows notes the same way.
- **Stays signed in.** Sign-in is kept on the device (`browserLocalPersistence`). The
  app never signs anyone out; "Sign out" is behind "..." and a confirmation. If the
  connection or a listener drops, what is on screen stays and the app reconnects
  quietly.
- **Invite.** A small grey `INVITE` sits fixed in the bottom-left corner (inside the
  phone's safe area, hidden while the setup cards show). It opens the phone's share
  sheet with the live link; where there is no share sheet, or it fails, the link is
  copied and the button reads `LINK COPIED` for two seconds. Closing the share sheet
  does nothing.
- **Opens instantly.** The last-seen board and your own name are kept in `localStorage`
  and painted first, then replaced by live data. Only rows stamped with the current board
  day are ever drawn, so a kept copy cannot show yesterday. A tap made with no
  connection shows at once and is sent when the connection returns (as long as the app
  stays open; a queued tap is lost if the app is closed first).
- **Updates itself.** A new version downloads in the background, waits while the app is
  in use, and takes over when the app is in the background or next opened. No reload
  prompts.
- **The board clears at 5pm, with no wipe.** Every status is stamped with the board
  day: Jackson's calendar date (`America/Denver`) until 17:00 on Jackson's clock, and
  tomorrow's date from 17:00 on (`boardDay()`, `DAY_ROLL_HOUR`). The board shows only
  statuses stamped with the current board day, so at 17:00 the day's entries simply
  stop appearing and the board is empty; nothing is deleted and nothing has to run on
  a schedule. Anything posted from 17:00 on is tomorrow's plan: it shows straight away
  on the (now tomorrow's) board and stays until 17:00 the next day, and Skiing Later
  then suggests 09:00, tomorrow's first slot. The note, the backcountry switch, the
  remembered Later time, the copy kept on the phone, the WHY preview and its "N on the
  hill today" count all follow the same board day. The hour is read from Jackson's
  wall clock, so daylight-saving changes need nothing special. The clock is Firebase's
  server clock (device clock + `.info/serverTimeOffset`), so a phone with the wrong
  date or time still posts into, and shows, the right day. The legend line reads
  "*Statuses clear at 5pm*".
- **Installable (PWA).** `manifest.webmanifest` + `sw.js`.
- **Guided install and setup.** On a first visit a full-screen card opens, chosen from
  where the page is running. There are no step counters.
  - Not installed yet (iPhone, Android, desktop): first a WHY screen. "See who's on
    the hill, and when.", a small board whose tiles flip once, a small "Tap your dot to
    tell your crew.", and one button. The board is today's REAL board when anyone has
    posted: up to three people (skiing first, then later by time, then working) and a
    line such as "4 on the hill today" (skiing + later). It reads the same public
    `/statuses` data, date and name filter as the main board, needs no sign-in, uses
    the stored copy of today's board at once, and keeps following live changes. It
    does not wait for sign-in to start up either: in a browser tab the public
    `/statuses` and `/names` are also read once over plain HTTPS, alongside the live
    connection, and whichever answers first is shown (see assumption 18). When
    nobody has posted today, the read fails, or nothing has arrived after 1.5 seconds
    (`WHY_WAIT_MS`), it shows the made-up example instead (dashed frame, EXAMPLE tag,
    ALEX / SAM / JO) and stays on it. Names are written with `textContent`, never as
    HTML. The button is "GET IT" on iPhone and iPad (no tap count: it depends on
    the Safari setting above), "GET THE APP" on Android (Chrome's
    real install prompt when Chrome offers one; otherwise the install card), and
    "ADD TO HOME SCREEN" on desktop.
  - iPhone/iPad, HOW screen: no arrow. One big line in the top half of the screen (the
    share sheet covers the bottom half): "Share this page like you're texting it to a
    friend". Under it, the icons Share may appear as, drawn the way the browser draws
    them, and a small line saying where to look; then a dimmed "then tap Add to Home
    Screen". The card is chosen from the browser's name (`IOS_VARIANT`):
    - iPhone Safari, every version: Share "or" the three dots "or" the stacked
      squares (three rounded squares on top of each other: a button left of the
      address bar whose menu holds Share), in one row, "at the bottom of Safari".
      Which of the three a person has depends on the Safari version and on their
      tab-layout setting (Settings > Apps > Safari), which a web page cannot read, so
      all are shown and nothing points at a spot on the screen.
    - Chrome on iPhone, and iPad Safari: the Share icon only, "at the top right".
    Nothing on the card is a button. A tap on the instructions (people tap the drawn
    icons) goes nowhere: for about two seconds the icons and the "where" line turn
    green and swell slightly; under reduced motion they only turn green. The only
    controls are two quiet links low down: "Added it? Open SKISTATUS from your home
    screen" and "Just look at the board". (Earlier versions pointed a big arrow at
    the three dots; a friend's iPhone had the "Bottom" tab layout, so the arrow
    pointed at the wrong corner.)
  - iPhone in an in-app browser (Instagram and the like) or another browser such as
    Firefox: "Open this in Safari" + Copy link.
  - Android Chrome: one card with an Install button (Chrome's own prompt), or menu
    steps if Chrome never offers the prompt.
  - Desktop: a QR code to the site, or "Use it here anyway".
  - Installed app: "Installed. Now sign in." -> Google -> a name card pre-filled with
    the Google first name (if someone has it, it says so and the field is left to
    edit) -> the board, with your dot pulsing. Already signed in with a name: straight
    to the board, no cards.

  In a phone browser sign-in is not offered at all, only install ("Just look at the
  board" is the way out), because an iPhone home-screen app keeps its own storage and
  a sign-in made in the Safari tab would not carry over. Progress is remembered in
  `localStorage` so the flow resumes where it was left; "How to install" in the footer
  reopens it.

## Data model (Firebase Realtime Database, project `split-flapski`)

| Path | Value | Who can read | Who can write |
|---|---|---|---|
| `/statuses/{uid}` | `{ name, status, laterTime?, note?, backcountry, date, updatedAt }` | anyone | that user only |
| `/names/{nameKey}` | `uid` of the owner | anyone | create: as yourself, if free. delete: owner, once their profile no longer uses it |
| `/profiles/{uid}` | `{ name, nameKey }` | that user only | that user only |

- `status` is `"skiing"`, `"working"` or `"later"`. `laterTime` is `"HH:MM"` (24h); it is
  only ever shown while status is `later`, but stays on the record through Skiing and
  Working so that going back to Later, on any device, brings it back. `date` is the
  board day, `"YYYY-MM-DD"` (Jackson's date, or tomorrow's from 17:00 on).
  `updatedAt` is the server timestamp. `note` is optional text of 1 to 32 characters;
  no note means no field.
- `nameKey` is the name lowercased with `.` replaced by `,` (Realtime Database keys
  cannot contain `.`). Reserving `/names/{nameKey}` is what makes names unique. The
  reservation and the profile are written in one multi-path update, so they succeed or
  fail together.
- The rules keep the three nodes consistent with each other, so the board can never
  show two people under one name:
  - a profile must point at a name that its owner holds, and changing or deleting the
    profile must release the old name in the same write (one name per person);
  - a name cannot be released while the owner's profile still uses it;
  - a status must carry the owner's current profile name, and a rename must update the
    status in the same write;
  - a profile cannot be deleted while its status still exists.
  As a second line of defence the app also hides any row whose uid does not hold the
  name it shows.
- The rules are in `database.rules.json`. Everything not listed above is denied,
  including the old `/users` and `/metadata` nodes from the previous version.

## Files

```
index.html             page + the three sheets (sign in, board name, status)
styles.css             all styling
app.js                 all behaviour (ES module)
manifest.webmanifest   PWA manifest
sw.js                  service worker (app shell + the Firebase SDK scripts; never Firebase data)
icons/                 generated app icons + qr.svg
tools/make_icons.py    regenerates the icons (python3 tools/make_icons.py, needs Pillow)
tools/make_qr.py       regenerates icons/qr.svg (python3 tools/make_qr.py, no packages)
database.rules.json    Realtime Database security rules (pasted into the console)
firebase.json          local emulator config only; nothing is deployed with it
qc/1_rules_test.mjs    rules checks against the local emulator
qc/2_ui_test.js        browser checks (Playwright) against the local emulator
SETUP.md               one-time Firebase console steps
DECISIONS.md           decision log
```

## Setup

One-time Firebase console steps are in [SETUP.md](SETUP.md). The site does not work
until they are done.

## Run locally

```bash
python3 -m http.server 8000 --bind 127.0.0.1
# open http://localhost:8000/
```

That talks to the **live** Firebase project. To work against local emulators instead
(needs Java; `brew install openjdk`):

```bash
export PATH="/opt/homebrew/opt/openjdk/bin:$PATH"
npx firebase-tools emulators:start --only auth,database --project demo-skistatus
# open http://localhost:8000/?emulator=1
```

`?emulator=1` is ignored on any host other than localhost, so it cannot affect the live
site.

## QC

Both scripts run only against the emulators and reset the emulator data when they start.

```bash
node qc/1_rules_test.mjs                 # 108 rules checks, no dependencies
node qc/2_ui_test.js [screenshot-dir]    # 511 browser checks, needs the playwright package
                                         # and its full Chromium (npx playwright install chromium)
```

The browser suite downloads the three Firebase SDK files from Google's CDN once and
hands that copy to every page it opens (except the offline-launch check, which must get
them from the service worker), so one failed CDN fetch on a poor connection no longer
stops a run. Sign-in checks still load Google's helper from `apis.google.com`.

What they cover:

- **Rules:** public read of `/statuses` and `/names`; profiles private; own-status write
  allowed; writing or deleting someone else's status denied; a `laterTime` kept on a
  Skiing or Working status allowed (still format-checked), an older build's write
  without it still allowed; bad `laterTime`, unknown
  status, bad date, extra fields, missing fields, client-chosen `updatedAt` all denied;
  a note of 1-32 characters allowed on your own status, and too long, empty, not text,
  on someone else's record or with no status under it denied;
  name uniqueness (case-insensitive), no posting under someone else's name; cannot free
  a name still in use, hold two names, leave a status under a released name, or orphan
  a name by deleting the profile; sloppy names (`"Bob "`, `"   "`, `"..."`) denied; old
  `/users` and `/metadata` locked.
- **Browser:** signed-out load with no console errors; 390x844 phone layout with no
  horizontal overflow; tap targets >= 44px; inputs >= 16px; manifest, icons and service
  worker; Google popup sign-in (the emulator's stand-in Google page); in-app browser
  message; board name validation and uniqueness; tapping the dot (cycle
  order, one debounced write, empty ring, TAP TO SET tiles, status word after a tap,
  pressed feedback); the once-a-day dot demo (saves nothing, stops on touch); the backcountry toggle (kept through status
  changes that day, off on a new day); the faded suggested time (own row only, saved only when tapped or
  scrolled, removed with the x) and its roll-in (value unchanged, stops on touch, off
  under reduced motion); the inline scrollable digits (hours 09-16, minutes 00/15/30/45, no wrap; a stored
  time off that grid shown as it is on the board, snapped on the wheels, not rewritten
  until the digits move;
  peeking neighbours, mouse wheel, touch drag, keyboard, no page scroll while
  dragging); real touchstart/touchmove/touchend drags on the faded digits with a
  Pixel 7 profile; the build string in settings; the INVITE corner (share sheet, cancel,
  copy fallback, no overlap with the footer at 390 and 375px); one-line row at 390px;
  sign-out only through settings + confirm; name not asked again on
  a second device; board painted from the kept copy with the database unreachable and
  with no connection at all; a kept copy from yesterday not shown; a new service
  worker waiting, then taking over in the background with no reload; blank right side
  for untimed Later; the day's Later time staying on the record and coming back after tapping the dot
  round the cycle (step by step, three quick taps, after a reload, and on a second
  device signed in to the same account), not coming back on either device after the
  `x`, after a change or removal from another device, from yesterday, for another
  person on the same phone, or on the next day; the save still going through under the
  previous rules; an older build's remembered time moved to the per-account key; no time shown on someone else's Skiing or Working row
  that carries a stored `laterTime` (board and WHY preview); statuses dated yesterday
  hidden; a row that does not hold its name hidden; the 17:00 rollover in Jackson with the
  clock pinned at 16:59 and 17:01 (board empties, own row resets, posts stamped with
  tomorrow, 09:00 suggested, kept copy and WHY preview follow, nothing changes at
  midnight, an older build's evening post not shown) including the spring-forward and
  fall-back dates; the three install icons in one row at 390 and 375px; a viewer in Tokyo, and a phone whose clock is two days fast, still get
  Jackson's real "today"; unreadable profile keeps the known name and retries quietly; the guided
  flow on each path (iPhone Safari, iPad, in-app browser, Chrome on iPhone, Android
  with and without the install prompt, desktop QR, installed app), its resume,
  dismissal and reopen behaviour, fit at 375x667 and 390x844, and that the QR code
  decodes to the live address; the `+ note` hint (own row only, with a status, dimmer
  than a note, other rows unchanged); the name area as the note target (blank part of
  the name cell, blank end of the note line, by mouse and by finger, never on a
  scroll), with the dot still a 44px status control down to its bottom edge; the WHY
  preview showing the real board within 1.5 s on an iPhone user agent while
  `apis.google.com` is held back for 3 s, then following the live board; the extra
  public read made only in a browser tab, only for `/statuses` and `/names`.

Not covered by automation: a real iPhone or Android device and real Google sign-in.
In particular, Google sign-in inside an iPhone home-screen app takes a different route
through Firebase's SDK (no popup window it can talk to), which the emulator cannot
exercise. Check that on a real iPhone before sending the link round.
See SETUP.md for the manual check after cutover.

## Assumptions

1. **"Today" is Jackson's date.** Uses `Intl.DateTimeFormat` with `America/Denver` and
   the server's clock, not the viewer's, so a friend travelling (or with a wrong phone
   clock) sees the same board as everyone else.
2. **The board is public to read.** Anyone with the link can see names and statuses.
   Only names and statuses are public; email addresses never leave Firebase Auth.
3. **Anyone can join.** There is no invite list. The rules stop people editing each
   other's rows, not strangers adding their own.
4. **Names are ASCII.** Letters A-Z, digits, single spaces, `. - '`, with at least one
   letter or digit. Keeps the uniqueness key simple and predictable.
5. **"Skiing Later" never flips to "Skiing" on its own.** The time is a plan, not a fact.
6. **Old data is abandoned, not migrated.** Everyone picks a name again after signing in.
   The old `/users` node stays in the database, unreadable, until it is deleted by hand.
7. **The date on a status is computed in the poster's browser** from the server clock.
   The rules check its format, not that it is really the board day (which is also why
   the 5pm rollover needed no rules change), so someone editing the
   page's code could post under another date. The worst outcome is their own row
   showing on the wrong day.
8. **Google is the only way in.** Email-link sign-in was built and then dropped for
   now. For reference if it comes back: Firebase's free plan allows 5 link emails a
   day for the whole project (https://firebase.google.com/docs/auth/limits, checked
   2026-12-10).

9. **Backcountry lasts the day.** Turned on, it survives status and time changes until
   the Jackson date rolls over; a new day's first status starts with it off.
10. **The Firebase SDK version appears in two places** (`app.js` imports and `SDK` in
    `sw.js`). If one is bumped without the other the app still works; it just loses the
    saved copy of the SDK for opening with no connection until the next visit online.
11. **On a weak signal the app opens from its saved copy after 3 seconds**
    (`NETWORK_WAIT_MS` in `sw.js`) rather than waiting for the network.
12. **Only 09:00 to 16:45 on the quarter hour can be picked** (`HOUR_MIN`, `HOUR_MAX`,
    `MINUTE_STEP`). The database rule still accepts any `HH:MM`, and it was left that
    way. The suggestion is the next quarter hour, held inside the same range: 09:00
    early in the morning, 16:45 from 16:30 on. A time already stored off that grid
    (07:00 or 10:20 from an older build) shows unchanged on the board. On your own row
    the wheels sit on the nearest time they can show (10:20 as 10:15, 07:00 as 09:00,
    16:55 as 16:45), so your row and the board differ until you move the digits; only
    moving them writes a new time. The wheels did not wrap before (23 did not go on to
    00) and still do not (16 does not go on to 09).
13. **The build string is typed by hand** (`BUILD` in `app.js`, shown at the bottom of
    the "..." sheet). A static site has no build step to stamp it, so bump it whenever
    the app files change; a test fails if it is older than the last commit's date.
14. **Where the iPhone buttons are** comes from Apple's iPhone User Guide (iOS 26:
    "Tap the More button, then tap Share. If your Tabs layout is Bottom or Top, tap
    the Share button", then scroll to Add to Home Screen, turn on Open as Web App, tap
    Add; iOS 18: Share button, scroll, Add to Home Screen) and MacRumors' iOS 26
    how-to (the three dots sit to the right of the address bar). The tab layout cannot
    be read from a web page, so the Safari card shows both the Share button and the
    three dots and points at neither.
    Chrome's Share position (top right, in the address bar) and the iPad layout rest
    on third-party guides only and should be checked on a real device.
15. **The note limit is 32 characters, from measurement.** The note is VT323 at 18px
    with 0.5px letter spacing, which renders at 7.7px per character. On a 375px-wide
    phone your own row leaves 275px for the note (375, less 16px page padding each
    side, the row's 2px borders, 4px + 10px padding, and the 52px dot column), which is
    35 characters. 32 leaves three characters of slack for wider safe-area insets and
    rounding. Other people's rows have 281px (36 characters). A browser check measures
    this, so a change of font size or padding that breaks the fit fails the suite.
    Characters outside the font (emoji, for example) are wider; a note full of them
    could run past the row and would be clipped at its edge, with no wrap.
16. **The live database rules must be updated before the note feature is released.**
    `database.rules.json` in this repo now allows `note`; the rules in the Firebase
    console still reject it as an unknown field, and a note saved against them fails
    with "Couldn't save your status". Publish the rules first, then the site.
17. **A note is stored as typed** (trimmed, single spaces). There is no word filter;
    anyone signed in can write one, as with names.
18. **The WHY preview has its own first read of the board.** The live board shares one
    connection with Firebase Auth, and the SDK does not open it until Auth has
    finished starting. On an iPhone browser Auth first fetches Google's sign-in
    helper (`apis.google.com`); on a slow network that took about 1.9 s in testing,
    longer than the preview's 1.5 s wait, so first-time visitors saw the EXAMPLE
    board. So a browser tab (never the installed app) also reads `/statuses.json` and
    `/names.json` from the database's public REST address once at start. It is used
    only until the live board answers, is never written to the stored copy, and a
    failure is ignored. It has no server clock, so "nobody has posted today" is still
    decided only by the live board or the 1.5 s timer; a phone with a wrong date may
    therefore still see the example. Cost: two small extra downloads per browser-tab
    visit. Sign-in, its persistence and the installed app's board are unchanged.
19. **The name area is for the note, the dot is for the status.** With a status set,
    the name cell (including the blank after a short name) and the note line open the
    note field; before the first status of the day they set Skiing, and no `+ note`
    hint shows, because a note is stored on the day's status. The right-hand side of
    the row (the "5m ago" text) was left stepping the status as it did before. Your
    own row is one line taller than other people's whenever you have a status, since
    the note line is always there (note or hint).
20. **The day's Later time stays on the shared record (build 2026-12-11d).** Like the
    note, it rides along when the status moves to Skiing or Working, and is shown
    nowhere unless the status is Later. Going back to Later on any device brings it
    back; the `x` takes it off the record, so it is gone everywhere. This needed one
    rule relaxed (`laterTime` only with status `later` was removed; the format check
    stays). Writes from builds 11b/11c, which never send a time off Later, are still
    accepted. The record is the only truth about the time: whenever a device sees your
    record for the board day, what it remembers in `localStorage`
    (`skistatus.laterTime.<uid>`: the board day and the time) is made to match, a time
    or none, so a time taken off with the `x` anywhere never comes back, even on a
    device that was closed at the time. The device copy only stands in when the record
    could not take the time: if the relaxed rules are not published yet, the app saves
    the status again without the time rather than show a failed save, and marks its own
    copy `local`; only a `local` copy survives a record with no time (a copy carried
    over from build 11c counts as one). Until the database has answered in a session
    (slow network, app just opened from its kept copy of the board), a tap still takes
    effect at once but carries no time from that copy or from an ordinary device copy:
    Later comes up with no time, so a time taken off elsewhere cannot be written back.
    The cost: on a slow open, tapping before the board has loaded drops a time that
    was still good. Consequences accepted: with the new rules live,
    an 11c phone on the same account that moves the status drops the time for the day;
    and while the old rules are still live, the `x` on another device does not reach a
    device that was closed.
21. **The board day ends at 17:00 Jackson time (owner decision, build 2026-12-11d).**
    Assumed consequences: a status set at 16:50 disappears ten minutes later; "today"
    in the wording ("No one has posted today.", "N on the hill today") was left as it
    is, although after 17:00 it describes tomorrow's board; the once-a-day dot demo
    also counts days this way. Mixed builds: a phone still on 11c stamps the calendar
    date, so its posts between 17:00 and midnight do not show on updated phones (and
    posts from updated phones in that window do not show on it until midnight). Before
    17:00 both agree. Nothing errors, and it ends as each phone picks up the update.

## Customising

- **Colours:** `.status-indicator.skiing / .working / .later` in `styles.css`.
- **Picker range:** `HOUR_MIN`, `HOUR_MAX`, `MINUTE_STEP` at the top of `app.js`.
- **Timezone and reset hour:** `BOARD_TZ` and `DAY_ROLL_HOUR` in `app.js`.
- **After changing shell files:** bump `CACHE` in `sw.js` if you rename or add files.
- **Hints:** `WHEEL_HINT_TIMES` and `DOT_HINT_TIMES` in `app.js`.
- **Save delay after a dot tap:** `SAVE_DELAY_MS` in `app.js`.

## License

MIT
