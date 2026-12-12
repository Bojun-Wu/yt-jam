import { initializeApp } from 'firebase/app'
import { browserLocalPersistence, connectAuthEmulator, getAuth, inMemoryPersistence, setPersistence, signInAnonymously } from 'firebase/auth'
import { connectDatabaseEmulator, getDatabase, onValue, ref } from 'firebase/database'

const env = import.meta.env
const emulated = env.DEV && env.VITE_USE_EMULATORS === 'true'
const projectId = emulated ? 'yt-jam' : env.VITE_FIREBASE_PROJECT_ID
const apiKey = emulated ? 'demo-key' : env.VITE_FIREBASE_API_KEY
const databaseURL = emulated ? 'https://yt-jam-default-rtdb.firebaseio.com' : env.VITE_FIREBASE_DATABASE_URL

export const configured = Boolean(projectId && apiKey && databaseURL)

export async function connect() {
  if (!configured) throw new Error('Configure Firebase before creating or joining a room.')
  const app = initializeApp({ projectId, apiKey, databaseURL, authDomain: env.VITE_FIREBASE_AUTH_DOMAIN })
  const auth = getAuth(app)
  const database = getDatabase(app)
  if (emulated) {
    const { hostname, origin, port } = window.location
    connectAuthEmulator(auth, origin, { disableWarnings: true })
    connectDatabaseEmulator(database, hostname, Number(port || 80))
  }
  await setPersistence(auth, browserLocalPersistence).catch(() => setPersistence(auth, inMemoryPersistence))
  await auth.authStateReady()
  const user = auth.currentUser ?? (await signInAnonymously(auth)).user
  const clock = { offset: 0, now: () => Date.now() + clock.offset }
  onValue(ref(database, '.info/serverTimeOffset'), (snapshot) => { clock.offset = snapshot.val() ?? 0 })
  return { user, database, clock }
}

export type Firebase = Awaited<ReturnType<typeof connect>>

export function connectionHelp() {
  return emulated
    ? 'Start the Firebase emulators on the computer running Vite, then reload this page.'
    : 'Check your connection and make sure Anonymous Auth and Realtime Database are enabled.'
}
