export const googleAnalyticsMessagesRu = {
  'presets.googleAnalytics.description':
    'После нажатия «Подключить» откроется системный браузер Google. После согласия AERA сама получит список доступных GA4 resources — вручную копировать Property ID не нужно.',
  'presets.googleAnalytics.waiting': 'Ожидаем подтверждение Google…',
  'presets.googleAnalytics.pickTitle': 'Google Analytics 4',
  'presets.googleAnalytics.pickBody':
    'Выберите ресурс GA4, данные которого AERA будет читать в режиме только для просмотра.',
  'presets.googleAnalytics.property': 'Ресурс Google Analytics',
  'presets.googleAnalytics.tokenNote':
    'Токены Google остаются на сервере AERA. Desktop получает только названия и ID доступных ресурсов.',
  'presets.googleAnalytics.retry': 'Повторить подключение',
  'presets.googleAnalytics.error':
    'Не удалось завершить подключение Google Analytics. Повторите попытку.',
  'presets.googleAnalytics.providerDenied':
    'Google не выдал разрешение. Повторите подключение и подтвердите доступ только для чтения.',
  'presets.googleAnalytics.timeout':
    'Время ожидания Google истекло. Запустите подключение ещё раз.',
  'presets.googleAnalytics.browserBlocked':
    'Не удалось открыть системный браузер. Разрешите открытие ссылки и повторите попытку.',
  'presets.googleAnalytics.workspaceChanged':
    'Рабочее пространство изменилось во время подключения. Запустите подключение заново.',
  'presets.googleAnalytics.selectionExpired':
    'Выбор ресурса устарел. Запустите подключение Google Analytics заново.',
} as const

export const googleAnalyticsMessagesEn: Record<keyof typeof googleAnalyticsMessagesRu, string> = {
  'presets.googleAnalytics.description':
    'Click Connect to open Google in your system browser. After consent, AERA will list the GA4 properties you can access; you do not need to copy a Property ID manually.',
  'presets.googleAnalytics.waiting': 'Waiting for Google confirmation…',
  'presets.googleAnalytics.pickTitle': 'Google Analytics 4',
  'presets.googleAnalytics.pickBody':
    'Choose the GA4 property that AERA should read in read-only mode.',
  'presets.googleAnalytics.property': 'Google Analytics property',
  'presets.googleAnalytics.tokenNote':
    'Google tokens stay on the AERA server. Desktop receives only the names and IDs of accessible properties.',
  'presets.googleAnalytics.retry': 'Retry connection',
  'presets.googleAnalytics.error':
    'Could not finish connecting Google Analytics. Please try again.',
  'presets.googleAnalytics.providerDenied':
    'Google did not grant access. Retry the connection and approve read-only access.',
  'presets.googleAnalytics.timeout':
    'Google authorization timed out. Start the connection again.',
  'presets.googleAnalytics.browserBlocked':
    'The system browser could not be opened. Allow the link to open and try again.',
  'presets.googleAnalytics.workspaceChanged':
    'The workspace changed during connection. Start the connection again.',
  'presets.googleAnalytics.selectionExpired':
    'The property selection has expired. Start the Google Analytics connection again.',
}
