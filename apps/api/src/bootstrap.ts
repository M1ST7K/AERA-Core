import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import {
  CredentialVault,
  DEMO_CONNECTIONS,
  DEMO_USER_ID,
  DEMO_WORKSPACE_ID,
  IntegrationRuntime,
  provisionDemoWorkspace,
} from '@aera/integration-runtime'
import { createApp } from './app'
import { SessionStore } from './sessions'

export type BootstrapOptions = {
  now?: () => Date
  corsOrigins?: readonly string[]
  credentialsKeyBase64?: string
  /** Defaults to the in-memory store; pass a DrizzleTenantStore to run on PostgreSQL. */
  store?: TenantStore
}

/**
 * Local/demo composition: the fictional demo workspace is provisioned through the real
 * connector pipeline into the given tenant store (in-memory or PostgreSQL).
 */
export async function bootstrapDemoApi(options: BootstrapOptions = {}) {
  const now = options.now ?? (() => new Date())
  const vault = new CredentialVault(
    options.credentialsKeyBase64 ? { keyBase64: options.credentialsKeyBase64 } : {},
  )
  const runtime = new IntegrationRuntime({
    store: options.store ?? new MemoryTenantStore(),
    vault,
    now,
  })
  const { dataset } = await provisionDemoWorkspace(runtime, { now: now() })
  const sessions = new SessionStore(now)
  const app = createApp({
    runtime,
    now,
    sessions,
    users: new Map([[DEMO_USER_ID, { displayName: 'Демо-владелец' }]]),
    trackingSites: new Map([
      [
        dataset.siteKey,
        { workspaceId: DEMO_WORKSPACE_ID, connectionId: DEMO_CONNECTIONS.tracking },
      ],
    ]),
    corsOrigins: options.corsOrigins ?? [],
    demoUserId: DEMO_USER_ID,
  })
  return { app, runtime, sessions, dataset }
}
