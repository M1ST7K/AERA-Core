# Runtime provider inventory — baseline

Source commit: 3afb855b9db3fbe8584e7c7272d4ad657e53b761. Records: 77. Generated from runtime PRESETS.

**This is an execution backlog, not a completion or production readiness report.**

All final classifications and real provider smoke tests remain pending. OAuth support and configured credentials do not prove a working authorization.

| Provider id        | Name                            | Current route | Runtime auth          | Official candidate / runtime fallback | OAuth configured in production | Smoke   |
| ------------------ | ------------------------------- | ------------- | --------------------- | ------------------------------------- | ------------------------------ | ------- |
| amocrm             | amoCRM                          | native        | native_token_or_oauth | direct_oauth                          | false                          | not_run |
| bitrix24           | Битрикс24                       | api           | path_secret           | direct_oauth                          | false                          | not_run |
| retailcrm          | RetailCRM                       | api           | api_key_header        | direct_api_key                        | pending                        | not_run |
| onec_odata         | 1С:Предприятие (OData)          | api           | basic                 | direct_other                          | pending                        | not_run |
| moysklad           | МойСклад                        | api           | bearer                | direct_api_token                      | pending                        | not_run |
| yclients           | YCLIENTS                        | api           | header_template       | direct_api_token                      | pending                        | not_run |
| salesap            | SalesapCRM (S2)                 | api           | bearer                | direct_api_token                      | pending                        | not_run |
| moyklass           | Мой Класс                       | api           | token_exchange        | direct_application_auth               | pending                        | not_run |
| planfix            | Планфикс                        | api           | bearer                | direct_api_token                      | pending                        | not_run |
| insales            | InSales                         | api           | basic                 | direct_other                          | pending                        | not_run |
| ozon               | Ozon Seller                     | api           | api_key_header        | direct_api_key                        | pending                        | not_run |
| wildberries        | Wildberries                     | api           | header_template       | direct_api_token                      | pending                        | not_run |
| yookassa           | ЮKassa                          | api           | basic                 | direct_other                          | pending                        | not_run |
| cloudpayments      | CloudPayments                   | api           | basic                 | direct_other                          | pending                        | not_run |
| tbank              | Т-Банк (Т-Бизнес, эквайринг)    | api           | bearer                | direct_api_token                      | pending                        | not_run |
| ecwid              | Ecwid                           | api           | bearer                | direct_oauth                          | false                          | not_run |
| iiko               | iiko (iikoCloud)                | api           | token_exchange        | direct_application_auth               | pending                        | not_run |
| roistat            | Roistat                         | api           | api_key_header        | direct_api_key                        | pending                        | not_run |
| calltouch          | Calltouch                       | api           | query_param           | direct_api_key                        | pending                        | not_run |
| yandex_metrica     | Яндекс Метрика                  | api           | header_template       | direct_oauth                          | false                          | not_run |
| yandex_market      | Яндекс Маркет                   | api           | api_key_header        | direct_api_key                        | pending                        | not_run |
| uis                | UIS                             | api           | body_template         | direct_other                          | pending                        | not_run |
| yandex-direct      | Яндекс Директ                   | api           | bearer                | direct_oauth                          | false                          | not_run |
| vk-ads             | VK Реклама                      | api           | oauth2                | direct_oauth                          | false                          | not_run |
| umnico             | Umnico                          | api           | header_template       | direct_api_token                      | pending                        | not_run |
| generic_webhook    | Любая система с вебхуком        | native        | webhook_token_or_hmac | direct_webhook                        | pending                        | not_run |
| yandex_direct      | Яндекс Директ                   | integrator    | pending               | pending                               | pending                        | not_run |
| vk_ads             | VK Реклама                      | integrator    | pending               | pending                               | pending                        | not_run |
| google_ads         | Google Ads                      | integrator    | pending               | pending                               | pending                        | not_run |
| meta_ads           | Meta Ads (Facebook / Instagram) | integrator    | pending               | pending                               | pending                        | not_run |
| tiktok_ads         | TikTok Ads                      | integrator    | pending               | pending                               | pending                        | not_run |
| avito_ads          | Авито                           | integrator    | pending               | pending                               | pending                        | not_run |
| google_analytics_4 | Google Analytics 4              | integrator    | pending               | pending                               | pending                        | not_run |
| mango_office       | Mango Office                    | integrator    | pending               | pending                               | pending                        | not_run |
| sipuni             | Sipuni                          | integrator    | pending               | pending                               | pending                        | not_run |
| zadarma            | Zadarma / Новофон               | integrator    | pending               | direct_hmac                           | pending                        | not_run |
| telphin            | Телфин                          | integrator    | pending               | direct_oauth                          | pending                        | not_run |
| jivo               | Jivo                            | integrator    | pending               | pending                               | pending                        | not_run |
| wazzup             | Wazzup                          | integrator    | pending               | pending                               | pending                        | not_run |
| chat2desk          | Chat2Desk                       | integrator    | pending               | direct_api_token                      | pending                        | not_run |
| talk_me            | Talk-Me                         | integrator    | pending               | pending                               | pending                        | not_run |
| unisender          | UniSender                       | integrator    | pending               | pending                               | pending                        | not_run |
| sendpulse          | SendPulse                       | integrator    | pending               | direct_api_key                        | pending                        | not_run |
| dashamail          | DashaMail                       | integrator    | pending               | pending                               | pending                        | not_run |
| altegio            | Altegio                         | integrator    | pending               | direct_application_auth               | pending                        | not_run |
| marquiz            | Marquiz                         | integrator    | pending               | pending                               | pending                        | not_run |
| megaplan           | Мегаплан                        | integrator    | pending               | direct_hmac                           | pending                        | not_run |
| tilda              | Tilda                           | integrator    | pending               | direct_webhook                        | pending                        | not_run |
| hubspot            | HubSpot                         | api           | bearer                | direct_oauth                          | false                          | not_run |
| pipedrive          | Pipedrive                       | api           | api_key_header        | direct_oauth                          | false                          | not_run |
| freshsales         | Freshsales                      | api           | header_template       | direct_api_token                      | pending                        | not_run |
| monday_crm         | monday CRM                      | api           | header_template       | direct_api_token                      | pending                        | not_run |
| close              | Close                           | api           | basic                 | direct_other                          | pending                        | not_run |
| copper             | Copper                          | api           | api_key_header        | direct_api_key                        | pending                        | not_run |
| keap               | Keap                            | api           | api_key_header        | direct_oauth                          | false                          | not_run |
| zendesk_sell       | Zendesk Sell                    | api           | bearer                | direct_oauth                          | false                          | not_run |
| odoo               | Odoo                            | api           | body_template         | direct_other                          | pending                        | not_run |
| kommo              | Kommo                           | api           | bearer                | direct_oauth                          | false                          | not_run |
| shopify            | Shopify                         | api           | api_key_header        | direct_api_key                        | pending                        | not_run |
| woocommerce        | WooCommerce                     | api           | basic                 | direct_other                          | pending                        | not_run |
| bigcommerce        | BigCommerce                     | api           | api_key_header        | direct_api_key                        | pending                        | not_run |
| stripe             | Stripe                          | api           | bearer                | direct_api_token                      | pending                        | not_run |
| square             | Square                          | api           | bearer                | direct_api_token                      | pending                        | not_run |
| activecampaign     | ActiveCampaign                  | api           | api_key_header        | direct_api_key                        | pending                        | not_run |
| mailchimp          | Mailchimp                       | api           | basic                 | direct_other                          | pending                        | not_run |
| intercom           | Intercom                        | api           | bearer                | direct_api_token                      | pending                        | not_run |
| calendly           | Calendly                        | api           | bearer                | direct_api_token                      | pending                        | not_run |
| airtable           | Airtable                        | api           | bearer                | direct_api_token                      | pending                        | not_run |
| google-ads         | Google Ads                      | api           | oauth2                | direct_oauth                          | false                          | not_run |
| meta-ads           | Meta Ads (Facebook, Instagram)  | api           | query_param           | direct_oauth                          | false                          | not_run |
| google-analytics   | Google Analytics 4              | api           | oauth2                | direct_oauth                          | true                           | not_run |
| salesforce         | Salesforce                      | integrator    | pending               | pending                               | pending                        | not_run |
| zoho_crm           | Zoho CRM                        | integrator    | pending               | direct_oauth                          | pending                        | not_run |
| dynamics365        | Microsoft Dynamics 365          | integrator    | pending               | direct_oauth                          | pending                        | not_run |
| quickbooks         | QuickBooks Online               | integrator    | pending               | pending                               | pending                        | not_run |
| xero               | Xero                            | integrator    | pending               | direct_oauth                          | pending                        | not_run |
| paypal             | PayPal                          | integrator    | pending               | direct_application_auth               | pending                        | not_run |
