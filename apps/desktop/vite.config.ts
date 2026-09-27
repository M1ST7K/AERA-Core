import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const host = process.env['TAURI_DEV_HOST']
const officialRelease = process.env['VITE_AERA_RELEASE'] === '1'
const releaseApiUrl = process.env['VITE_AERA_API_URL']
const autoDemo = process.env['VITE_AERA_AUTO_DEMO'] === '1'

if (officialRelease) {
  if (autoDemo) throw new Error('Official releases cannot enable automatic demo login')
  if (!releaseApiUrl) throw new Error('VITE_AERA_API_URL is required for an official release')
  const api = new URL(releaseApiUrl)
  if (api.protocol !== 'https:' || ['localhost', '127.0.0.1', '::1'].includes(api.hostname))
    throw new Error('Official releases require a non-local HTTPS VITE_AERA_API_URL')
}

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  envPrefix: ['VITE_'],
  server: {
    port: 1420,
    strictPort: true,
    ...(host ? { host, hmr: { protocol: 'ws', host, port: 1421 } } : {}),
    watch: { ignored: ['**/src-tauri/**'] },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
})
