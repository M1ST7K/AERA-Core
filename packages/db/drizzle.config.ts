import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'postgresql',
  schema: [
    './src/schema.ts',
    './src/sales-schema.ts',
    './src/auth-schema.ts',
    './src/telegram-schema.ts',
    './src/onboarding-schema.ts',
    './src/billing-schema.ts',
    './src/automation-schema.ts',
    './src/work-schema.ts',
    './src/crm-schema.ts',
    './src/access-schema.ts',
    './src/service-schema.ts',
    './src/commerce-book-schema.ts',
    './src/client-risk-schema.ts',
  ],
  out: './migrations',
  strict: true,
})
