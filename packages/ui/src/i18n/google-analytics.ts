export const googleAnalyticsMessages = {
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
