import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/schema.ts', './src/desktop-auth-schema.ts'],
  out: './migrations',
  strict: true,
})
