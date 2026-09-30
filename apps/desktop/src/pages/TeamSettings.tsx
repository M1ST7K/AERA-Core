import { ApiError } from '@aera/api-client'
import { Card, EmptyState, Spinner, useI18n } from '@aera/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api, getSessionState } from '../api'
import { useWorkspace } from '../state'
import { PageHeader } from './common'
import { Field } from './form'

export function TeamSettingsPage() {
  const { t } = useI18n()
  const client = useQueryClient()
  const { workspace } = useWorkspace()
  const canView = workspace.permissions.includes('members.read')
  const canManage = workspace.permissions.includes('members.manage')
  const isOwner = workspace.role === 'owner'
  const session = getSessionState()
  const currentUserId =
    session.status === 'signed_in' || session.status === 'verification_required'
      ? session.user.id
      : null
  const team = useQuery({
    queryKey: ['team', workspace.id],
    queryFn: () => api.team(workspace.id),
    enabled: canView,
    staleTime: 10_000,
  })
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<'admin' | 'member'>('member')
  const [inviteError, setInviteError] = useState<string>()
  const [inviting, setInviting] = useState(false)
  const [action, setAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string>()

  const refreshTeam = () => client.invalidateQueries({ queryKey: ['team', workspace.id] })

  const invite = async (event: FormEvent) => {
    event.preventDefault()
    setInviteError(undefined)
    setInviting(true)
    try {
      await api.inviteTeamMember(workspace.id, { email, role: isOwner ? role : 'member' })
      setEmail('')
      setRole('member')
      await refreshTeam()
    } catch (error) {
      setInviteError(
        error instanceof ApiError ? (error.fields['email'] ?? error.code) : 'errors.generic',
      )
    } finally {
      setInviting(false)
    }
  }

  const revokeInvite = async (inviteId: string) => {
    setAction(`invite:${inviteId}`)
    setActionError(undefined)
    try {
      await api.revokeTeamInvite(workspace.id, inviteId)
      await refreshTeam()
    } catch (error) {
      setActionError(error instanceof ApiError ? error.messageKey : 'errors.generic')
    } finally {
      setAction(null)
    }
  }

  const updateMember = async (
    userId: string,
    patch: { role?: 'admin' | 'member'; status?: 'active' | 'suspended' },
  ) => {
    setAction(`member:${userId}`)
    setActionError(undefined)
    try {
      await api.updateTeamMember(workspace.id, userId, patch)
      await refreshTeam()
    } catch (error) {
      setActionError(error instanceof ApiError ? error.messageKey : 'errors.generic')
    } finally {
      setAction(null)
    }
  }

  const removeMember = async (userId: string) => {
    if (!window.confirm(t('settings.team.removeConfirm'))) return
    setAction(`member:${userId}`)
    setActionError(undefined)
    try {
      await api.removeTeamMember(workspace.id, userId)
      await refreshTeam()
    } catch (error) {
      setActionError(error instanceof ApiError ? error.messageKey : 'errors.generic')
    } finally {
      setAction(null)
    }
  }

  if (!canView)
    return (
      <div className="page settings-detail-page">
        <PageHeader title={t('settings.team.title')} />
        <Card>
          <EmptyState title={t('settings.team.noAccess')} />
        </Card>
      </div>
    )

  return (
    <div className="page settings-detail-page">
      <PageHeader title={t('settings.team.title')} />
      {canManage && (
        <Card className="settings-detail-card" title={t('settings.team.invite')}>
          <form className="settings-invite-form" onSubmit={(event) => void invite(event)}>
            <Field label={t('settings.team.email')} error={inviteError}>
              <input
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="name@company.ru"
              />
            </Field>
            <Field label={t('settings.team.role')}>
              <select
                value={isOwner ? role : 'member'}
                disabled={!isOwner}
                onChange={(event) => setRole(event.target.value as 'admin' | 'member')}
              >
                <option value="member">{t('role.member')}</option>
                {isOwner && <option value="admin">{t('role.admin')}</option>}
              </select>
            </Field>
            <button type="submit" className="aera-button" disabled={inviting}>
              {inviting ? t('app.loading') : t('settings.team.sendInvite')}
            </button>
          </form>
        </Card>
      )}

      <Card className="settings-detail-card" title={t('settings.team.members')}>
        {team.isPending ? (
          <Spinner label={t('app.loading')} />
        ) : team.isError ? (
          <p className="form-error">{t('settings.team.loadFailed')}</p>
        ) : (
          <div className="settings-team-list">
            {team.data.members.map((member) => {
              const mutable =
                canManage &&
                member.role !== 'owner' &&
                member.userId !== currentUserId &&
                (isOwner || member.role === 'member')
              const busy = action === `member:${member.userId}`
              return (
                <div className="settings-team-row" key={member.userId}>
                  <div>
                    <strong>{member.displayName}</strong>
                    <span>{member.email ?? '—'}</span>
                  </div>
                  <div className="settings-team-meta">
                    {isOwner && mutable ? (
                      <select
                        className="settings-team-role"
                        aria-label={t('settings.team.role')}
                        value={member.role}
                        disabled={busy}
                        onChange={(event) =>
                          void updateMember(member.userId, {
                            role: event.target.value as 'admin' | 'member',
                          })
                        }
                      >
                        <option value="member">{t('role.member')}</option>
                        <option value="admin">{t('role.admin')}</option>
                      </select>
                    ) : (
                      <span>{t(`role.${member.role}`)}</span>
                    )}
                    <span>
                      {member.status === 'active'
                        ? t('settings.team.statusActive')
                        : t('settings.team.statusSuspended')}
                    </span>
                    {mutable && (
                      <>
                        <button
                          type="button"
                          className="link-button"
                          disabled={busy}
                          onClick={() =>
                            void updateMember(member.userId, {
                              status: member.status === 'active' ? 'suspended' : 'active',
                            })
                          }
                        >
                          {busy
                            ? t('app.loading')
                            : member.status === 'active'
                              ? t('settings.team.suspend')
                              : t('settings.team.restore')}
                        </button>
                        <button
                          type="button"
                          className="link-button link-button--danger"
                          disabled={busy}
                          onClick={() => void removeMember(member.userId)}
                        >
                          {t('settings.team.remove')}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {actionError && <p className="form-error">{t(actionError)}</p>}
      </Card>

      <Card className="settings-detail-card" title={t('settings.team.pending')}>
        {team.isPending ? (
          <Spinner label={t('app.loading')} />
        ) : team.data?.invites.length ? (
          <div className="settings-team-list">
            {team.data.invites.map((inviteRow) => (
              <div className="settings-team-row" key={inviteRow.id}>
                <div>
                  <strong>{inviteRow.email}</strong>
                  <span>
                    {t('settings.team.expires', {
                      at: new Date(inviteRow.expiresAt).toLocaleString('ru-RU'),
                    })}
                  </span>
                </div>
                <div className="settings-team-meta">
                  <span>{t(`role.${inviteRow.role}`)}</span>
                  {canManage && (
                    <button
                      type="button"
                      className="link-button link-button--danger"
                      disabled={action !== null}
                      onClick={() => void revokeInvite(inviteRow.id)}
                    >
                      {action === `invite:${inviteRow.id}`
                        ? t('app.loading')
                        : t('settings.team.revoke')}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="aera-muted">{t('settings.team.noPending')}</p>
        )}
      </Card>
    </div>
  )
}
