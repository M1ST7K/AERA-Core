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

| System                          | Decision             | Why / data used                                                                                                                                                                                                                                                              | Verified route                                                                                                                                                                    |
| ------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Yandex Direct                   | Integrator (Albato)  | Campaign/ad statistics, including spend, impressions, clicks and conversions. Direct API requires an OAuth app and Direct API access approval.                                                                                                                               | Albato trigger: campaign/ad statistics export. https://yandex.ru/dev/direct/doc/ru/ ; https://albato.ru/app-yandexdirect                                                          |
| VK Ads                          | Integrator (Albato)  | Advertising spend/statistics and lead-form data. Direct product route requires an authorized VK Ads client.                                                                                                                                                                  | Albato trigger: advertising spend by campaign. https://ads.vk.com/help/articles/api ; https://help.albato.ru/ru/article/rukovodstvo-po-rabote-s-vk-reklama-v-albato-1xsq4u5/      |
| Google Ads                      | Integrator (Albato)  | Campaign spend and related reporting. A direct AERA connection requires Google OAuth plus project/API access setup.                                                                                                                                                          | Albato trigger: advertising spend. https://developers.google.com/google-ads/api/docs/start ; https://albato.ru/app-googleadwords                                                  |
| Meta Ads (Facebook / Instagram) | Integrator (Albato)  | Ad spend/statistics and lead forms. Direct Marketing API use requires a Meta app and advertising permissions.                                                                                                                                                                | Albato trigger: advertising spend. https://developers.facebook.com/docs/marketing-apis/ ; https://albato.ru/app-facebook                                                          |
| TikTok Ads                      | Integrator (Albato)  | Advertising spend plus Lead Generation leads. The spend source is currently marked Beta by Albato, so the catalog says exactly that instead of presenting it as a direct native API.                                                                                         | Albato triggers: `Расходы на рекламу (Бета)` and `Лид создан`. https://business-api.tiktok.com/portal/docs ; https://albato.ru/app-tiktok                                         |
| Avito                           | Integrator (Albato)  | Listing statistics. Direct user access is OAuth; AERA does not yet have a dedicated Avito OAuth client.                                                                                                                                                                      | Scheduled automation → Albato action: get listing statistics. https://developers.avito.ru/api-catalog ; https://albato.ru/app-avito                                               |
| Telegram Ads                    | **Excluded for now** | Official Telegram Ads documentation exposes the advertiser web platform, but no suitable public advertiser reporting/management API for pulling campaign spend/statistics was found. Telegram client API methods for sponsored messages are not an advertiser analytics API. | https://ads.telegram.org/getting-started ; https://core.telegram.org/api/sponsored-messages                                                                                       |
| Google Analytics 4              | Integrator (Albato)  | Reporting data through the GA4 Data API. Direct AERA connection would require a registered Google OAuth client.                                                                                                                                                              | Scheduled automation → Albato action: `Запустить отчёт` / Run report. https://developers.google.com/analytics/devguides/reporting/data/v1 ; https://albato.ru/app-googleanalytics |

AERA stores advertising/reporting rows in a separate `marketing_performance` canonical fact instead
of pretending that advertising data is a CRM lead. Supported facts are reporting period, campaign/ad
dimensions, spend, impressions, clicks, conversions and conversion value when the source actually
provides those fields. A provider card must not claim a metric that its verified route does not expose.

## Telephony

| System            | Decision            | Why                                                                                                                                                            | Verification                                                                                       |
| ----------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Mango Office      | Integrator (Albato) | Direct API access uses multiple API/signing credentials rather than a one-key customer flow; Albato currently exposes call start/end and call-tracking events. | https://www.mango-office.ru/support/integratsiya/api/ ; https://albato.ru/app-mangooffice          |
| Sipuni            | Integrator (Albato) | Signed/statistics access requires additional credentials; Albato exposes call start/answer/end events.                                                         | https://sipuni.com/api ; https://albato.ru/app-sipuni                                              |
| Zadarma / Novofon | Integrator (Albato) | Direct API requires key + secret and request signatures; the current Albato connection exposes incoming/outgoing call lifecycle events through a webhook.      | https://zadarma.com/ru/support/api/ ; https://help.albato.ru/ru/article/connecting-zadarma-albato/ |
| Telphin           | Integrator (Albato) | Third-party access is application/OAuth oriented; Albato exposes inbound/outbound/missed/end call events.                                                      | https://apiproxy.telphin.ru/api/ver1.0/doc/ ; https://albato.ru/app-telphin                        |

