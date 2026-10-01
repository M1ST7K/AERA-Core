import type { NotificationPreferenceDto } from '@aera/contracts'
import { Card, EmptyState, Spinner } from '@aera/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { PageHeader } from './common'

type NotificationType = NotificationPreferenceDto['type']

const TYPE_LABELS: Record<NotificationType, string> = {
  TRIAL_ENDING: 'Пробный период',
  PAYMENT_FAILED: 'Оплата',
  SUBSCRIPTION_EXPIRED: 'Подписка',
  CRM_DISCONNECTED: 'Интеграция',
  CRM_AUTH_REQUIRED: 'Авторизация CRM',
  SYNC_FAILED: 'Синхронизация',
  INVITATION: 'Команда',
  SECURITY_ALERT: 'Безопасность',
}

const formatTime = (value: string) =>
  new Date(value).toLocaleString('ru-RU', {
    dateStyle: 'medium',
    timeStyle: 'short',
  })

export function NotificationsPage() {
  const client = useQueryClient()
  const notifications = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api.notifications({ limit: 100 }),
    staleTime: 15_000,
  })
  const preferences = useQuery({
    queryKey: ['notification-preferences'],
    queryFn: () => api.notificationPreferences(),
    staleTime: 30_000,
  })
  const markRead = useMutation({
    mutationFn: (id: string) => api.markNotificationRead(id),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['notifications'] }),
        client.invalidateQueries({ queryKey: ['notifications-shell'] }),
      ])
    },
  })
  const markAll = useMutation({
    mutationFn: () => api.markAllNotificationsRead(),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['notifications'] }),
        client.invalidateQueries({ queryKey: ['notifications-shell'] }),
      ])
    },
  })
  const updatePreference = useMutation({
    mutationFn: (input: { type: NotificationType; emailEnabled: boolean; inAppEnabled: boolean }) =>
      api.updateNotificationPreference(input.type, {
        emailEnabled: input.emailEnabled,
        inAppEnabled: input.inAppEnabled,
      }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['notification-preferences'] })
    },
  })

  if (notifications.isPending || preferences.isPending)
    return <Spinner label="Загружаем уведомления" />

  return (
    <div className="page notifications-page">
      <PageHeader title="Уведомления" />
      <div className="notifications-summary">
        <div>
          <strong>{notifications.data?.unreadCount ?? 0}</strong>
          <span>непрочитанных</span>
        </div>
        {(notifications.data?.unreadCount ?? 0) > 0 && (
          <button
            type="button"
            className="aera-button aera-button--secondary"
            disabled={markAll.isPending}
            onClick={() => markAll.mutate()}
          >
            Прочитать все
          </button>
        )}
      </div>

      <Card className="notifications-list-card" title="Последние">
        {notifications.isError ? (
          <p className="form-error">Не удалось загрузить уведомления.</p>
        ) : notifications.data?.items.length ? (
          <div className="notifications-list">
            {notifications.data.items.map((item) => (
              <article
                key={item.id}
                className={`notification-row ${item.readAt ? '' : 'is-unread'}`}
              >
                <div
                  className={`notification-dot notification-dot--${item.severity.toLowerCase()}`}
                />
                <div className="notification-copy">
                  <div className="notification-meta">
                    <span>{TYPE_LABELS[item.type]}</span>
                    <time dateTime={item.createdAt}>{formatTime(item.createdAt)}</time>
                  </div>
                  <strong>{item.title}</strong>
                  <p>{item.body}</p>
                  <div className="notification-actions">
                    {item.actionUrl && (
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => {
                          if (!item.readAt) markRead.mutate(item.id)
                          window.location.hash = `#${item.actionUrl}`
                        }}
                      >
                        Открыть
                      </button>
                    )}
                    {!item.readAt && (
                      <button
                        type="button"
                        className="link-button"
                        disabled={markRead.isPending}
                        onClick={() => markRead.mutate(item.id)}
                      >
                        Прочитано
                      </button>
                    )}
                  </div>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <EmptyState
            title="Пока всё спокойно"
            body="Здесь появятся важные события по оплате, интеграциям, пробному периоду и безопасности."
          />
        )}
      </Card>

      <Card className="notifications-preferences-card" title="Каналы">
        <p className="settings-card__lead">
          Выберите, какие события отправлять в приложение и на email. Уведомления безопасности
          обязательны и не отключаются.
        </p>
        {preferences.isError ? (
          <p className="form-error">Не удалось загрузить настройки уведомлений.</p>
        ) : (
          <div className="notification-preferences">
            {preferences.data?.items.map((preference) => (
              <PreferenceRow
                key={preference.type}
                preference={preference}
                busy={updatePreference.isPending}
                onChange={(next) =>
                  updatePreference.mutate({
                    type: preference.type,
                    emailEnabled: next.emailEnabled,
                    inAppEnabled: next.inAppEnabled,
                  })
                }
              />
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}

function PreferenceRow({
  preference,
  busy,
  onChange,
}: {
  preference: NotificationPreferenceDto
  busy: boolean
  onChange: (value: { emailEnabled: boolean; inAppEnabled: boolean }) => void
}) {
  return (
    <div className="notification-preference-row">
      <div>
        <strong>{TYPE_LABELS[preference.type]}</strong>
        {preference.mandatory && <span>Обязательно</span>}
      </div>
      <label>
        <input
          type="checkbox"
          checked={preference.inAppEnabled}
          disabled={busy || preference.mandatory}
          onChange={(event) =>
            onChange({
              emailEnabled: preference.emailEnabled,
              inAppEnabled: event.target.checked,
            })
          }
        />
        <span>В приложении</span>
      </label>
      <label>
        <input
          type="checkbox"
          checked={preference.emailEnabled}
          disabled={busy || preference.mandatory}
          onChange={(event) =>
            onChange({
              emailEnabled: event.target.checked,
              inAppEnabled: preference.inAppEnabled,
            })
          }
        />
        <span>Email</span>
      </label>
    </div>
  )
}
