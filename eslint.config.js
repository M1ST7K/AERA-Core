import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

/**
 * Blueprint §111: core packages must never depend on provider/connector packages.
 * Only the integration composition layer may import connector implementations.
 */
const CORE_PACKAGES = [
  'packages/auth',
  'packages/domain',
  'packages/contracts',
  'packages/identity',
  'packages/attribution',
  'packages/metrics',
  'packages/insights',
  'packages/data-quality',
  'packages/ingestion',
  'packages/semantic-layer',
  'packages/db',
  'packages/ui',
  'packages/api-client',
]

const connectorImportBan = {
  patterns: [
    {
      group: ['@aera/connector-*', '!@aera/connector-sdk'],
      message:
        'Core packages must not import connector implementations (blueprint §111). Depend on @aera/connector-sdk contracts only.',
    },
  ],
}

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '.local/**',
      'artifacts/**',
      'brag-output*/**',
      'apps/desktop/src-tauri/**',
      'packages/db/migrations/**',
      // Vendored Telegram Mini App SDK, served byte-for-byte.
      'apps/api/src/vendor/**',
      // Claude Code agent hooks: CommonJS scripts run by the agent harness, not product code.
      '.claude/hooks/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  {
    files: CORE_PACKAGES.map((p) => `${p}/**/*.{ts,tsx}`),
    rules: {
      'no-restricted-imports': ['error', connectorImportBan],
    },
  },
  {
    // The domain is the innermost ring: it may not depend on any other @aera package.
    files: ['packages/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ group: ['@aera/*'], message: '@aera/domain must stay dependency-free.' }] },
      ],
    },
  },
  {
    files: ['apps/desktop/src/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...connectorImportBan.patterns,
            {
              group: [
                '@aera/ingestion',
                '@aera/integration-runtime',
                '@aera/semantic-layer',
                '@aera/identity',
                '@aera/attribution',
                '@aera/data-quality',
                '@aera/db',
                '@aera/metrics',
                '@aera/insights',
              ],
              message:
                'Desktop is a client: business semantics and integration logic stay server-side (blueprint §6, §114).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/tracking/src/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@aera/*', 'node:*'],
              message: 'The tracking snippet ships to client sites and must stay dependency-free.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/tracking/src/**/*.test.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx', 'tooling/**'],
    rules: { 'no-console': 'off' },
  },
)