Telephony events are currently ingested as funnel lead/contact events; AERA does not store call audio
or transcript text.

## Chats and messengers

| System    | Decision            | Why                                                                                                                                                                                                           | Verification                                                                                               |
| --------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Jivo      | Integrator (Albato) | Useful ingestion is webhook/event based; Albato can normalize Jivo events into AERA Generic Event.                                                                                                            | https://www.jivo.ru/help/api/ ; https://help.albato.ru/ru/article/podklyuchenie-jivosite-k-albato-1abde49/ |
| Wazzup    | Integrator (Albato) | A token API exists, but new-message delivery relies on webhook/subscription mechanics; use the supported event route.                                                                                         | https://wazzup24.com/help/api-en/ ; https://albato.ru/app-wazzup                                           |
| Umnico    | **One key**         | Official Umnico API exposes one token in Settings → Open API. The AERA preset uses the documented v1.3 `/leads/all` read route and is live-probed before activation; message text is deliberately not stored. | https://api.umnico.com/docs/ru/ ; https://web.umnico.com/                                                  |
| Chat2Desk | Integrator (Albato) | Message/dialog ingestion is event driven; supported triggers exist through Albato.                                                                                                                            | https://api.chat2desk.com/docs ; https://albato.ru/app-chat2desk                                           |
| Talk-Me   | Integrator (Albato) | Event delivery is used for analytics-grade dialog ingestion; the integration platform provides supported triggers.                                                                                            | https://talk-me.ru/ ; https://albato.ru/app-talkme                                                         |

## Email campaigns

Email systems are represented as discrete marketing events, not CRM leads and not fabricated ad
spend reports. `marketing_performance.eventType` distinguishes opens, clicks, subscriptions and
unsubscribes while campaign ids/names are attached when the source exposes them.

| System    | Decision            | Why                                                                                        | Verification                                                                |
| --------- | ------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| UniSender | Integrator (Albato) | Current Albato triggers include first subscription, unsubscribe and delivered/read events. | https://www.unisender.com/ru/support/api/ ; https://albato.ru/app-unisender |
| SendPulse | Integrator (Albato) | Current Albato triggers include campaign open, link click and unsubscribe.                 | https://sendpulse.com/integrations/api ; https://albato.ru/app-sendpulse    |
| DashaMail | Integrator (Albato) | Current Albato triggers include email open, email click and unsubscribe.                   | https://dashamail.ru/api/ ; https://albato.ru/app-dashamail                 |

## Banks

Bank integrations are **not** added to the usable catalog yet. They are technically possible, but a
multi-tenant AERA connection must not reuse a customer's personal/private token and must not pretend
that AERA already has provider application credentials.

| System        | Decision             | Blocking condition                                                                                                                                                                                                    | Verification                                                                                                               |
| ------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Tochka        | **Excluded for now** | OAuth is appropriate and documented, but AERA must first register its own application and receive `client_id` / `client_secret`. After that this should become an **Authorize** connection.                           | https://developers.tochka.com/docs/tochka-api/algoritm-raboty-po-oauth-2.0                                                 |
| Modulbank     | **Excluded for now** | A customer's own-account token must not be handed to a third party. A third-party AERA app must be registered with Modulbank to receive its own `clientId` / `clientSecret`; registration is requested from the bank. | https://api.modulbank.ru/                                                                                                  |
| Sber Business | **Excluded for now** | Production Sber API requires a contract and production settings; SberConnect likewise requires contract/app/certificate/subscription setup. After onboarding this can become an OAuth **Authorize** connection.       | https://developers.sber.ru/docs/ru/sber-api/start/connection-api ; https://developers.sber.ru/docs/ru/sber-api/start/oauth |
| Alfa Business | **Excluded for now** | Alfa API production onboarding requires an Alfa Business account and an information-technology interaction agreement before production integration.                                                                   | https://developers.alfabank.ru/products/alfa-api/documentation/articles/connection/articles/instruction/instruction        |

