import { createTracker, type TrackerEnv } from './tracker'

/**
 * Browser entry. Usage on a client site:
 *   <script async src=".../aera.js" data-site-key="SITE_KEY" data-endpoint="https://api.../v1/tracking/collect"></script>
 * Forms marked with data-aera-form get a hidden aera_lead_id field that the business system stores.
 */
declare global {
  interface Window {
    aera?: ReturnType<typeof createTracker>
  }
}

function boot() {
  const script = document.currentScript as HTMLScriptElement | null
  const siteKey = script?.dataset['siteKey']
  const endpoint = script?.dataset['endpoint']
  if (!siteKey || !endpoint || window.aera) return

  const env: TrackerEnv = {
    href: location.href,
    referrer: document.referrer,
    storage: {
      get: (k) => sessionStorage.getItem(k),
      set: (k, v) => sessionStorage.setItem(k, v),
    },
    send: async (url, body) => {
      if (navigator.sendBeacon?.(url, new Blob([body], { type: 'application/json' }))) return true
      const res = await fetch(url, {
        method: 'POST',
        body,
        keepalive: true,
        headers: { 'content-type': 'application/json' },
        credentials: 'omit',
      })
      return res.ok
    },
    now: () => Date.now(),
    random: () => Math.random(),
    schedule: (fn, ms) => void setTimeout(fn, ms),
  }

  const tracker = createTracker({ siteKey, endpoint }, env)
  window.aera = tracker
  tracker.pageView()

  document.addEventListener(
    'submit',
    (e) => {
      try {
        const form = e.target
        if (!(form instanceof HTMLFormElement) || !form.hasAttribute('data-aera-form')) return
        let input = form.querySelector<HTMLInputElement>('input[name="aera_lead_id"]')
        if (!input) {
          input = document.createElement('input')
          input.type = 'hidden'
          input.name = 'aera_lead_id'
          form.appendChild(input)
        }
        if (!input.value) input.value = tracker.leadId()
        tracker.formSubmit(input.value)
        void tracker.flush()
      } catch {
        // Never interfere with the host form.
      }
    },
    true,
  )
}

try {
  boot()
} catch {
  // Tracking must never break the host page.
}
