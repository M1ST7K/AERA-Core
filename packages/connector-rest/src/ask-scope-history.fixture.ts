/**
 * Provider-owned test fixture for the first-party ASK archive history privacy
 * regression. Never export provider names/URLs from core business logic.
 */
export function askArchiveScopeHistoryFixture() {
  return {
    question: 'Какие разрешения МойСклад видит AERA?',
    previousQuestion: 'МойСклад, какие разрешения у меня есть?',
    previousAnswer: 'МойСклад подключён. Владелец AERA разрешил архивное чтение 81942 категорий: NEVER_SEND_ARCHIVE_88771.',
    sensitiveToken: 'NEVER_SEND_ARCHIVE_88771',
    sensitiveCategory: 'retailsalesreturn',
    displayName: 'MoySklad',
    categories: ['customerorder', 'product', 'retaildemand', 'retailsalesreturn'],
    restConfig: {
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'bearer' },
      resources: [
        { key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' },
      ],
    },
  }
}
