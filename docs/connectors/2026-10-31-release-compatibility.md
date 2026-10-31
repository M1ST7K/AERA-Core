# Connector release compatibility — 2026-10-31

This note records the compatibility check requested by market-parity TZ 14. It is intentionally limited to the existing AERA Core connectors; it does not add new product surfaces or cross into Website/Desktop/Mobile.

## Bitrix24 / Космос

Official Bitrix24 documentation current on 2026-10-31 shows CRM user fields whose provider values are not uniformly scalar: file fields, links, and information-block section/element bindings. The REST example for an information-block section binding returns a single value as a string and a multiple value as an array of IDs.

AERA's Bitrix24 connector currently reads deals, leads and contacts through the provider-neutral REST connector. The extractor builds a minimized canonical payload from explicitly mapped fields only. Unknown `UF_CRM_*` values are therefore not coerced, copied or interpreted automatically. Scalar, array and file/section-binding shapes cannot break the mapped deal sync merely by being present in a provider record. `bitrix24-release-compat.test.ts` fixes this behavior as a regression contract.

This TZ does **not** migrate the existing `crm.deal.list` / `crm.lead.list` reads to `crm.item.list`. That migration was already identified in TZ 1 and remains a separate, explicit connector change because it changes provider API behavior beyond the release-compatibility check.

Official references:

- https://helpdesk.bitrix24.ru/open/22048980/
- https://apidocs.bitrix24.ru/tutorials/field-types/how-to-use-iblock-section-binding-field.html
- https://apidocs.bitrix24.ru/api-reference/files/how-to-update-files.html

## RetailCRM — release/API validation

A RetailCRM connector already exists in AERA Core, so TZ 14 follows the **validate existing API** branch rather than the “estimate a new connector” branch.

AERA's current canonical scope remains:

- `GET /api/v5/orders` → canonical orders;
- `GET /api/v5/customers` → canonical customers;
- order total/status/customer relation;
- page-based read-only sync.

RetailCRM's current official API v5 documentation still exposes both list methods. Its official error documentation and request examples use the `apiKey` request parameter. AERA previously declared `X-API-KEY`; TZ 14 corrects the exposed preset to the generic REST connector's vault-backed `query_param` authentication with `paramName: apiKey`. The secret is injected only at request time and is not persisted in connection configuration.

Official references:

- https://docs.retailcrm.ru/developers/api/api-methods-v5/
- https://docs.retailcrm.ru/Developers/API/APIFeatures/APIErrorMessage
- https://docs.retailcrm.ru/Users/OperatingActivity/Orders/OrderPage/OrdersDetails/incorrectpurchaseprice
- https://www.retailcrm.ru/events/release-12

### Release scope not silently added

RetailCRM's October 2026 product direction brings sales, marketing and service into one customer history and expands customer-service/appeal workflows. AERA does not silently widen the existing connector in this small compatibility PR. A future connector expansion should explicitly cover customer/order history streams, appeals/conversations, channel/agent/customer identity, attachments and retention, incremental history/webhooks where supported, provenance/data-quality and 152-FZ processing boundaries.

That expansion is not required to keep the existing API v5 orders/customers connector compatible with the 29 October 2026 release.

## Migrations / ENV

None.
