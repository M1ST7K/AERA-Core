import { ApiError } from '@aera/api-client'
import type { CreateWorkspaceInviteDto, TeamMemberDto } from '@aera/contracts'
import { Card, useI18n } from '@aera/ui'
import { useState, type FormEvent } from 'react'
import { getSessionState } from '../api'
import {
  useInviteTeamMember,
  useRemoveTeamMember,
  useRevokeTeamInvite,
  useTeam,
  useUpdateTeamMember,
} from '../queries'
import { useWorkspace } from '../state'
import { PageHeader } from './common'

const formatDate = (value: string | null) =>
  value ? new Date(value).toLocaleString('ru-RU') : '—'

export function TeamPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const team = useTeam(!workspace.isDemo)
  const invite = useInviteTeamMember()
  const revokeInvite = useRevokeTeamInvite()
  const updateMember = useUpdateTeamMember()
  const removeMember = useRemoveTeamMember()
  const session = getSessionState()
  const currentUserId =
    session.status === 'signed_in' || session.status === 'verification_required'
      ? session.user.id
      : null
  const canManage = workspace.permissions.includes('members.manage')
  const isOwner = workspace.role === 'owner'
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<CreateWorkspaceInviteDto['role']>('member')
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<TeamMemberDto | null>(null)

  const submitInvite = (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setNotice(null)
    invite.mutate(
      { email: email.trim(), role: isOwner ? role : 'member' },
      {
        onSuccess: (result) => {
          setEmail('')
          setRole('member')
          setNotice(
            result.delivery === 'sent' ? t('team.inviteSent') : t('team.invitePending'),
          )
        },
        onError: (err) => {
          setError(err instanceof ApiError ? err.code : t('team.inviteFailed'))
        },
      },
    )
  }

  const memberCanBeManaged = (member: TeamMemberDto) =>
    canManage &&
    member.userId !== currentUserId &&
    member.role !== 'owner' &&
    (isOwner || member.role === 'member')

  const changeMember = (
    member: TeamMemberDto,
    patch: { role?: 'admin' | 'member'; status?: 'active' | 'suspended' },
  ) => {
    setError(null)
    setNotice(null)
    updateMember.mutate(
      { userId: member.userId, patch },
      { onError: () => setError(t('team.actionFailed')) },
    )
  }

  return (
    <div className="page team-page">
      <PageHeader title={t('team.title')} />

      <Card variant="premium" className="team-hero">
        <div>
          <span className="settings-eyebrow">{t('team.eyebrow')}</span>
          <h2>{t('team.heading')}</h2>
          <p>{t('team.body')}</p>
        </div>
        <div className="team-hero__count">
          <strong>{team.data?.members.length ?? 0}</strong>
          <span>{t('team.members')}</span>
        </div>
      </Card>

      {canManage && !workspace.isDemo && (
        <Card className="team-card" title={t('team.inviteTitle')}>
          <form className="team-invite-form" onSubmit={submitInvite}>
            <label>
              <span>{t('team.email')}</span>
              <input
                type="email"
                value={email}
                required
                maxLength={254}
                autoComplete="email"
                onChange={(event) => setEmail(event.target.value)}
              />
            </label>
            <label>
              <span>{t('team.role')}</span>
              <select
                value={isOwner ? role : 'member'}
                disabled={!isOwner}
                onChange={(event) => setRole(event.target.value as 'admin' | 'member')}
              >
                <option value="member">{t('role.member')}</option>
                {isOwner && <option value="admin">{t('role.admin')}</option>}
              </select>
            </label>
            <button
              type="submit"
              className="aera-button"
              disabled={invite.isPending || email.trim().length === 0}
            >
              {invite.isPending ? t('app.loading') : t('team.invite')}
            </button>
          </form>
          {notice && <p className="settings-saved">{notice}</p>}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </Card>
      )}

      <Card className="team-card" title={t('team.members')}>
        {team.isPending ? (
          <p className="aera-muted">{t('app.loading')}</p>
        ) : team.isError ? (
          <p className="form-error">{t('team.loadFailed')}</p>
        ) : team.data?.members.length ? (
          <div className="team-list">
            {team.data.members.map((member) => {
              const manageable = memberCanBeManaged(member)
              const self = member.userId === currentUserId
              return (
                <div className="team-row" key={member.userId}>
                  <div className="team-avatar" aria-hidden="true">
                    {(member.displayName || member.email || 'A').slice(0, 1).toUpperCase()}
                  </div>
                  <div className="team-person">
                    <div className="team-person__name">
                      <strong>{member.displayName}</strong>
                      {self && <span className="team-self-pill">{t('team.self')}</span>}
                    </div>
                    <span>{member.email ?? member.userId}</span>
                    <span>{t('team.joined')}: {formatDate(member.joinedAt)}</span>
                  </div>
                  <div className="team-controls">
                    {member.role === 'owner' ? (
                      <span className="team-role-pill">{t('role.owner')}</span>
                    ) : isOwner && manageable ? (
                      <select
                        aria-label={t('team.role')}
                        value={member.role}
                        disabled={updateMember.isPending}
                        onChange={(event) =>
                          changeMember(member, {
                            role: event.target.value as 'admin' | 'member',
                          })
                        }
                      >
                        <option value="member">{t('role.member')}</option>
                        <option value="admin">{t('role.admin')}</option>
                      </select>
                    ) : (
                      <span className="team-role-pill">{t(`role.${member.role}`)}</span>
                    )}

                    <span
                      className={`team-status-pill team-status-pill--${member.status}`}
                    >
                      {t(`team.status.${member.status}`)}
                    </span>

                    {manageable && (
                      <>
                        <button
                          type="button"
                          className="link-button"
                          disabled={updateMember.isPending || removeMember.isPending}
                          onClick={() =>
                            changeMember(member, {
                              status:
                                member.status === 'suspended' ? 'active' : 'suspended',
                            })
                          }
                        >
                          {member.status === 'suspended'
                            ? t('team.restore')
                            : t('team.suspend')}
                        </button>
                        <button
                          type="button"
                          className="link-button link-button--danger"
                          disabled={updateMember.isPending || removeMember.isPending}
                          onClick={() => setConfirmRemove(member)}
                        >
                          {t('team.remove')}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <p className="aera-muted">{t('team.noMembers')}</p>
        )}
      </Card>

      <Card className="team-card" title={t('team.pending')}>
        {team.isPending ? (
          <p className="aera-muted">{t('app.loading')}</p>
        ) : team.data?.invites.length ? (
          <div className="team-list">
            {team.data.invites.map((item) => (
              <div className="team-row team-row--invite" key={item.id}>
                <div className="team-avatar team-avatar--invite" aria-hidden="true">@</div>
                <div className="team-person">
                  <strong>{item.email}</strong>
                  <span>{t(`role.${item.role}`)}</span>
                  <span>{t('team.expires', { at: formatDate(item.expiresAt) })}</span>
                </div>
                {canManage && (
                  <button
                    type="button"
                    className="link-button link-button--danger"
                    disabled={revokeInvite.isPending}
                    onClick={() => {
                      setError(null)
                      revokeInvite.mutate(item.id, {
                        onError: () => setError(t('team.actionFailed')),
                      })
                    }}
                  >
                    {t('team.revoke')}
                  </button>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="aera-muted">{t('team.noInvites')}</p>
        )}
      </Card>

      {!canManage && <p className="aera-muted">{t('team.manageDenied')}</p>}

      {confirmRemove && (
        <div className="overview-confirm-backdrop" role="presentation">
          <div
            className="overview-confirm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="team-remove-title"
          >
            <h2 id="team-remove-title">{t('team.remove')}</h2>
            <p>{t('team.removeConfirm', { name: confirmRemove.displayName })}</p>
            <div>
              <button
                type="button"
                className="aera-button aera-button--secondary"
                disabled={removeMember.isPending}
                onClick={() => setConfirmRemove(null)}
              >
                {t('overview.edit.cancel')}
              </button>
              <button
                type="button"
                className="aera-button aera-button--danger"
                disabled={removeMember.isPending}
                onClick={() => {
                  const member = confirmRemove
                  setError(null)
                  removeMember.mutate(member.userId, {
                    onSuccess: () => setConfirmRemove(null),
                    onError: () => {
                      setConfirmRemove(null)
                      setError(t('team.actionFailed'))
                    },
                  })
                }}
              >
                {removeMember.isPending ? t('app.loading') : t('team.remove')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
