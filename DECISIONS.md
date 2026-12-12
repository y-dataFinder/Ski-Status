# Decisions

## Open for Ben
- 2026-12-10 | admin | Admin controls (hide/ban someone from the board) deferred to a later session; console workaround for now | DECISIONS.md

## Log
2026-12-10 | BEN | access | Anyone with the link can join; no invite list | keep it simple for the friend group | app.js
2026-12-10 | BEN | skiing-later | Skiing Later takes a target time, shown in 24-hour time (e.g. LATER 13:30); no auto-flip to Skiing | board should never claim someone is skiing | app.js
2026-12-10 | BEN | auth | If logins are added: Google sign-in plus email magic link | covers people without Google | app.js
2026-12-10 | CLAUDE | hosting | Stay on GitHub Pages + existing Firebase project (split-flapski) | hosting isn't the gap, identity is | README.md
2026-12-10 | CLAUDE | reset | Replace 4:10 PM wipe with date-stamped statuses; board shows only today's | no job has to run on time; can't half-run | app.js
2026-12-10 | BEN | auth | Build logins now in one pass with everything else; Claude does all of it, Ben does Firebase console steps in the in-app browser | replaces the open question on logins now vs later | DECISIONS.md
2026-12-10 | CLAUDE | connection | No disconnect bug: banner is the normal first event before connect, then hides itself (checked live, SDK 9.22) | nothing to fix | app.js
2026-12-10 | CLAUDE | stack | Stay no-build vanilla JS on GitHub Pages; Firebase modular SDK from CDN; build on branch revamp-2026, push only after console setup | public repo, live site keeps working until cutover | README.md
2026-12-10 | CLAUDE | read access | Board stays readable without sign-in; writing needs sign-in | anyone with the link can join anyway, so a read wall adds friction only | database.rules.json
2026-12-10 | CLAUDE | time picker | Custom 24h hour/minute picker, not input type=time | iPhones show 12-hour for type=time by locale | app.js
2026-12-10 | CLAUDE | timezone | "Today" means America/Denver date, not the viewer's clock | board is for Jackson | app.js
2026-12-10 | BEN | console setup | Google provider on (public name SKISTATUS), Email link provider on, y-datafinder.github.io authorized; project owned by Ben's mcclure.ben024 Google account | checked: authorized domains via public config, Google via createAuthUri; email link not testable without sending mail | SETUP.md
2026-12-10 | CLAUDE | auth | Google is the main sign-in; email link is fallback only (free plan: 5 sign-in emails/day project-wide) | Firebase Auth limits page, per build worker | SETUP.md
2026-12-10 | CLAUDE | rules | Rules stricter than spec: status name must match writer's profile; name claims only with a profile; server-set updatedAt | stops posting under someone else's name | database.rules.json
2026-12-10 | CLAUDE | migration | Old /users data not migrated; board starts empty | it was empty anyway | app.js
2026-12-10 | CLAUDE | cutover | Publish new rules and push main within minutes of each other | new rules break old site; new site needs new rules | SETUP.md
2026-12-10 | CLAUDE | review | Fix independent review items 1-8 and 11 before go-live; skip laterTime-on-PATCH (no visible effect) | name squatting/duplicates and iPhone email-link dead end are real for a friend board | /private/tmp/claude-501/s/842923986913/scratchpad/check/
2026-12-10 | BEN | skiing-later | Skiing Later with no set time shows blank on the right of the row (no 'ago' text) | Ben's preference | app.js
2026-12-10 | BEN | auth | Google sign-in only for now; email link removed (replaces 2026-12-10 'Google + email link' rows) | simpler; email link was 5/day and dead-ended in iPhone home-screen app | app.js
2026-12-10 | CLAUDE | go-live | Independent recheck passed (53/53 own attacks, all normal flows work); ship with known LOW issue: rename before board loads shows wrong error | rare, fix later | /private/tmp/claude-501/s/842923986913/scratchpad/check/rules_attack2.mjs
2026-12-10 | BEN | cutover | New rules published by Ben, main pushed (15909eb) and live on GitHub Pages | go-live | SETUP.md
2026-12-10 | BEN | skiing-later | Picker defaults to No set time; tapping an arrow turns a time on (replaces 'default to filled' in build spec) | Ben's preference | app.js
2026-12-10 | BEN | skiing-later | Time set by scroll wheels like iOS alarms, split-flap styling kept; scrolling a wheel turns the time on (replaces arrow steppers) | arrows took too many taps | app.js
2026-12-10 | BEN | phone test | Android Chrome install + Google sign-in confirmed working by Ben on his phone | real-device check | SETUP.md
2026-12-10 | BEN | onboarding | Guided install + setup flow (one step per card, device-specific: iPhone Safari share steps, in-app browser copy link, Android install button, desktop QR, then sign in, name, first status) | Ben wants foolproof install like Wispr Flow's onboarding | app.js
2026-12-10 | BEN | onboarding | Install-first: on phones not yet installed, full-screen install flow on first open; sign-in only inside the installed app; board viewable via small link | more friends actually install and use it; avoids Safari-only sign-ins | app.js
2026-12-10 | BEN | onboarding | Follow Wispr Flow's onboarding pattern closely: one action per screen, gated progress, resumable, required steps, guided first status at the end (style only, no copying) | Ben's reference | https://docs.wisprflow.ai/articles/3152211871-setup-guide
2026-12-10 | BEN | sharing | NFC sticker written with the board URL and confirmed working by Ben; QR card at skistatus_qr.png | in-person sharing at parties | skistatus_qr.png
2026-12-10 | BEN | principle | Seamless use after install + sign-in is the top priority: never log people out, one-tap status, instant open | changing friends' habits is the hard part | DECISIONS.md
2026-12-10 | CLAUDE | seamless | Sign-out moved behind a settings sheet with confirm; status buttons on own row (one tap); cached board painted instantly; silent service-worker updates; name asked once | applies Ben's seamless principle | app.js
2026-12-10 | BEN | backcountry | Backcountry defaults off every time, not last value; its toggle sits apart from the status buttons (replaces 'remembers last value' row) | Ben's preference | app.js
2026-12-10 | BEN | skiing-later | After tapping Later, a ghost '@ HH:MM' suggestion (next quarter hour) appears; tap to accept, tap again to adjust with wheels; ignored = no time | phantom-suggestion feel, fewest taps | app.js
2026-12-10 | BEN | notifications | No push notifications for now | Ben's call | DECISIONS.md
2026-12-10 | BEN | skiing-later | Wheels play a short nudge-and-spring-back hint the first few times they open | shows people the wheels scroll | app.js
2026-12-10 | BEN | release | Push wheels + install flow + seamless round live without screenshot sign-off; Ben tests on his own phone first, then a friend | only Ben uses it so far; real phone beats screenshots | DECISIONS.md
2026-12-10 | BEN | status input | Remove big status buttons; tap your own dot to cycle Skiing→Later→Working (replaces one-tap button row) | buttons too big, always taking space | app.js
2026-12-10 | BEN | skiing-later | Time scrolls in line on your own row (swipe the flap digits); no separate wheel window (replaces wheel overlay) | fewer screens | app.js
2026-12-10 | BEN | phone test | Reinstall on Android kept him signed in | never-logged-out works on a real device | app.js
2026-12-10 | CLAUDE | onboarding | Cut to: one install card (iPhone animation of the 3 taps), no step counter, Google sign-in, prefilled name confirm, then board; no first-status card; signed-in users skip straight to board (replaces 6-card iPhone flow) | Ben: 6 steps felt like a lot and '1 of 4' made no sense across browser→app | app.js
2026-12-10 | CLAUDE | onboarding | Shipped simplified flow (cbded6f): one iPhone install card with looping drawing, no counters, signed-in users straight to board, prefilled name; kept a 'Now open SKISTATUS' follow-up after I did it | tab needs something to say after the tap | app.js
2026-12-10 | BEN | skiing-later | Time digits cover full range: hours 00–23, minutes 00–59 in single steps (replaces 06–18 and quarter-hour steps); suggestion stays next quarter hour | Ben's preference | app.js
2026-12-10 | CLAUDE | discoverability | Show neighbouring time values faintly above/below while on Later; one-time captions 'Tap your dot to change' / 'Swipe the time'; version string in settings | tap-to-cycle and tiny swipe targets aren't self-evident | app.js
2026-12-10 | BEN | discoverability | The faded suggestion animates (rolls through values and settles) each time it appears, as the how-to; no text captions (replaces CLAUDE captions row) | show, don't tell | app.js
2026-12-10 | CLAUDE | discoverability | Tap-to-cycle made obvious: whole own row is the target, daily dot flip-through demo, 'TAP TO SET' flaps when no status, status word flaps after each tap | Ben asked to make tapping more intuitive; same show-don't-tell as ghost roll | app.js
2026-12-10 | CLAUDE | discoverability | Dropped dot pulse (daily flip demo + TAP TO SET cover it); shipped a028c9c with build label 'Build 2026-12-10a' in the … sheet | builder's call, accepted | app.js
2026-12-10 | BEN | backcountry | BC stays on across status changes for the rest of that Jackson day; starts off each new day (replaces 'off on every status change') | Ben's preference | app.js
2026-12-10 | BEN | sharing | Tiny low-key Invite/share control in the bottom-left of the board: phone share sheet, copy-link fallback | easy spreading without leaving the app | app.js
2026-12-10 | BEN | ios-onboarding | iOS install card becomes an animated popup showing where to tap and scroll in Safari (Wispr-style, one step at a time) | Make iPhone install as easy as possible | app.js
2026-12-10 | BEN | ios-onboarding | Signed off Build 2026-12-10c (animated iOS install popup, Chrome-on-iPhone gets install card) for push after independent check | Wants friend to test | app.js
2026-12-10 | BEN | ios-onboarding | Replace animated phone demo (2026-12-10c row) with two simple screens: why (sample board + one line) then how (three icons + arrow at real button, no loop) | Demo too fast, showed all steps at once, didn't explain why to install | app.js
2026-12-10 | BEN | ios-onboarding | Test onboarding with low-effort bot personas before friends; pass bar 4 of 5 tap the right thing first | Catch confusion cheaply before real users | qc/3_bot_usability_round1.md
2026-12-10 | CLAUDE | ios-onboarding | HOW screen reworked after bots failed it 0/3: one big step-1 with arrow to the real Safari button, remove I DID IT button, Back and extra notes | Bots tapped I DID IT or Back instead of Safari's ⋯ | qc/3_bot_usability_round1.md
2026-12-10 | BEN | onboarding-copy | Tagline "See who's on the hill, and when." on WHY screen and invite text | Ben's catchphrase; fits the @time feature | app.js
2026-12-10 | BEN | ios-onboarding | Audience is younger people; bot test personas set to under-30s | Ben: "It's gonna be younger people" | qc/3_bot_usability_round1.md
2026-12-10 | BEN | ios-onboarding | After bot round 3 (HOW 3/5): taps on HOW page redirect to the arrow; WHY button "GET IT · 3 TAPS"; WHY shows today's real board (example only as fallback); stop bot testing, go to friend test | Drawn ⋯ tapped first; felt like doing it twice; motivation lukewarm | qc/3_bot_usability_round1.md
2026-12-10 | BEN | ios-onboarding | Replaces arrow parts of the 2026-12-10 HOW rows: no arrow; tell people to share it like texting it to someone, and show both icons it may appear as (Share □↑ and ⋯); WHY button drops tap count | Friend's iPhone (Safari 26, classic layout) had Share in the middle while the arrow pointed at the corner; the page can't detect the layout setting | app.js
2026-12-11 | BEN | status-note | Add a short note under your name (e.g. "tram laps"); one line only, character limit set so it fits the full row width under the name and status | Keeps the split-flap board scannable on a phone | app.js
2026-12-11 | CLAUDE | status-note | Defaults pending Ben's word: tap your own name to edit inline with rotating faded examples; note resets daily with the status; shows under any status; plain text, length enforced in rules | Matches inline-edit pattern and daily reset; Ben didn't object | app.js
2026-12-11 | BEN | status-note | Add faint "+ note" hint under your own name when you have no note; whole name area opens the note editor (status changes stay on the dot) | Builder found no discoverability cue and a small tap target | app.js
2026-12-11 | BEN | onboarding | WHY real-board preview reads /statuses without waiting for Firebase Auth startup | On slow iPhone networks the auth helper fetch (~1.9 s) made first-time visitors see the EXAMPLE board | app.js
2026-12-11 | BEN | hosting | Keep the GitHub Pages URL for now; move to Firebase Hosting (skistatus.web.app) not now | Not a priority today; cost of moving grows with each install | DECISIONS.md
2026-12-11 | BEN | later-time | Remember the Skiing Later time for the day so an accidental status change does not erase it; switching back to Later restores it | Status is easy to change by accident | app.js
2026-12-11 | BEN | later-time | Time wheel: hours 9 to 16 only, minutes in 15-minute steps (00/15/30/45) | Matches lift hours; fewer, faster choices | app.js
2026-12-11 | BEN | daily-reset | Board clears at 5pm Jackson time instead of midnight; anything posted after 5pm counts for the next day | Lifts closed by 5pm; lets people post tomorrow's plan the night before | app.js, database.rules.json
2026-12-11 | CLAUDE | later-time | Sync the remembered Later time across devices by allowing laterTime on non-later statuses, in the same rules publish as the 5pm reset | 11c memory was device-only because rules denied it; one rules publish instead of two | database.rules.json
2026-12-11 | BEN | ios-onboarding | iPhone Safari install card shows a third way in: the stacked-squares button left of the address bar, which opens a menu with Share | Seen on friend's iPhone; Share was behind that button | app.js
