# Required integrations audit — 2026-10-10

This document is the source-of-truth review for the integration set requested for the AERA catalog.
A provider is listed in the product only when AERA currently has a usable connection route. A logo or
marketing card is not considered an integration.

Connection labels used below:

- **Authorize** — user consent/OAuth through a registered AERA or integration-platform application.
- **One key** — customer can paste a single provider token/key and AERA can read useful data.
- **Integrator** — a supported integration platform authenticates the provider and sends normalized
  events into AERA's Generic Webhook.
- **Excluded for now** — the provider has no suitable public route for AERA today, or production use
  requires provider-side registration/contract/activation that AERA has not completed yet.

## Advertising and analytics

| System | Decision | Why / data used | Verification |
| --- | --- | --- | --- |
| Yandex Direct | Integrator (Albato) | Campaign spend, impressions, clicks and conversions. Direct API requires an OAuth app and Direct API access approval. | https://yandex.ru/dev/direct/doc/ru/ ; https://albato.ru/app-yandexdirect |
| VK Ads | Integrator (Albato) | Account/campaign statistics and lead-form data. Direct product route requires an authorized VK Ads client. | https://ads.vk.com/help/articles/api ; https://help.albato.ru/ru/article/rukovodstvo-po-rabote-s-vk-reklama-v-albato-1xsq4u5/ |
| Google Ads | Integrator (Albato) | Campaign spend, impressions, clicks and conversions. A direct app additionally needs OAuth and a Google Ads developer token. | https://developers.google.com/google-ads/api/docs/start ; https://albato.ru/app-googleadwords |
| Meta Ads (Facebook / Instagram) | Integrator (Albato) | Ad account statistics/spend and lead forms. Direct Marketing API use requires a Meta app and advertising permissions. | https://developers.facebook.com/docs/marketing-apis/ ; https://albato.ru/app-facebook |
| TikTok Ads | Integrator (Albato) | TikTok Business reporting/lead data. Direct access is an app/OAuth flow. | https://business-api.tiktok.com/portal/docs ; https://albato.ru/app-tiktok |
| Avito | Integrator (Albato) | Listing/ad statistics. Direct user access is OAuth; AERA does not yet have a dedicated Avito OAuth client. | https://developers.avito.ru/api-catalog ; https://albato.ru/app-avito |
| Telegram Ads | **Excluded for now** | Official Telegram Ads documentation exposes the advertiser web platform, but no suitable public advertiser reporting/management API for pulling campaign spend/statistics was found. Telegram client API methods for sponsored messages are not an advertiser analytics API. | https://ads.telegram.org/getting-started ; https://core.telegram.org/api/sponsored-messages |
| Google Analytics 4 | Integrator (Albato) | Reporting data through GA4 Data API/Run report. Direct AERA connection would require a registered Google OAuth client. | https://developers.google.com/analytics/devguides/reporting/data/v1 ; https://albato.ru/app-googleanalytics |

AERA now stores these sources in a separate `marketing_performance` canonical fact instead of
pretending advertising rows are CRM leads. Supported facts are spend, impressions, clicks,
conversions and conversion value, with campaign/ad dimensions and reporting periods.

## Telephony

| System | Decision | Why | Verification |
| --- | --- | --- | --- |
| Mango Office | Integrator (Albato) | Direct API authentication is not a one-key read-only flow; call events are available through the integration platform. | https://www.mango-office.ru/support/integratsiya/api/ ; https://albato.ru/app-mangooffice |
| Sipuni | Integrator (Albato) | Signed/statistics access requires additional credentials; Albato exposes call start/answer/end events. | https://sipuni.com/api ; https://albato.ru/app-sipuni |
| Zadarma / Novofon | Integrator (Albato) | Direct API requires key + secret and request signatures. | https://zadarma.com/ru/support/api/ ; https://albato.ru/app-zadarma |
| Telphin | Integrator (Albato) | Third-party access is application/OAuth oriented; Albato exposes inbound/outbound/missed/end call events. | https://apiproxy.telphin.ru/api/ver1.0/doc/ ; https://albato.ru/app-telphin |

Telephony events are currently ingested as lead/contact funnel events; AERA does not store call audio
or transcript text.

## Chats and messengers

