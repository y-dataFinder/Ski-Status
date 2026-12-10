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

1. Open the site in the phone's browser: the install flow appears. Tap "Just look at
   the board": the board loads and says "No one has posted today." (not "Can't load
   the board").
2. Tap "How to install" in the footer and follow the steps to put it on the home screen.
3. Open SKISTATUS from the home screen: "INSTALLED. Now sign in." -> **Continue with
   Google** -> board name -> first status -> "YOU'RE ON THE BOARD".
4. **Do step 3 on an iPhone before sharing the link.** Sign-in inside an iPhone
   home-screen app is the one part that could not be tested off a real device.

## Things to know

- **iPhone home-screen app.** On iOS, an app added to the home screen keeps its own
  storage, separate from Safari, which is why the app only offers sign-in once it is
  installed. If **Continue with Google** opens a window but never comes back to the app
  on an iPhone, that is the known weak spot (see step 4 above) and needs a different
  sign-in route.
- **Links opened inside Instagram / Facebook etc.** Google refuses to sign in inside
  those in-app browsers. The app shows "Open this in Safari" with a Copy link button.
- **Old data.** The previous version's `/users` and `/metadata` nodes are still in the
  database, locked by the new rules. They can be deleted by hand under
  **Realtime Database -> Data** whenever you like; nothing reads them.
- **The `apiKey` in `app.js` is not a secret.** Firebase web keys identify the project;
  access is controlled by the rules in step 3 and the domain list in step 2.
