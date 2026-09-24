# AERA commercial pricing — source of truth

Status: product/commercial configuration reference.
This file records the currently agreed commercial model. It is NOT yet a payment-processing implementation.

## Trial

- Trial period: **7 days**.
- The product may show trial information only after billing/trial state exists server-side.
- Until billing is implemented, do not fake trial countdowns or access expiry.

## Planned plans

| Plan | Price | Intent |
| --- | ---: | --- |
| Start | **2,990 RUB / month** | Entry plan for a small business / basic AERA usage. |
| Growth | **6,990 RUB / month** | Main plan for a growing business with broader integrations/analytics. |
| Pro | **14,990 RUB / month** | Advanced plan for heavier/multi-source use and expanded capabilities. |

## Integration model

AERA remains a multi-source product.

The architecture supports up to 3 simultaneous Business Sources in the current MVP foundation.
Auxiliary sources (for example analytics/tracking) are not the same thing as Business Source slots.

The exact mapping of commercial plans to:
- number of Business Sources;
- users;
- locations;
- history depth;
- AI usage;
- advanced insights;
- exports;
is intentionally NOT finalized in billing code yet.

Do not silently infer plan entitlements from the price.

## Important

Prices must not be scattered as magic numbers across frontend/backend code.
When billing is implemented, create one server-side commercial configuration/domain boundary and
derive client-visible pricing DTOs from it.

Current agreed public planning values:
- Trial: 7 days
- Start: 2,990 RUB/month
- Growth: 6,990 RUB/month
- Pro: 14,990 RUB/month
