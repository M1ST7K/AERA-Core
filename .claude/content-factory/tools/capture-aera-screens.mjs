// Capture real AERA product screens from the local fictional demo workspace (V7 product proofs).
// Prereq: `pnpm dev:api` and, in apps/desktop, `VITE_AERA_API_URL=http://127.0.0.1:8787/v1 VITE_AERA_AUTO_DEMO=1 npx vite --port 1420`.
// Every captured frame carries the app's own banner «Демо-пространство: все данные вымышлены»; keep it visible.
// Usage: node capture-aera-screens.cjs <outDir>
const out = process.argv[2] ?? '.'
// Playwright is pre-installed globally in the session; resolved through createRequire.
import { createRequire } from 'node:module'
const { chromium } = createRequire(import.meta.url)('playwright')
;(async () => {
  const b = await chromium.launch()
  const p = await b.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
  await p.goto('http://127.0.0.1:1420/', { waitUntil: 'networkidle' })
  await p.waitForTimeout(3000)
  for (const r of [
    '',
    'insights',
    'funnel',
    'sources',
    'revenue',
    'customers',
    'data-quality',
    'integrations',
  ]) {
    await p.goto('http://127.0.0.1:1420/#/' + r, { waitUntil: 'networkidle' })
    await p.waitForTimeout(2500)
    await p.screenshot({ path: `${out}/aera_${r || 'overview'}.png`, fullPage: true })
  }
  await b.close()
})()
