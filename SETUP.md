# Firebase console setup (one time)

Project: **split-flapski** at https://console.firebase.google.com/

Do steps 1-3 first, then publish the new site (merge `revamp-2026` into `main` and push).
**Order matters:** step 3 locks the old `/users` data, so the *old* live site stops
working the moment the new rules are published, and the *new* site cannot load the board
until they are. Do step 3 and the push within a few minutes of each other.

## 1. Turn on Google sign-in

1. Left menu: **Build -> Authentication**. (If you see **Get started**, click it.)
2. **Sign-in method** tab.
3. **Add new provider** -> **Google**.
4. Switch **Enable** on.
5. **Public-facing name for project**: `SKISTATUS` (this is what friends see in the
   Google popup).
6. **Support email for project**: pick your address.
7. **Save**.

Google is the only sign-in method the app uses. If **Email/Password** is already
enabled in this list, it can stay that way; nothing in the app uses it.

## 2. Authorise the GitHub Pages domain

1. **Authentication -> Settings** tab.
2. **Authorized domains**.
3. **Add domain** -> `y-datafinder.github.io` -> **Add**.

`localhost` and `split-flapski.firebaseapp.com` should already be listed; leave them.

## 3. Publish the database rules

1. Left menu: **Build -> Realtime Database**.
2. **Rules** tab.
3. Select everything in the editor and delete it.
4. Paste the full contents of `database.rules.json`.
5. **Publish**.

## 4. Check it worked (after the push)

On the live site, on your phone:

1. The board loads and says "No one has posted today." (not "Can't load the board").
2. **SIGN IN TO POST** -> **Continue with Google** -> pick a board name -> set a status.
3. Sign out, then sign in again: your name and status are still there.
4. Android Chrome: **Install** in the footer. iPhone Safari: Share -> Add to Home Screen.

## Things to know

- **iPhone home-screen app.** On iOS, an app added to the home screen keeps its own
  storage, separate from Safari, so signing in in Safari does not sign in the home-screen
  app. Sign in again inside it with **Continue with Google**. (Not yet checked on a real
  iPhone; if the Google popup will not open there, that needs a look.)
- **Links opened inside Instagram / Facebook etc.** Google refuses to sign in inside
  those in-app browsers. The app says "Open in Safari or Chrome to sign in with Google".
- **Old data.** The previous version's `/users` and `/metadata` nodes are still in the
  database, locked by the new rules. They can be deleted by hand under
  **Realtime Database -> Data** whenever you like; nothing reads them.
- **The `apiKey` in `app.js` is not a secret.** Firebase web keys identify the project;
  access is controlled by the rules in step 3 and the domain list in step 2.
