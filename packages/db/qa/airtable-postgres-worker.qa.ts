/**
 * A separate OS process and PostgreSQL connection for synthetic QA.
 * Never contacts Airtable or any application production service.
 */
import { createPostgresDb, DrizzleTenantStore } from '../src/index'

const workspace = process.argv[2]
const url = process.env.AERA_QA_AIRTABLE_PG_URL
if (!workspace || !/^ws_airtable_qa_[abc]$/.test(workspace) || !url)
  throw new Error('Disposable QA worker configuration required')

type Job = {
  type: 'run'
  phase: string
  base: string
  count: number
  status: number
  holdMs: number
}
type Event = {
  type: 'ready' | 'dispatch' | 'done' | 'failed'
  phase?: string
  base?: string
  at?: number
}

function emit(event: Event): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send) return reject(new Error('IPC parent required'))
    process.send(event, (error) => (error ? reject(error) : resolve()))
  })
}

async function main() {
  const { db, close } = createPostgresDb(url!)
  try {
    const repo = await new DrizzleTenantStore(db).forWorkspace(workspace!)
    await emit({ type: 'ready' })
    process.once('message', async (message: unknown) => {
      const job = message as Partial<Job>
      try {
        if (
          job.type !== 'run' ||
          typeof job.phase !== 'string' ||
          typeof job.base !== 'string' ||
          !/^app[A-Za-z0-9]{14}$/.test(job.base) ||
          !Number.isInteger(job.count) ||
          (job.count ?? 0) < 1 ||
          (job.count ?? 0) > 32 ||
          ![200, 429].includes(job.status ?? 0) ||
          !Number.isInteger(job.holdMs) ||
          (job.holdMs ?? -1) < 0 ||
          (job.holdMs ?? 0) > 3_000
        )
          throw new Error('Invalid synthetic QA job')
        await Promise.all(
          Array.from({ length: job.count! }, () =>
            repo.withAirtableRequestGate(job.base!, async () => {
              // Timestamp the actual send callback, not the earlier DB reservation.
              await emit({ type: 'dispatch', phase: job.phase, base: job.base, at: Date.now() })
              if (job.holdMs)
                await new Promise((resolve) => setTimeout(resolve, job.holdMs))
              return { status: job.status! }
            }),
          ),
        )
        await emit({ type: 'done', phase: job.phase })
      } catch {
        await emit({ type: 'failed', phase: job.phase })
      } finally {
        await close()
        process.disconnect?.()
      }
    })
  } catch {
    await close()
    await emit({ type: 'failed' })
    process.exitCode = 1
  }
}
void main()
