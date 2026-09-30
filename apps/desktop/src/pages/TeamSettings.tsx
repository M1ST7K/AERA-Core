import { ApiError } from '@aera/api-client'
import { Card, EmptyState, Spinner, useI18n } from '@aera/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api } from '../api'
import { useWorkspace } from '../state'
import { PageHeader } from './common'
import { Field, FieldError } from './form'

export function TeamSettingsPage() {
  const { t } = useI18n()
  const client = useQueryClient()
  const { workspace } = useWorkspace()
  const canManage = workspace.permissions.includes('members.manage')
  const team = useQuery({
    queryKey: ['team', workspace.id],
    queryFn: () => api.team(workspace.id),
    enabled: canManage,
    staleTime: 10_000,
  })
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<'admin' | 'member'>('member')
  const [inviteError, setInviteError] = useState<string>()
  const [inviting, setInviting] = useState(false)
  const [action, setAction] = useState<string | null>(null)

  const invite = async (event: FormEvent) => {
    event.preventDefault()
    setInviteError(undefined)
    setInviting(true)
    try {
      await api.inviteTeamMember(workspace.id, { email, role })
      setEmail('')
      setRole('member')
      await client.invalidateQueries({ queryKey: ['team', workspace.id] })
    } catch (error) {
      setInviteError(
        error instanceof ApiError ? (error.fields['email'] ?? error.code) : 'errors.generic',
      )
    } finally {
      setInviting(false)
    }
  }

  const revokeInvite = async (inviteId: string) => {
    setAction(inviteId)
    try {
      await api.revokeTeamInvite(workspace.id, inviteId)
      await client.invalidateQueries({ queryKey: ['team', workspace.id] })
    } finally {
      setAction(null)
    }
  }

  if (!canManage)
    return (
      <div className="page settings-detail-page">
        <PageHeader title={t('settings.team.title')} />
        <Card>
          <EmptyState title={t('settings.team.ownerOnly')} />
        </Card>
      </div>
    )

  return (
    <div className="page settings-detail-page">
      <PageHeader title={t('settings.team.title')} />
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
            <select value={role} onChange={(event) => setRole(event.target.value as 'admin' | 'member')}>
              <option value="member">{t('role.member')}</option>
              <option value="admin">{t('role.admin')}</option>
            </select>
          </Field>
          <button type="submit" className="aera-button" disabled={inviting}>
            {inviting ? t('app.loading') : t('settings.team.sendInvite')}
          </button>
        </form>
      </Card>

      <Card className="settings-detail-card" title={t('settings.team.members')}>
        {team.isPending ? (
          <Spinner label={t('app.loading')} />
        ) : team.isError ? (
          <p className="form-error">{t('settings.team.loadFailed')}</p>
        ) : (
          <div className="settings-team-list">
            {team.data.members.map((member) => (
              <div className="settings-team-row" key={member.userId}>
                <div>
                  <strong>{member.displayName}</strong>
                  <span>{member.email ?? '—'}</span>
                </div>
                <div className="settings-team-meta">
                  <span>{t(`role.${member.role}`)}</span>
                  <span>{member.status}</span>
                </div>
              </div>
            ))}
          </div>
        )}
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
                  <button
                    type="button"
                    className="link-button link-button--danger"
                    disabled={action !== null}
                    onClick={() => void revokeInvite(inviteRow.id)}
                  >
                    {action === inviteRow.id ? t('app.loading') : t('settings.team.revoke')}
                  </button>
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
