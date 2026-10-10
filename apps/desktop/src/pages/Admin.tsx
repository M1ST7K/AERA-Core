import { ApiError } from '@aera/api-client'
import type { AdminSearchDto, AdminUserDetailDto, AdminWorkspaceDetailDto } from '@aera/contracts'
import type { EntitlementKey } from '@aera/domain'
import { Card, EmptyState, Spinner } from '@aera/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState, type FormEvent } from 'react'
import { api, getSessionState, logout } from '../api'

type Selected = { kind: 'workspace'; id: string } | { kind: 'user'; id: string } | null

const ENTITLEMENTS: EntitlementKey[] = [
  'analytics.dashboard',
  'analytics.advanced',
  'crm.integrations.max',
  'exports.enabled',
  'team.maxMembers',
  'locations.max',
  'history.days',
  'api.enabled',
  'ai.enabled',
]
const BOOLEAN_ENTITLEMENTS = new Set<EntitlementKey>([
  'analytics.dashboard',
  'analytics.advanced',
  'exports.enabled',
  'api.enabled',
  'ai.enabled',
])

const fmt = (value: string | null) => (value ? new Date(value).toLocaleString('ru-RU') : '—')

function ErrorLine({ error }: { error: unknown }) {
  if (!error) return null
  const text =
    error instanceof ApiError
      ? `${error.code} · ${error.messageKey}`
      : error instanceof Error
        ? error.message
        : 'Неизвестная ошибка'
  return (
    <p className="admin-error" role="alert">
      {text}
    </p>
  )
}

function StatusPill({ children, tone = 'neutral' }: { children: string; tone?: string }) {
  return <span className={`admin-pill admin-pill--${tone}`}>{children}</span>
}

