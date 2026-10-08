import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/schema.ts', './src/telegram-schema.ts'],
  out: './migrations',
  strict: true,
})
