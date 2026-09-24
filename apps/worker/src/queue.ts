import { randomUUID } from 'node:crypto'
import { decideRetry, type BackoffOptions } from '@aera/connector-sdk'

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'dead_lettered'

export type Job<P = unknown> = {
  id: string
  type: string
  workspaceId: string
  payload: P
  /** Jobs with the same key are enqueued once while pending (blueprint §24). */
  idempotencyKey: string
  status: JobStatus
  attempts: number
  maxAttempts: number
  runAt: number
  lastError: string | null
  createdAt: number
  finishedAt: number | null
}

export type EnqueueInput<P> = {
  type: string
  workspaceId: string
  payload: P
  idempotencyKey: string
  runAt?: number
  maxAttempts?: number
}

/**
 * In-memory job queue with retries and a dead-letter list. The interface matches what the
 * Postgres-backed queue (SKIP LOCKED) implements in production.
 */
export class JobQueue {
  private readonly jobs = new Map<string, Job>()

  constructor(
    private readonly now: () => number,
    private readonly backoff: BackoffOptions = {},
  ) {}

  enqueue<P>(input: EnqueueInput<P>): Job<P> {
    const pending = [...this.jobs.values()].find(
      (j) =>
        j.idempotencyKey === input.idempotencyKey &&
        (j.status === 'queued' || j.status === 'running'),
    )
    if (pending) return pending as Job<P>
    const at = this.now()
    const job: Job<P> = {
      id: randomUUID(),
      type: input.type,
      workspaceId: input.workspaceId,
      payload: input.payload,
      idempotencyKey: input.idempotencyKey,
      status: 'queued',
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 5,
      runAt: input.runAt ?? at,
      lastError: null,
      createdAt: at,
      finishedAt: null,
    }
    this.jobs.set(job.id, job)
    return job
  }

  claimDue(limit: number): Job[] {
    const at = this.now()
    const due = [...this.jobs.values()]
      .filter((j) => j.status === 'queued' && j.runAt <= at)
      .sort((a, b) => a.runAt - b.runAt)
      .slice(0, limit)
    for (const job of due) {
      job.status = 'running'
      job.attempts += 1
    }
    return due
  }

  complete(jobId: string): void {
    const job = this.require(jobId)
    job.status = 'succeeded'
    job.finishedAt = this.now()
  }

  fail(jobId: string, error: unknown): Job {
    const job = this.require(jobId)
    const decision = decideRetry(error, job.attempts, job.maxAttempts, this.backoff)
    job.lastError =
      error instanceof Error
        ? ('code' in error && typeof error.code === 'string' && error.code) || error.name
        : 'unknown'
    if (decision.action === 'retry') {
      job.status = 'queued'
      job.runAt = this.now() + decision.delayMs
    } else {
      job.status = decision.action === 'dead_letter' ? 'dead_lettered' : 'failed'
      job.finishedAt = this.now()
    }
    return job
  }

  /** Dead-lettered jobs can be replayed manually after the cause is fixed (blueprint §62). */
  replay(jobId: string): void {
    const job = this.require(jobId)
    if (job.status !== 'dead_lettered') throw new Error('Only dead-lettered jobs can be replayed')
    job.status = 'queued'
    job.attempts = 0
    job.runAt = this.now()
    job.finishedAt = null
  }

  list(status?: JobStatus): Job[] {
    return [...this.jobs.values()].filter((j) => status === undefined || j.status === status)
  }

  stats(): Record<JobStatus, number> {
    const out: Record<JobStatus, number> = {
      queued: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      dead_lettered: 0,
    }
    for (const job of this.jobs.values()) out[job.status] += 1
    return out
  }

  private require(jobId: string): Job {
    const job = this.jobs.get(jobId)
    if (!job) throw new Error(`Unknown job ${jobId}`)
    return job
  }
}
