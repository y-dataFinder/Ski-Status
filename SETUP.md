# Firebase console setup (one time)

Project: **split-flapski** at https://console.firebase.google.com/

Do steps 1-4 first, then publish the new site (merge `revamp-2026` into `main` and push).
**Order matters:** step 4 locks the old `/users` data, so the *old* live site stops
working the moment the new rules are published, and the *new* site cannot load the board
until they are. Do step 4 and the push within a few minutes of each other.

## 1. Turn on Google sign-in

1. Left menu: **Build -> Authentication**. (If you see **Get started**, click it.)
2. **Sign-in method** tab.
3. **Add new provider** -> **Google**.
4. Switch **Enable** on.
5. **Public-facing name for project**: `SKISTATUS` (this is what friends see in the
   Google popup).
6. **Support email for project**: pick your address.
7. **Save**.

## 2. Turn on email link sign-in

1. Still on **Authentication -> Sign-in method**.
2. **Add new provider** -> **Email/Password**.
3. Switch **Email/Password** -> **Enable** on. (Required; the link option lives under it.)
4. Switch **Email link (passwordless sign-in)** -> **Enable** on.
5. **Save**.

Nobody gets a password: the app only ever uses the link.

## 3. Authorise the GitHub Pages domain

1. **Authentication -> Settings** tab.
2. **Authorized domains**.
3. **Add domain** -> `y-datafinder.github.io` -> **Add**.

`localhost` and `split-flapski.firebaseapp.com` should already be listed; leave them.

## 4. Publish the database rules

1. Left menu: **Build -> Realtime Database**.
2. **Rules** tab.
3. Select everything in the editor and delete it.
4. Paste the full contents of `database.rules.json`.
5. **Publish**.

## 5. Check it worked (after the push)

On the live site, on your phone:

1. The board loads and says "No one has posted today." (not "Can't load the board").
2. **SIGN IN TO POST** -> **Continue with Google** -> pick a board name -> set a status.
3. Sign out, then sign in again with **Email me a sign-in link** using a different
   address. Open the link on the same phone.
4. Android Chrome: **Install** in the footer. iPhone Safari: Share -> Add to Home Screen.

## Things to know

- **Email link limit: 5 per day on the free (Spark) plan**, for the whole project, per
  Firebase's Authentication limits page (https://firebase.google.com/docs/auth/limits,
  checked 2026-12-10; Blaze plan: 25,000/day). The sixth person to ask for a link in one
  day gets "Today's email-link limit is used up". Google sign-in has no such limit, so it
  is the main route and the email link is the fallback. Sessions persist, so each person
  normally needs one link per device, once.
- **Link emails may land in spam.** They come from
  `noreply@split-flapski.firebaseapp.com`. The subject and sender name can be edited under
  **Authentication -> Templates**.
- **iPhone home-screen app.** On iOS, an app added to the home screen keeps its own
  storage, separate from Safari. An email link opens in Safari, so it signs in Safari,
  not the home-screen app. Inside the home-screen app, use **Continue with Google**.
  (Not yet checked on a real iPhone.)
- **Links opened inside Instagram / Facebook etc.** Google refuses to sign in inside
  those in-app browsers. The app says so and points to the email link or Safari/Chrome.
- **Old data.** The previous version's `/users` and `/metadata` nodes are still in the
  database, locked by the new rules. They can be deleted by hand under
  **Realtime Database -> Data** whenever you like; nothing reads them.
- **The `apiKey` in `app.js` is not a secret.** Firebase web keys identify the project;
  access is controlled by the rules in step 4 and the domain list in step 3.
