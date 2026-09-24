import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'core',
          include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'],
          exclude: ['packages/connector-*/**', '**/node_modules/**'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'connectors',
          include: ['packages/connector-*/src/**/*.test.ts'],
          environment: 'node',
        },
      },
    ],
  },
})
