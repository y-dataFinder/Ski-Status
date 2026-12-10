# Decisions

## Open for Ben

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
