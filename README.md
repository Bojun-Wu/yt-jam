# YT Jam

YT Jam lets up to eight friends join a room from an invite link, share a YouTube playlist, and control playback together. The app uses Vite, TypeScript, Firebase Anonymous Authentication, and Firebase Realtime Database. It runs on the Firebase Spark plan.

## Local development

You need Node.js 22.18 or later, npm, and Java 21.

1. Run `npm ci`.
2. Copy `.env.example` to `.env.local` and set `VITE_USE_EMULATORS=true`.
3. In one terminal, run `npx firebase emulators:start --only auth,database --project yt-jam`.
4. In another terminal, run `npm run dev`. To add real YouTube videos, set `VITE_YOUTUBE_API_KEY` in `.env.local` and allow the local site origin in the key's website restrictions.

To use a phone on the same Wi-Fi network, run `npm run dev:host` and use the **Network** URL printed by Vite when you create and share a room. The phone reaches the Firebase emulators through that URL. If the page is unreachable, check whether Windows Firewall allows Node.js to listen on Vite's port on private networks. If only video lookup fails, add the network URL's origin to the YouTube API key's allowed websites.

### Tests and builds

- `npm test` checks presence, room expiration, approval batches, playlist ordering, and video URLs.
- `npm run test:firebase` starts the emulators and checks database permissions and concurrent operations. If the database emulator is already running, use `node --test tests/database.test.mjs`.
- Run `npx playwright install chromium`, keep the Auth and Database emulators running, then run `npm run test:browser`. The tests use three independent browser sessions and simulate ads and autoplay restrictions with a test player. Set `YT_JAM_BROWSER_CHANNEL` to `chrome` or `msedge` to use an installed browser. Set `YT_JAM_LIVE_YOUTUBE=true` to also load the official YouTube embed with test metadata.
- `npm run rules` generates `database.rules.json` from `scripts/database-rules.mjs`. Regenerate and test the rules after changing the data model or seat logic. `npm run build` checks TypeScript and writes the production site to `dist/`.

## Connect a live Firebase project

1. Create a Firebase Spark project and register a web app. Enable the **Anonymous** sign-in provider and create a Realtime Database. Copy the project's browser configuration, including the full database URL, into `.env.local`.
2. In Google Cloud, enable **YouTube Data API v3**. Create a browser API key restricted to this API and the origins where the app runs, then set `VITE_YOUTUBE_API_KEY`.
3. Publish [database.rules.json](database.rules.json) to the database in `VITE_FIREBASE_DATABASE_URL`. In the Firebase console, select that instance, open **Realtime Database → Rules**, paste the full file, and click **Publish**. Keep the root read and write rules set to `false`. The rules under `rooms` grant the access the app needs.
4. To use the live project from Vite, set `VITE_USE_EMULATORS=false` in `.env.local` and restart the dev server. Create a room, join from a private browser window, and add an embeddable YouTube video to verify the setup.

For a project's default Realtime Database instance, you can also publish the rules from the project directory after signing in with `npx firebase login`.

```sh
npx firebase deploy --only database --project YOUR_PROJECT_ID
```

### Deploy to GitHub Pages

Add the five production `VITE_*` values from `.env.example` to the repository's Actions variables. Add the Pages domain to Firebase Authentication's authorized domains, select **GitHub Actions** as the Pages source, and run the **Deploy to GitHub Pages** workflow after publishing the database rules.

The browser configuration is included in the published site. Firebase Security Rules enforce room access. The Pages workflow needs only the browser configuration.

## Room behavior

- Search YouTube by song, artist, or video title, then click **Add** beside a result. **Add by link** also accepts a YouTube URL. Searches use the existing YouTube Data API key and the project's search quota. The first approved video starts automatically. Click any playlist entry to play it for the room, or use **Previous track** and **Next track**. Played videos remain in the playlist. Drag a handle to reorder an entry, or focus the handle and use the arrow keys.
- Hosts can require approval for videos submitted by other members. The host's own videos go straight to the playlist.
- Room members can send text messages in **Room chat**. The chat displays the latest 50 messages. Publish the repository's Realtime Database rules to enable chat on an existing live site.
- Room controls and detectable native YouTube play, pause, and seek actions sync across members. YouTube player events can be ambiguous during ads or buffering. Use **Sync to room** to catch up or **Join playback** when the browser blocks autoplay.
- Each Firebase identity takes one seat per room. Disconnects use Firebase server timestamps with a three-minute presence timeout as a fallback. An empty room stays available to its previous members for seven days. Expired room records still count toward database storage.
- All rooms share the project's Spark limits for connections, storage, and downloads. Check **Realtime Database → Usage** in the Firebase console to monitor usage.