function SearchSection({
  result,
  onSelect,
}: {
  result: AdminSearchDto
  onSelect: (selected: Exclude<Selected, null>) => void
}) {
  const groups = [
    {
      title: 'Пользователи',
      items: result.users.map((user) => ({
        key: `user:${user.id}`,
        title: user.displayName || user.email,
        meta: `${user.email} · ${user.status} · ${user.platformRole}`,
        select: () => onSelect({ kind: 'user', id: user.id }),
      })),
    },
    {
      title: 'Организации',
      items: result.workspaces.map((workspace) => ({
        key: `workspace:${workspace.id}`,
        title: workspace.name,
        meta: `${workspace.id} · ${workspace.status}`,
        select: () => onSelect({ kind: 'workspace', id: workspace.id }),
      })),
    },
    {
      title: 'Подписки',
      items: result.subscriptions.map((subscription) => ({
        key: `subscription:${subscription.workspaceId}:${subscription.id}`,
        title: subscription.providerSubscriptionId ?? subscription.id,
        meta: `${subscription.status} · workspace ${subscription.workspaceId}`,
        select: () => onSelect({ kind: 'workspace', id: subscription.workspaceId }),
      })),
    },
    {
      title: 'Платежи',
      items: result.payments.map((payment) => ({
        key: `payment:${payment.workspaceId}:${payment.id}`,
        title: payment.providerPaymentId,
        meta: `${payment.status} · ${(payment.amountMinor / 100).toLocaleString('ru-RU')} ${payment.currency}`,
        select: () => onSelect({ kind: 'workspace', id: payment.workspaceId }),
      })),
    },
    {
      title: 'Интеграции',
      items: result.integrations.map((integration) => ({
        key: `integration:${integration.workspaceId}:${integration.id}`,
        title: integration.displayName,
        meta: `${integration.providerKey} · ${integration.status} · ${integration.id}`,
        select: () => onSelect({ kind: 'workspace', id: integration.workspaceId }),
      })),
    },
  ].filter((group) => group.items.length > 0)

  if (!groups.length)
    return (
      <EmptyState title="Ничего не найдено" body="Проверьте email, ID или название организации." />
    )

  return (
    <div className="admin-search-groups">
      {groups.map((group) => (
        <section key={group.title} className="admin-result-group">
          <h3>{group.title}</h3>
          <div className="admin-result-list">
            {group.items.map((item) => (
              <button
                key={item.key}
                type="button"
                className="admin-result-row"
                onClick={item.select}
              >
                <strong>{item.title}</strong>
                <span>{item.meta}</span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

function UserDetail({ userId }: { userId: string }) {
  const detail = useQuery({
    queryKey: ['admin-user', userId],
    queryFn: () => api.adminUser(userId),
  })
  if (detail.isPending) return <Spinner label="Загружаем пользователя" />
  if (detail.isError) return <ErrorLine error={detail.error} />
  const data: AdminUserDetailDto = detail.data

  return (
    <div className="admin-detail-stack">
      <Card className="admin-hero-card">
        <div className="admin-hero-head">
          <div>
            <span className="admin-eyebrow">Identity</span>
            <h2>{data.user.displayName}</h2>
            <p>{data.user.email}</p>
          </div>
          <div className="admin-pill-row">
            <StatusPill tone={data.user.status === 'ACTIVE' ? 'good' : 'bad'}>
              {data.user.status}
            </StatusPill>
            <StatusPill tone={data.user.platformRole === 'USER' ? 'neutral' : 'accent'}>
              {data.user.platformRole}
            </StatusPill>
          </div>
        </div>
        <div className="admin-facts">
          <span>
            <b>ID</b>
            {data.user.id}
          </span>
          <span>
            <b>Email verified</b>
            {fmt(data.user.emailVerifiedAt)}
          </span>
          <span>
            <b>Создан</b>
            {fmt(data.user.createdAt)}
          </span>
          <span>
            <b>Обновлён</b>
            {fmt(data.user.updatedAt)}
          </span>
        </div>
      </Card>

      <div className="admin-grid-2">
        <Card title="Организации">
          <div className="admin-table-list">
            {data.memberships.length ? (
              data.memberships.map((membership) => (
                <div className="admin-table-row" key={membership.workspaceId}>
                  <div>
                    <strong>{membership.workspaceName}</strong>
                    <span>{membership.workspaceId}</span>
                  </div>
                  <div className="admin-row-meta">
                    <StatusPill>{membership.role}</StatusPill>
                    <StatusPill tone={membership.workspaceStatus === 'active' ? 'good' : 'warn'}>
                      {membership.workspaceStatus}
                    </StatusPill>
                  </div>
                </div>
              ))
            ) : (
              <p className="aera-muted">Нет членства в организациях.</p>
            )}
          </div>
        </Card>

        <Card title="Сессии">
          <div className="admin-table-list">
            {data.sessions.length ? (
              data.sessions.map((session) => (
                <div className="admin-table-row" key={session.id}>
                  <div>
                    <strong>{session.client}</strong>
                    <span>{session.userAgent || session.deviceId}</span>
                  </div>
                  <div className="admin-row-meta">
                    <span>{fmt(session.lastUsedAt)}</span>
                    <StatusPill tone={session.revokedAt ? 'warn' : 'good'}>
                      {session.revokedAt ? 'revoked' : 'active'}
                    </StatusPill>
                  </div>
                </div>
              ))
            ) : (
              <p className="aera-muted">Сессий нет.</p>
            )}
          </div>
        </Card>
      </div>

      <Card title="Identity audit">
        <div className="admin-timeline">
          {data.audit.length ? (
            data.audit.map((entry) => (
              <div className="admin-timeline-row" key={entry.id}>
                <span>{fmt(entry.at)}</span>
                <strong>{entry.action}</strong>
                <code>
                  {entry.targetType}:{entry.targetId}
                </code>
                {Object.keys(entry.details).length > 0 && (
                  <small>{JSON.stringify(entry.details)}</small>
                )}
              </div>
            ))
          ) : (
            <p className="aera-muted">Событий нет.</p>
          )}
        </div>
      </Card>
    </div>
  )
}

function WorkspaceDetail({ workspaceId, canMutate }: { workspaceId: string; canMutate: boolean }) {
  const client = useQueryClient()
  const detail = useQuery({
    queryKey: ['admin-workspace', workspaceId],
    queryFn: () => api.adminWorkspace(workspaceId),
  })
  const [reason, setReason] = useState('')
  const [trialEndsAt, setTrialEndsAt] = useState('')
  const [entitlementKey, setEntitlementKey] = useState<EntitlementKey>('exports.enabled')
  const [entitlementValue, setEntitlementValue] = useState('true')
  const [entitlementEndsAt, setEntitlementEndsAt] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<unknown>()
  const reasonValid = reason.trim().length >= 5

  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ['admin-workspace', workspaceId] })
  }
  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key)
    setActionError(undefined)
    try {
      await action()
      await refresh()
    } catch (error) {
      setActionError(error)
    } finally {
      setBusy(null)
    }
  }

  if (detail.isPending) return <Spinner label="Загружаем организацию" />
  if (detail.isError) return <ErrorLine error={detail.error} />
  const data: AdminWorkspaceDetailDto = detail.data

  const entitlementIsBoolean = BOOLEAN_ENTITLEMENTS.has(entitlementKey)
  const parsedEntitlementValue = entitlementIsBoolean
    ? entitlementValue === 'true'
    : Number(entitlementValue)
  const currentEntitlementValue = (data.entitlements.values as Record<string, boolean | number>)[
    entitlementKey
  ]
  const numericEntitlementFloor =
    typeof currentEntitlementValue === 'number' ? currentEntitlementValue : 0

  const workspaceMutable = data.workspace.status !== 'deleted'

  return (
    <div className="admin-detail-stack">
      <Card className="admin-hero-card">
        <div className="admin-hero-head">
          <div>
            <span className="admin-eyebrow">Organization</span>
            <h2>{data.workspace.name}</h2>
            <p>{data.workspace.id}</p>
          </div>
          <div className="admin-pill-row">
            <StatusPill tone={data.workspace.status === 'active' ? 'good' : 'warn'}>
              {data.workspace.status}
            </StatusPill>
            {data.workspace.isDemo && <StatusPill tone="accent">DEMO</StatusPill>}
          </div>
        </div>
        <div className="admin-facts">
          <span>
            <b>Plan</b>
            {data.currentPlan?.name ?? '—'}
          </span>
          <span>
            <b>Subscription</b>
            {data.subscription?.status ?? '—'}
          </span>
          <span>
            <b>Trial</b>
            {data.trial.status}
          </span>
          <span>
            <b>CRM</b>
            {data.integrations.length}
          </span>
          <span>
            <b>Members</b>
            {data.members.length}
          </span>
        </div>
      </Card>

      {canMutate && workspaceMutable && (
        <Card title="Support actions" className="admin-actions-card">
          <label className="field">
            <span>Причина действия</span>
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={2}
              placeholder="Обязательная причина для audit trail"
            />
          </label>
          <div className="admin-action-row">
            <button
              type="button"
              className={`aera-button ${data.workspace.status === 'active' ? 'aera-button--danger' : ''}`}
              disabled={
                busy !== null ||
                !reasonValid ||
                data.workspace.isDemo ||
                data.workspace.status === 'deleted'
              }
              onClick={() =>
                void run('status', () =>
                  api.adminSetWorkspaceStatus(workspaceId, {
                    status: data.workspace.status === 'active' ? 'suspended' : 'active',
                    reason,
                  }),
                )
              }
            >
              {data.workspace.status === 'deleted'
                ? 'Workspace удалён'
                : data.workspace.status === 'active'
                  ? 'Приостановить workspace'
                  : 'Восстановить workspace'}
            </button>
            <button
              type="button"
              className="aera-button aera-button--secondary"
              disabled={busy !== null || !reasonValid}
              onClick={() =>
                void run('refresh', () => api.adminRefreshEntitlements(workspaceId, { reason }))
              }
            >
              Пересчитать entitlements
            </button>
          </div>
          <div className="admin-action-grid">
            <div>
              <strong>Продлить trial</strong>
              <input
                type="datetime-local"
                value={trialEndsAt}
                onChange={(event) => setTrialEndsAt(event.target.value)}
              />
              <button
                type="button"
                className="aera-button aera-button--secondary"
                disabled={busy !== null || !reasonValid || !trialEndsAt}
                onClick={() =>
                  void run('trial', () =>
                    api.adminExtendTrial(workspaceId, {
                      endsAt: new Date(trialEndsAt).toISOString(),
                      reason,
                    }),
                  )
                }
              >
                Продлить
              </button>
            </div>
            <div>
              <strong>Временный entitlement</strong>
              <select
                value={entitlementKey}
                onChange={(event) => {
                  const next = event.target.value as EntitlementKey
                  const current = (data.entitlements.values as Record<string, boolean | number>)[
                    next
                  ]
                  setEntitlementKey(next)
                  setEntitlementValue(
                    BOOLEAN_ENTITLEMENTS.has(next)
                      ? 'true'
                      : String(typeof current === 'number' ? current : 0),
                  )
                }}
              >
                {ENTITLEMENTS.map((key) => (
                  <option key={key} value={key}>
                    {key}
                  </option>
                ))}
              </select>
              {entitlementIsBoolean ? (
                <input value="true" readOnly aria-label="Boolean entitlement grant value" />
              ) : (
                <input
                  type="number"
                  min={String(Math.max(0, numericEntitlementFloor))}
                  step="1"
                  value={entitlementValue}
                  onChange={(event) => setEntitlementValue(event.target.value)}
                />
              )}
              <input
                type="datetime-local"
                value={entitlementEndsAt}
                onChange={(event) => setEntitlementEndsAt(event.target.value)}
              />
              <button
                type="button"
                className="aera-button aera-button--secondary"
                disabled={
                  busy !== null ||
                  !reasonValid ||
                  !entitlementEndsAt ||
                  (!entitlementIsBoolean &&
                    (!Number.isFinite(parsedEntitlementValue as number) ||
                      !Number.isInteger(parsedEntitlementValue as number) ||
                      (parsedEntitlementValue as number) < numericEntitlementFloor))
                }
                onClick={() =>
                  void run('grant', () =>
                    api.adminGrantTemporaryEntitlement(workspaceId, {
                      key: entitlementKey,
                      value: parsedEntitlementValue,
                      endsAt: new Date(entitlementEndsAt).toISOString(),
                      reason,
                    }),
                  )
                }
              >
                Выдать временно
              </button>
            </div>
          </div>
          <ErrorLine error={actionError} />
        </Card>
      )}

      <div className="admin-grid-2">
        <Card title="Команда">
          <div className="admin-table-list">
            {data.members.map((member) => (
              <div className="admin-table-row" key={member.userId}>
                <div>
                  <strong>{member.displayName}</strong>
                  <span>{member.email ?? member.userId}</span>
                </div>
                <div className="admin-row-meta">
                  <StatusPill>{member.role}</StatusPill>
                  <StatusPill>{member.status}</StatusPill>
                </div>
              </div>
            ))}
          </div>
        </Card>
        <Card title="Entitlements">
          <div className="admin-entitlements">
            {Object.entries(data.entitlements.values).map(([key, value]) => (
              <div key={key}>
                <span>{key}</span>
                <strong>{String(value)}</strong>
              </div>
            ))}
          </div>
        </Card>
      </div>

      <Card title="Интеграции">
        <div className="admin-table-list">
          {data.integrations.map((integration) => (
            <div className="admin-table-row" key={integration.id}>
              <div>
                <strong>{integration.displayName}</strong>
                <span>
                  {integration.providerKey} · {integration.id}
                </span>
                {integration.lastErrorCode && <small>{integration.lastErrorCode}</small>}
              </div>
              <div className="admin-row-meta">
                <StatusPill tone={integration.status === 'healthy' ? 'good' : 'warn'}>
                  {integration.status}
                </StatusPill>
                {canMutate && workspaceMutable && integration.status !== 'disconnected' && (
                  <>
                    <button
                      type="button"
                      className="link-button"
                      disabled={busy !== null || !reasonValid}
                      onClick={() =>
                        void run(`sync:${integration.id}`, () =>
                          api.adminRetrySync(workspaceId, integration.id, { reason }),
                        )
                      }
                    >
                      Retry sync
                    </button>
                    <button
                      type="button"
                      className="link-button link-button--danger"
                      disabled={busy !== null || !reasonValid}
                      onClick={() => {
                        if (window.confirm(`Отключить ${integration.displayName}?`))
                          void run(`disable:${integration.id}`, () =>
                            api.adminDisableIntegration(workspaceId, integration.id, { reason }),
                          )
                      }}
                    >
                      Отключить
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      </Card>

      <div className="admin-grid-2">
        <Card title="Sync jobs">
          <div className="admin-timeline">
            {data.recentSync.map((job) => (
              <div className="admin-timeline-row" key={job.id}>
                <span>{fmt(job.startedAt)}</span>
                <strong>
                  {job.kind} · {job.state}
                </strong>
                <code>{job.connectionId}</code>
                {job.errorCode && <small>{job.errorCode}</small>}
              </div>
            ))}
          </div>
        </Card>

        <Card title="Payment webhooks">
          <div className="admin-timeline">
            {data.webhooks.length ? (
              data.webhooks.map((event) => (
                <div className="admin-timeline-row" key={event.id}>
                  <span>{fmt(event.receivedAt)}</span>
                  <strong>{event.type}</strong>
                  <code>
                    {event.status} · attempts {event.attempts}
                  </code>
                  {event.errorCode && <small>{event.errorCode}</small>}
                  {canMutate && workspaceMutable && event.status === 'FAILED' && (
                    <button
                      type="button"
                      className="link-button"
                      disabled={busy !== null || !reasonValid}
                      onClick={() =>
                        void run(`webhook:${event.id}`, () =>
                          api.adminRetryWebhook(workspaceId, event.id, { reason }),
                        )
                      }
                    >
                      Retry webhook
                    </button>
                  )}
                </div>
              ))
            ) : (
              <p className="aera-muted">Webhook events не найдены.</p>
            )}
          </div>
        </Card>
      </div>

      <Card title="Платежи">
        <div className="admin-table-list">
          {data.payments.length ? (
            data.payments.map((payment) => (
              <div className="admin-table-row" key={payment.id}>
                <div>
                  <strong>{payment.providerPaymentId}</strong>
                  <span>{fmt(payment.createdAt)}</span>
                </div>
                <div className="admin-row-meta">
                  <StatusPill
                    tone={
                      payment.status === 'SUCCEEDED'
                        ? 'good'
                        : payment.status === 'FAILED'
                          ? 'bad'
                          : 'neutral'
                    }
                  >
                    {payment.status}
                  </StatusPill>
                  <strong>
                    {(payment.amountMinor / 100).toLocaleString('ru-RU')} {payment.currency}
                  </strong>
                </div>
              </div>
            ))
          ) : (
            <p className="aera-muted">Платежей нет.</p>
          )}
        </div>
      </Card>

      <Card title="Workspace audit">
        <div className="admin-timeline">
          {data.audit.map((entry) => (
            <div className="admin-timeline-row" key={entry.id}>
              <span>{fmt(entry.at)}</span>
              <strong>{entry.action}</strong>
              <code>
                {entry.actorId} → {entry.targetType}:{entry.targetId}
              </code>
              {Object.keys(entry.details).length > 0 && (
                <small>{JSON.stringify(entry.details)}</small>
              )}
            </div>
          ))}
        </div>
      </Card>
    </div>
  )
}

export function AdminPage({ onExit }: { onExit?: () => void }) {
  const session = getSessionState()
  const role =
    session.status === 'signed_in' || session.status === 'verification_required'
      ? session.user.platformRole
      : 'USER'
  const canRead = role === 'ADMIN' || role === 'SUPPORT'
  const canMutate = role === 'ADMIN'
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [selected, setSelected] = useState<Selected>(null)
  const search = useQuery({
    queryKey: ['admin-search', submitted],
    queryFn: () => api.adminSearch(submitted),
    enabled: submitted.length >= 2,
  })

  const resultCounts = useMemo(() => {
    if (!search.data) return 0
    return (
      search.data.users.length +
      search.data.workspaces.length +
      search.data.subscriptions.length +
      search.data.payments.length +
      search.data.integrations.length
    )
  }, [search.data])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const value = query.trim()
    if (value.length >= 2) {
      setSubmitted(value)
      setSelected(null)
    }
  }

  if (!canRead)
    return (
      <div className="admin-shell">
        <Card>
          <EmptyState title="Нет доступа к AERA Admin" />
        </Card>
      </div>
    )

  return (
    <div className="admin-shell">
      <aside className="admin-sidebar">
        <div className="admin-brand">
          <span className="admin-brand-mark">A</span>
          <div>
            <strong>AERA Admin</strong>
            <span>internal control plane</span>
          </div>
        </div>
        <div className="admin-operator">
          <span>Operator</span>
          <strong>{session.status === 'signed_in' ? session.user.email : '—'}</strong>
          <StatusPill tone={role === 'ADMIN' ? 'accent' : 'neutral'}>{role ?? 'USER'}</StatusPill>
        </div>
        <button
          type="button"
          className="admin-nav-button is-active"
          onClick={() => setSelected(null)}
        >
          Поиск
        </button>
        <div className="admin-sidebar-foot">
          {onExit && (
            <button type="button" className="admin-nav-button" onClick={onExit}>
              ← В продукт
            </button>
          )}
          <button type="button" className="admin-nav-button" onClick={() => void logout()}>
            Выйти
          </button>
        </div>
      </aside>

      <main className="admin-main">
        <header className="admin-topbar">
          <div>
            <span className="admin-eyebrow">Phase 10 · Support operations</span>
            <h1>Control plane</h1>
          </div>
          {!canMutate && <StatusPill tone="warn">READ ONLY SUPPORT</StatusPill>}
        </header>

        <section className="admin-search-panel">
          <form onSubmit={submit} className="admin-search-form">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Email, user ID, organization, subscription, payment, integration…"
              aria-label="Admin search"
            />
            <button type="submit" className="aera-button" disabled={query.trim().length < 2}>
              Найти
            </button>
          </form>
          {search.data && <span className="admin-search-count">Найдено: {resultCounts}</span>}
        </section>

        <section className="admin-content">
          {selected?.kind === 'workspace' ? (
            <WorkspaceDetail workspaceId={selected.id} canMutate={canMutate} />
          ) : selected?.kind === 'user' ? (
            <UserDetail userId={selected.id} />
          ) : submitted.length >= 2 && search.isPending ? (
            <Spinner label="Ищем" />
          ) : search.isError ? (
            <ErrorLine error={search.error} />
          ) : search.data ? (
            <SearchSection result={search.data} onSelect={setSelected} />
          ) : (
            <Card className="admin-welcome-card">
              <span className="admin-eyebrow">Поиск без tenant context</span>
              <h2>Найдите клиента или организацию</h2>
              <p>
                Внутренний поиск работает по Identity, организациям, подпискам, платежам и
                интеграциям. Workspace OWNER не получает доступ к этой поверхности.
              </p>
            </Card>
          )}
        </section>
      </main>
    </div>
  )
}
