export const authVerificationMessages = {
  'errors.auth.EMAIL_NOT_VERIFIED': 'Подтвердите электронную почту перед входом.',
  'errors.auth.VERIFICATION_REQUIRED':
    'Подтвердите номер телефона кодом из Telegram перед входом.',
  'errors.auth.INVALID_VERIFICATION_TOKEN':
    'Ссылка подтверждения недействительна или уже использована.',
  'errors.auth.INVALID_PHONE_CODE': 'Код из Telegram недействителен или уже истёк.',
  'errors.auth.PHONE_DELIVERY_FAILED':
    'Не удалось отправить код в Telegram. Запросите новый код.',
  'errors.auth.PHONE_VERIFICATION_UNAVAILABLE':
    'Подтверждение номера через Telegram временно недоступно.',
  'errors.auth.EMAIL_DELIVERY_FAILED':
    'Аккаунт создан, но письмо не удалось отправить. Запросите новое письмо.',
  'auth.verification.title': 'Проверьте электронную почту',
  'auth.verification.body':
    'Мы отправили одноразовую ссылку на {email}. После подтверждения вернитесь сюда и войдите.',
  'auth.verification.toLogin': 'Перейти ко входу',
} as const
