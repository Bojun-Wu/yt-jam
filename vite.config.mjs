import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ command, mode }) => {
  if (command !== 'serve' || loadEnv(mode, process.cwd()).VITE_USE_EMULATORS !== 'true') return {}
  const auth = 'http://' + (process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099')
  const database = 'http://' + (process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '127.0.0.1:9000')
  // Keep the emulators on loopback and use the site's address on every device.
  return {
    server: {
      proxy: {
        '/identitytoolkit.googleapis.com/': auth,
        '/securetoken.googleapis.com/': auth,
        '/.ws': { target: database, ws: true, changeOrigin: true },
        '/.lp': { target: database, changeOrigin: true },
      },
    },
  }
})
