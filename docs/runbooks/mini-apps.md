# Cabinet as a Telegram and MAX mini app

Both mini apps open the website cabinet itself (`https://aera-platform.ru/account`), so every
cabinet change ships to Telegram and MAX at once. There is no second UI and no second backend.

## How sign-in works

| Step                  | Telegram                                         | MAX                                                 |
| --------------------- | ------------------------------------------------ | --------------------------------------------------- |
| Launch data           | `#tgWebAppData=…` in the URL                     | `#WebAppData=…` in the URL                          |
| SDK (served by site)  | `/telegram-web-app.js`                           | `/max-web-app.js`                                   |
| Linked account        | `POST /v1/telegram/api/session` → normal session | `POST /v1/max/api/session` → normal session         |
| Link after password   | `POST /v1/telegram/api/link-session`             | `POST /v1/max/api/link-session` (private dialog)    |
| Signature             | HMAC-SHA256, key `WebAppData` over the bot token | same algorithm (dev.max.ru/docs/webapps/validation) |
| Freshness for session | launch data ≤ 1 hour                             | launch data ≤ 1 hour                                |

A launch without a linked account shows the normal sign-in screen. After the password (and the
second factor) the cabinet links the messenger account, so the next launch opens straight away.

## Button «Открыть» in the chat list (owner steps, no code)

**Telegram.** In @BotFather: `/mybots` → the AERA bot → _Bot Settings_ → _Configure Mini App_ →
_Enable Mini App_, URL `https://aera-platform.ru/account`. This makes it the bot's Main Mini App:
Telegram shows «Открыть» next to the bot in the chat list and on its profile. The menu button
next to the message field is set by Core on start (`setChatMenuButton`).

**MAX.** In the MAX organisation cabinet (business.max.ru): _Чат-бот и мини-приложение_ →
_Настроить_ → URL `https://aera-platform.ru/account`. MAX then shows «Открыть» for the bot in
the chat list. Bots and mini apps are available only to verified Russian organisations.

## Rollout order

1. Deploy Website (bridge + vendored SDKs), then Core (MAX session routes).
2. Telegram: set `TELEGRAM_CABINET_URL=https://aera-platform.ru` in runtime.env so
   `/v1/telegram/app` hands over to the cabinet, then configure the Main Mini App in BotFather.
3. MAX: the four `AERA_MAX_*` values must be set (bot token, username, webhook secret, public
   base URL); then set the mini app URL in the MAX organisation cabinet.

Secrets go only to the server runtime.env, never to the repository.

## Known limits

- Web clients (web.telegram.org, web.max.ru) embed mini apps in a frame. The site sends
  `frame-ancestors 'none'`, so there the cabinet does not open; mobile and desktop apps work.
  Telegram Web keeps the built-in Core page.
- MAX links from the mini app only inside the private dialog with the bot (`chat.type = DIALOG`);
  otherwise the cabinet keeps the deep link in _Уведомления_.