## Booking and quizzes

| System  | Decision             | Why                                                                                                                                                                                                                                                                             | Verification                                                                                                |
| ------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Altegio | Integrator (Albato)  | Public integration is application/token oriented; Albato exposes appointment events.                                                                                                                                                                                            | https://developers.alteg.io/ ; https://albato.ru/app-altegio                                                |
| DIKIDI  | **Excluded for now** | DIKIDI Business can generate an API-access token, but the documented integration flow shows that a generated key remains awaiting activation until the integration partner activates it. No provider-neutral activation route suitable for a ready AERA card has been verified. | https://support.dikidi.net/ru/knowledge-bases/4/articles/992-kak-nastroit-integratsiyu-dikidi-c-prodoktorov |
| Marquiz | Integrator (Albato)  | Quiz submissions can be delivered as lead events through the supported integration route.                                                                                                                                                                                       | https://help.marquiz.ru/ ; https://albato.ru/app-marquiz                                                    |

## Any system with a webhook

**Included as a native AERA connection.** Creating this source returns a unique AERA webhook URL and
a token shown once. It accepts the AERA Generic Event contract for customers, leads, opportunities,
bookings, orders, confirmed payments and `marketing_performance` facts, including discrete marketing
`event_type` values.

Contract: `docs/connectors/generic-webhook.md`.

## Activation rules

1. Catalog presence is not proof of authentication. API presets are live-probed before activation.
2. Integrator routes must name an actual trigger/action currently supported by the integration
   platform; reports that are provider actions are run from a scheduled automation rather than
   being mislabeled as triggers.
3. AERA never claims metrics that the verified route cannot supply. Beta routes are explicitly
   identified instead of being presented as stable native integrations.
4. A failed live API probe, invalid webhook token or incompatible response shape blocks activation.

## Follow-up required before enabling excluded providers

1. Register AERA OAuth applications with Tochka and Modulbank, then implement provider-specific OAuth
   clients and token refresh.
2. Complete Sber API / SberConnect contractual onboarding if Sber is commercially required.
3. Complete Alfa API contractual onboarding if Alfa is commercially required.
4. Ask DIKIDI for partner/API documentation and an AERA activation path. Only add it after the token
   can be activated for AERA customers without a manual third-party-specific workaround.
5. Recheck Telegram Ads if Telegram publishes an advertiser reporting API in the future.

## Update — direct ad cabinets (ADR-018)

Next to the Albato routes above, the catalog now has direct presets that sync spend as
`marketing_performance` rows with the `adSpend` capability (auxiliary, no business slot):

| Preset id          | Method                                                             | Route                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yandex-direct`    | API key now, **Authorize** once `YANDEX_DIRECT_*` is set           | Reports service, `CAMPAIGN_PERFORMANCE_REPORT` TSV. https://yandex.ru/dev/direct/doc/ru/spec                                                                               |
| `vk-ads`           | **Authorize** only (`VK_ADS_*`)                                    | v3 `statistics/campaigns/day.json`, one day per request. https://ads.vk.ru/en/doc/api/info/Statistics                                                                      |
| `google-ads`       | **Authorize** only (`GOOGLE_ADS_*` + `GOOGLE_ADS_DEVELOPER_TOKEN`) | `googleAds:search` GAQL. https://developers.google.com/google-ads/api/rest/common/search                                                                                   |
| `meta-ads`         | One key (system user token, `ads_read`)                            | Ad account Insights, `level=campaign`, `time_increment=1`. https://developers.facebook.com/docs/marketing-api/reference/ad-account/insights/                               |
| `google-analytics` | **Authorize** only (`GOOGLE_ANALYTICS_*`)                          | Data API `runReport`, purchases by transaction id (expected revenue). https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport |

The Albato routes stay for customers until the AERA applications are registered.
