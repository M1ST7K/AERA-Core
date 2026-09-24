# AERA commercial pricing — canonical planning source

Status: commercial/product planning source of truth.
This document records the pricing model agreed before billing implementation.
It does **not** implement payments, subscriptions, trial expiry or entitlement enforcement.

## Trial

- **7 days**
- **No bank card required**
- **No automatic charge at the end of the trial**
- Until server-side billing/trial state exists, the product must not fake countdowns or access expiry.

## Base plans

| Plan | Monthly price | Included AI Actions |
| --- | ---: | ---: |
| Start | **2,990 RUB / month** | **2,000** |
| Business | **6,990 RUB / month** | **10,000** |
| Pro | **14,990 RUB / month** | **50,000** |

## CRM / business-system commercial model

The previously agreed commercial model was:

- **1 CRM connection is included in every base plan.**
- Additional CRM capacity is paid separately:
  - **+1 CRM: 1,490 RUB / month**
  - **+3 CRM: 3,490 RUB / month**
  - **+5 CRM: 4,990 RUB / month**
  - **up to 10 CRM connections: 7,990 RUB / month**
- Ordinary/non-CRM integrations were planned to be included without a separate integration fee.

### Important product-model conflict to resolve before billing

The current AERA v0.1 product architecture intentionally enforces a maximum of **3 simultaneous
Business Sources** because the product requirement was later narrowed to letting a user choose
one, two or three business systems simultaneously.

The older commercial model above contemplated paid expansion up to **10 CRM connections**.

Do **not** silently change either model in code.

For v0.1:
- keep the technical limit at 3 Business Sources;
- preserve the historical commercial model here;
- before billing is implemented, explicitly decide whether commercial CRM capacity stays capped
  at 3 or the product architecture expands beyond 3.

This conflict does not block Production Auth or Universal REST Connector work.

## AI Actions top-up packs

Planned paid packs:

| Pack | Price |
| --- | ---: |
| +5,000 AI Actions | **990 RUB** |
| +20,000 AI Actions | **2,990 RUB** |
| +50,000 AI Actions | **5,990 RUB** |
| +200,000 AI Actions | **14,990 RUB** |

Optional automatic top-up was planned, but must not be enabled until explicit billing controls,
limits and user consent exist.

## Optional add-ons

| Add-on | Monthly price |
| --- | ---: |
| AI Pro | **2,490 RUB / month** |
| Analytics Pro | **1,990 RUB / month** |
| Call Intelligence | **2,990 RUB / month** |
| White Label | **9,990 RUB / month** |

## Annual billing

- Planned annual offer: **12 months for the price of 10**.

## Implementation rules

Prices and commercial limits must not be scattered as magic numbers across frontend/backend code.

When billing is implemented:
- create one server-side commercial catalog/configuration boundary;
- version plan definitions;
- derive client-visible pricing DTOs from that server-side source;
- separate commercial plan entitlements from connector/provider implementation details;
- preserve auditability of plan/price changes;
- never infer payment/trial state from local desktop state.

## Not implemented yet

This document does not mean the following are working:
- payment processor;
- subscription checkout;
- renewals;
- invoices/receipts;
- trial countdown;
- automatic charge;
- add-on purchase;
- AI Action metering/charging;
- annual billing checkout.

Those come only after AERA v0.1 real-product acceptance is complete.