| System | Decision | Why | Verification |
| --- | --- | --- | --- |
| Jivo | Integrator (Albato) | Useful ingestion is webhook/event based; Albato can normalize Jivo events into AERA Generic Event. | https://www.jivo.ru/help/api/ ; https://help.albato.ru/ru/article/podklyuchenie-jivosite-k-albato-1abde49/ |
| Wazzup | Integrator (Albato) | A token API exists, but the new-message flow relies on webhook/subscription mechanics; use the supported event route. | https://wazzup24.com/help/api-en/ ; https://albato.ru/app-wazzup |
| Umnico | **One key** | Official API exposes a JWT token from Settings → API and a pollable `/v1.3/leads/all` endpoint. AERA reads lead metadata/status and deliberately does not store message text. | https://api.umnico.com/docs/ru/ ; https://web.umnico.com/ |
| Chat2Desk | Integrator (Albato) | Message/dialog ingestion is event driven; supported triggers exist through Albato. | https://api.chat2desk.com/docs ; https://albato.ru/app-chat2desk |
| Talk-Me | Integrator (Albato) | Event delivery is used for analytics-grade dialog ingestion; the integration platform provides the supported triggers. | https://talk-me.ru/ ; https://albato.ru/app-talkme |

## Email campaigns

| System | Decision | Why | Verification |
| --- | --- | --- | --- |
| UniSender | Integrator (Albato) | Public API key exists, but campaign event/statistics ingestion spans multiple calls/events; use the supported integration-platform route. | https://www.unisender.com/ru/support/api/ ; https://albato.ru/app-unisender |
| SendPulse | Integrator (Albato) | Campaign statistics/events span API and webhook mechanisms; Albato exposes subscription/open/click events. | https://sendpulse.com/integrations/api ; https://albato.ru/app-sendpulse |
| DashaMail | Integrator (Albato) | Public API exists; event delivery is handled by the ready integration route. | https://dashamail.ru/api/ ; https://albato.ru/app-dashamail |

## Banks

Bank integrations are **not** added to the usable catalog yet. They are technically possible, but a
multi-tenant AERA connection must not reuse a customer's personal/private token and must not pretend
that AERA already has provider application credentials.

| System | Decision | Blocking condition | Verification |
| --- | --- | --- | --- |
| Tochka | **Excluded for now** | OAuth is appropriate and documented, but AERA must first register its own application and receive `client_id` / `client_secret`. After that this should become an **Authorize** connection. | https://developers.tochka.com/docs/tochka-api/algoritm-raboty-po-oauth-2.0 |
| Modulbank | **Excluded for now** | A customer's own-account token must not be handed to a third party. A third-party AERA app must be registered with Modulbank to receive its own `clientId` / `clientSecret`; registration is requested from the bank. | https://api.modulbank.ru/ |
| Sber Business | **Excluded for now** | Production Sber API requires a contract and production settings; SberConnect likewise requires contract/app/certificate/subscription setup. After onboarding this can become an OAuth **Authorize** connection. | https://developers.sber.ru/docs/ru/sber-api/start/connection-api ; https://developers.sber.ru/docs/ru/sber-api/start/oauth |
| Alfa Business | **Excluded for now** | Alfa API production onboarding requires an Alfa Business account and an information-technology interaction agreement before production integration. | https://developers.alfabank.ru/products/alfa-api/documentation/articles/connection/articles/instruction/instruction |

## Booking and quizzes

| System | Decision | Why | Verification |
| --- | --- | --- | --- |
| Altegio | Integrator (Albato) | Public integration is application/token oriented; Albato exposes appointment events. | https://developers.alteg.io/ ; https://albato.ru/app-altegio |
| DIKIDI | **Excluded for now** | DIKIDI Business can generate an API-access token, but the official documented example states that the key remains “awaiting activation” until the integration partner activates it. No public standalone endpoint reference + provider-neutral activation flow suitable for AERA was found. Adding a one-key card now would therefore be misleading. | https://support.dikidi.net/ru/knowledge-bases/4/articles/992-kak-nastroit-integratsiyu-dikidi-c-prodoktorov |
| Marquiz | Integrator (Albato) | Quiz submissions can be delivered as lead events through the supported integration route. | https://help.marquiz.ru/ ; https://albato.ru/app-marquiz |

## Any system with a webhook

**Included as a native AERA connection.** Creating this source now returns a unique AERA webhook URL
and a token shown once. It accepts the AERA Generic Event contract for customers, leads,
opportunities, bookings, orders, confirmed payments and `marketing_performance` facts.

Contract: `docs/connectors/generic-webhook.md`.

## Follow-up required before enabling excluded providers

1. Register AERA OAuth applications with Tochka and Modulbank, then implement provider-specific OAuth
   clients and token refresh.
2. Complete Sber API / SberConnect contractual onboarding if Sber is commercially required.
3. Complete Alfa API contractual onboarding if Alfa is commercially required.
4. Ask DIKIDI for partner/API documentation and an AERA activation path. Only add it after the token
   can be activated for AERA customers without a manual third-party-specific workaround.
5. Recheck Telegram Ads if Telegram publishes an advertiser reporting API in the future.
