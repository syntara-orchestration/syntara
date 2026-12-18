import ansiblePlugin from '@ansible/eslint-plugin'
import eslintComments from '@eslint-community/eslint-plugin-eslint-comments'
import storybook from 'eslint-plugin-storybook'
import js from '@eslint/js'
import { fixupPluginRules } from '@eslint/compat'
import globals from 'globals'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import jsxA11y from 'eslint-plugin-jsx-a11y'
import importPlugin from 'eslint-plugin-import-x'
import noOnlyTests from 'eslint-plugin-no-only-tests'
import testingLibrary from 'eslint-plugin-testing-library'
import sonarjs from 'eslint-plugin-sonarjs'
import unicorn from 'eslint-plugin-unicorn'
import vitest from '@vitest/eslint-plugin'
import pluginQuery from '@tanstack/eslint-plugin-query'
import reactUseEffect from 'eslint-plugin-react-you-might-not-need-an-effect'
import tseslint from 'typescript-eslint'
import eslintConfigPrettier from 'eslint-config-prettier'
import syntaraPlugin from './eslint-plugin-syntara/index.js'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const require = createRequire(import.meta.url)
// eslint-plugin-react's "detect" calls context.getFilename(), removed in ESLint 10.
// Read the installed React version instead of hardcoding.
const reactVersion = require('react/package.json').version
const importXResolver = importPlugin.createNodeResolver({
  extensions: ['.mjs', '.cjs', '.js', '.jsx', '.ts', '.tsx', '.json', '.node'],
})

/** Glob patterns for unit and integration test files. */
const TEST_FILES = ['**/*.test.{ts,tsx}', '**/*.spec.{ts,tsx}']
/** Glob pattern for end-to-end test files. */
const E2E_FILES = ['e2e/**']
/** Test-only source files excluded from application-level Ansible checks. */
const ANSIBLE_TEST_FILES = [
  '**/*.{test,spec}.{js,jsx,ts,tsx}',
  'src/**/__tests__/**',
  'src/**/__mocks__/**',
  'src/**/test/**',
  'src/**/tests/**',
  'src/**/test-utils/**',
]
const HTTP_CLIENT_RULE_OPTIONS = {
  clientModules: ['axios', 'cross-fetch', 'got', 'ky', 'node-fetch', 'ofetch', 'superagent', 'undici'],
  disallowFetch: true,
  disallowXMLHttpRequest: true,
}
/** Files that need direct fetch for external Markdown or auth lifecycle requests. */
const FETCH_EXCEPTION_FILES = [
  'e2e/xfailFromUrl.ts',
  'src/app/useAuthProviders.ts',
  'src/client.tsx',
  'src/stores/useAuthStore.ts',
]
/** Import restrictions shared by TypeScript source files. */
const SHARED_RESTRICTED_IMPORT_PATTERNS = [
  {
    regex: '(?:\\.{1,2}/)*(?:hooks/)?routing/(?:useNavigate|useParams|useSearch|useLocation|navigate|Link)$',
    message: 'Deprecated bridge hook. Use @tanstack/react-router primitives directly.',
  },
  {
    group: ['@syntara/contracts/src', '@syntara/contracts/src/**'],
    message:
      "Import from '@syntara/contracts' (the public entry point), not from internal source paths. Internal paths are not part of the published API and can break silently when the package restructures.",
  },
]
const TANSTACK_LINK_RESTRICTION = {
  group: ['@tanstack/react-router'],
  importNames: ['Link'],
  message:
    'Use SynLink from components/SynLink instead of TanStack Link directly. SynLink provides consistent PatternFly styling.',
}
const SHARED_RESTRICTED_IMPORT_OPTIONS = {
  patterns: [...SHARED_RESTRICTED_IMPORT_PATTERNS, TANSTACK_LINK_RESTRICTION],
}
const LINK_ALLOWED_RESTRICTED_IMPORT_OPTIONS = {
  patterns: SHARED_RESTRICTED_IMPORT_PATTERNS,
}

const MATH_RANDOM_RESTRICTION = {
  selector: 'CallExpression[callee.type="MemberExpression"][callee.object.name="Math"][callee.property.name="random"]',
  message:
    'Do not use Math.random() — it is not cryptographically secure. Use crypto.getRandomValues(), crypto.randomUUID(), node:crypto.randomInt/randomBytes, or the uuid package. If the value is strictly non-security (e.g. visual jitter), add an eslint-disable-next-line with a short justification.',
}

const CRYPTO_RANDOM_UUID_RESTRICTION = {
  object: 'crypto',
  property: 'randomUUID',
  message:
    'crypto.randomUUID is unavailable over HTTP (non-secure contexts). Use generateUUID() from src/utils/generateUUID.ts or React useId() for component keys.',
}

export default tseslint.config(
  {
    ignores: [
      'dist',
      '.remember/**',
      'storybook-static/**',
      'coverage/**',
      'playwright.config.ts',
      'test-results/**',
      'playwright-report/**',
      'scripts/**',
      'eslint-plugin-syntara/**',
      // Flat config itself — pre-commit matches *.js under packages/; linting this file
      // alongside other packages trips typescript-eslint's multi-tsconfigRootDir check.
      'eslint.config.js',
    ],
  },
  {
    languageOptions: {
      parserOptions: {
        tsconfigRootDir: __dirname,
      },
    },
  },
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  {
    plugins: {
      '@eslint-community/eslint-comments': { rules: eslintComments.rules },
    },
    rules: {
      '@eslint-community/eslint-comments/require-description': [
        'error',
        { ignore: ['eslint-enable', 'eslint', 'eslint-env', 'exported', 'global', 'globals'] },
      ],
    },
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  ...ansiblePlugin.configs.recommended,
  ...pluginQuery.configs['flat/recommended'],
  {
    files: ['src/**/*.{js,jsx,ts,tsx}'],
    ignores: ANSIBLE_TEST_FILES,
    rules: {
      '@ansible/no-hardcoded-doc-urls': [
        'error',
        {
          prefixes: [
            'https://access.redhat.com/documentation/',
            'https://docs.redhat.com/',
            'https://docs.ansible.com/',
            'https://ansible.readthedocs.io/',
          ],
        },
      ],
    },
  },
  {
    // Keep HTTP-client checks on TypeScript source.
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@ansible/no-unapproved-http-client': ['error', HTTP_CLIENT_RULE_OPTIONS],
    },
  },
  {
    // This hook needs XHR upload progress; keep its fetch and client-import checks active.
    files: ['src/hooks/useFileUploadWithProgress.ts'],
    rules: {
      '@ansible/no-unapproved-http-client': ['error', { ...HTTP_CLIENT_RULE_OPTIONS, disallowXMLHttpRequest: false }],
    },
  },
  {
    // These auth lifecycle requests and the external xfail Markdown fetch need direct fetch.
    // Keep checks for unapproved HTTP-client imports and XMLHttpRequest active in these files.
    files: FETCH_EXCEPTION_FILES,
    rules: {
      '@ansible/no-unapproved-http-client': ['error', { ...HTTP_CLIENT_RULE_OPTIONS, disallowFetch: false }],
    },
  },
  {
    // Keep API roots in shared clients and the few direct auth, upload, and webhook flows.
    files: ['src/**/*.{js,jsx,ts,tsx}'],
    ignores: [
      ...ANSIBLE_TEST_FILES,
      'src/app/useAuthProviders.ts',
      'src/client.tsx',
      'src/hooks/useFileUploadWithProgress.ts',
      'src/routes/access/accessClient.ts',
      'src/routes/builder/step-forms/shared/stepFieldHelpText.ts',
      'src/stores/useAuthStore.ts',
      'src/utils/backendUrl.ts',
    ],
    rules: {
      '@ansible/no-hardcoded-api-prefix': ['error', { roots: { '/api/v1': 'typed API client' } }],
    },
  },
  // Align with Sonar typescript:S2245 / CWE-338: Math.random is not suitable for secrets, tokens, or crypto.
  // Reuse the selector in narrower E2E blocks below because flat config replaces array-valued rules.
  {
    files: ['**/*.{js,jsx,ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        MATH_RANDOM_RESTRICTION,
        {
          selector: 'JSXOpeningElement[name.name="Switch"] JSXAttribute[name.name="isReversed"]',
          message:
            'Do not use isReversed on PatternFly <Switch>. The default layout (toggle left, label right) is the UX standard.',
        },
        {
          selector:
            'CallExpression[callee.name="showSuccess"][arguments.0.type="Literal"], CallExpression[callee.name="showSuccess"][arguments.0.type="TemplateLiteral"], CallExpression[callee.name="showError"][arguments.0.type="Literal"], CallExpression[callee.name="showError"][arguments.0.type="TemplateLiteral"], CallExpression[callee.name="showWarning"][arguments.0.type="Literal"], CallExpression[callee.name="showWarning"][arguments.0.type="TemplateLiteral"], CallExpression[callee.name="showInfo"][arguments.0.type="Literal"], CallExpression[callee.name="showInfo"][arguments.0.type="TemplateLiteral"]',
          message:
            'Pass an object { title, description? } to showSuccess/showError/showWarning/showInfo() instead of a positional string argument.',
        },
        {
          selector:
            'CallExpression[callee.name="useQueryState"][arguments.1.type="Literal"], CallExpression[callee.name="useQueryState"][arguments.1.type="TemplateLiteral"]',
          message:
            'Pass an object { title, onRetry } to useQueryState instead of a plain string. The object form enables retry buttons in error states.',
        },
        {
          selector: 'MemberExpression[object.name="formState"][property.name="isSubmitting"]',
          message:
            'Do not use formState.isSubmitting -- it only covers the synchronous handleSubmit wrapper. Use isPending from the mutation hook (e.g. useMutation) to track the actual async mutation lifecycle.',
        },
        {
          selector: 'JSXOpeningElement[name.name="span"] JSXAttribute[name.name="aria-label"]',
          message:
            'Do not use aria-label on <span> — assistive technologies ignore it on non-interactive elements. The inner text content is sufficient. Use aria-label only on interactive elements, widgets, landmarks, images, or iframes.',
        },
        {
          selector:
            'ImportDeclaration[source.value=/routing\\/(useNavigate|useParams|useSearch|useLocation|navigate|Link)$/]',
          message: 'Deprecated bridge hook. Use @tanstack/react-router primitives directly.',
        },
        {
          selector:
            'ImportDeclaration[source.value="@patternfly/react-core"] > ImportSpecifier[imported.name="FormSelect"]',
          message:
            'Use SynSelect with PatternFly SelectList, SelectOption, and MenuToggle instead of FormSelect / FormSelectOption.',
        },
        {
          selector:
            'ImportDeclaration[source.value="@patternfly/react-core"] > ImportSpecifier[imported.name="FormSelectOption"]',
          message:
            'Use SynSelect with PatternFly SelectList, SelectOption, and MenuToggle instead of FormSelect / FormSelectOption.',
        },
        {
          selector: 'JSXOpeningElement[name.name="select"]',
          message:
            'Do not use native <select>. Use the PF6 Select + MenuToggle + SelectList + SelectOption pattern for accessible, styled dropdowns.',
        },
      ],
      // Surface TODO/FIXME/HACK comments as warnings (does not fail lint / CI).
      'no-warning-comments': [
        'warn',
        {
          terms: ['TODO', 'FIXME', 'HACK', 'XXX'],
          location: 'start',
          decoration: ['/', '*'],
        },
      ],
      'no-restricted-properties': ['error', CRYPTO_RANDOM_UUID_RESTRICTION],
    },
  },
  // Require RhUi icons in production TypeScript files when equivalents exist.
  // Bridge hook deprecation uses @typescript-eslint/no-restricted-imports (a separate
  // rule name) to avoid flat-config shadowing — two blocks setting the same rule on the same files
  // would cause the last one to win and silently drop the other.
  {
    files: ['**/*.{ts,tsx}'],
    ignores: [...TEST_FILES, ...E2E_FILES],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@patternfly/react-icons'],
              // Provider identity and empty-state icon choices follow product UX guidance.
              importNamePattern: '^(?!(?:RhUi|AnsibleTowerIcon$|GlobeIcon$|PlusCircleIcon$|SearchIcon$))',
              message: 'Use RhUi* icons from @patternfly/react-icons, except approved provider and empty-state icons.',
            },
          ],
        },
      ],
    },
  },
  // Reject banned imports and direct TanStack Link usage. Bridge hooks are deprecated in favor of direct
  // @tanstack/react-router imports. useSearchParams is exempt — it is a supported utility, not a deprecated bridge.
  {
    files: ['**/*.{ts,tsx}'],
    ignores: ['**/hooks/routing/*.{ts,tsx}', '**/hooks/routing/*.test.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          ...SHARED_RESTRICTED_IMPORT_OPTIONS,
        },
      ],
    },
  },
  // SynLink.tsx wraps TanStack Link for general use. These components use raw Link where
  // SynLink's PF6 Button styling is wrong for breadcrumbs, row overlays, or MastheadLogo anchors.
  // Keep the bridge-hook and internal-contract restrictions active in these files.
  {
    files: [
      '**/components/SynLink.tsx',
      '**/components/layout/SynPageBreadcrumbs.tsx',
      '**/routes/builder/HistoryListItemLink.tsx',
      '**/app/AppDockedNav.tsx',
      '**/app/AppMobileMasthead.tsx',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          ...LINK_ALLOWED_RESTRICTED_IMPORT_OPTIONS,
        },
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        project: ['./tsconfig.app.json', './tsconfig.node.json', './tsconfig.e2e.json', './tsconfig.storybook.json'],
      },
    },
    settings: {
      react: { version: reactVersion },
      // `no-cycle` needs a resolver configured for TS files and this extension list
      // to traverse their exports. Without both, TS cycles pass silently.
      'import-x/extensions': ['.mjs', '.cjs', '.js', '.jsx', '.ts', '.tsx', '.json', '.node'],
      'import-x/resolver-next': [importXResolver],
    },
    plugins: {
      // eslint-plugin-react / jsx-a11y still declare ESLint ^9 peers and use removed
      // context APIs in places; bridge until upstream supports ESLint 10.
      react: fixupPluginRules(react),
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
      'jsx-a11y': fixupPluginRules(jsxA11y),
      'import-x': importPlugin,
      'no-only-tests': noOnlyTests,
      sonarjs,
      unicorn,
      syntara: syntaraPlugin,
      reactYouMightNotNeedAnEffect: reactUseEffect,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-hooks/exhaustive-deps': 'error',
      // React Compiler–aligned rules from eslint-plugin-react-hooks ≥7.1.
      // Existing call sites are eslint-disable'd; new instances fail lint.
      'react-hooks/refs': 'error',
      'react-hooks/set-state-in-effect': 'error',
      // Strict accessibility linting for JSX (labels, roles, alt text, etc.)
      ...jsxA11y.configs.strict.rules,
      // Allow tabIndex={0} on role="region" elements (e.g. SynScrollableTableContainer scroll region).
      // A named region landmark is the correct semantic wrapper when a non-interactive container needs
      // keyboard focus for scrolling (WCAG 2.1.1 / jsx-a11y/no-noninteractive-tabindex rule docs).
      'jsx-a11y/no-noninteractive-tabindex': ['error', { roles: ['region'] }],
      'react-refresh/only-export-components': ['error', { allowConstantExport: true }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // Disallow the `void` operator (Sonar S3735 / readability). For deliberately unawaited work from
      // sync callbacks, use `detachPromise(...)` (optionally `{ onReject }`); otherwise `await` or return
      // the promise so the caller handles errors. Do not confuse with TypeScript `: void` return types.
      'no-void': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-private-class-members': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      'no-console': 'error',
      'no-restricted-exports': ['error', { restrictDefaultExports: { direct: true } }],
      'no-only-tests/no-only-tests': 'error',
      'react/no-array-index-key': 'error',
      // Avoid new object/array identities as Context.Provider value (needless consumer rerenders; Sonar).
      'react/jsx-no-constructed-context-values': 'error',
      'react/jsx-no-useless-fragment': ['error', { allowExpressions: true }],
      'react/self-closing-comp': 'error',
      'unicorn/prefer-number-properties': 'error',
      'unicorn/consistent-template-literal-escape': 'error',
      'unicorn/no-useless-iterator-to-array': 'error',
      'unicorn/prefer-simple-condition-first': 'error',
      'unicorn/switch-case-break-position': 'error',
      '@typescript-eslint/prefer-optional-chain': 'error',
      '@typescript-eslint/prefer-nullish-coalescing': ['error', { ignorePrimitives: { string: true, boolean: true } }],
      '@typescript-eslint/require-array-sort-compare': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/prefer-includes': 'error',
      // Type-checked rules from recommendedTypeChecked preset (adopted from AAP UI)
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/unbound-method': 'error',
      '@typescript-eslint/no-base-to-string': 'error',
      '@typescript-eslint/restrict-template-expressions': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      // Readability rules — thresholds based on industry standards (Code Complete, SonarQube, BiomeJS)
      'max-lines': ['error', { max: 500, skipBlankLines: true, skipComments: true }],
      'max-lines-per-function': ['error', { max: 200, skipBlankLines: true, skipComments: true, IIFEs: true }],
      complexity: ['error', 20],
      // Aligns with Sonar typescript:S3776 (cognitive complexity). Prefer extraction over suppressions.
      'sonarjs/cognitive-complexity': ['error', 15],
      // Aligns with Sonar typescript:S3358 (nested ternary). Matches SonarCloud carve-outs (e.g. separate JSX `{}` blocks).
      'sonarjs/no-nested-conditional': 'error',
      'max-depth': ['error', 4],
      // Lowered from `['error', 5]`. Functions with 5+ separate positional params must take one
      // object parameter instead (named args at the call site; order does not matter).
      'max-params': ['error', 4],
      // Limit nested functions/callbacks (e.g. hooks → timeout → setState updater). Complements max-depth
      // and aligns with Sonar-style “deeply nested functions” maintainability rules. Tests disable this.
      'max-nested-callbacks': ['error', 4],
      'import-x/order': [
        'error',
        {
          groups: ['builtin', 'external', 'internal', 'parent', 'sibling', 'index'],
          'newlines-between': 'always',
          alphabetize: { order: 'asc', caseInsensitive: true },
        },
      ],
      'import-x/no-duplicates': 'error',
      'import-x/no-cycle': ['error', { maxDepth: 2 }],
      'import-x/no-self-import': 'error',
      // TypeScript resolves source extensions automatically; JSON imports need `.json`.
      'import-x/extensions': ['error', 'never', { json: 'always' }],
      '@typescript-eslint/consistent-type-definitions': ['error', 'type'],
      // -- Syntara-specific rules (PR checklist + UX design system enforcement) --
      // no-switch-is-reversed, require-alert-object-param, and require-query-state-object
      // are enforced via no-restricted-syntax AST selectors above (no custom plugin needed).
      'syntara/prefer-pf-list-components': 'error',
      'syntara/prefer-pf-text-components': 'error',
      'syntara/use-design-tokens-not-hardcoded': 'error',
      'syntara/prefer-confirmation-dialog': 'error',
      'syntara/prefer-syn-select': 'error',
      'syntara/no-locale-date-format': [
        'error',
        {
          // Canonical Timestamp wrapper components (own dateFormat/timeFormat) + dateUtils.ts
          // (needs raw toLocaleTimeString for the same-day-collapse execution formatters).
          allowedFiles: [
            '**/utils/dateUtils.ts',
            '**/components/table/DateCell.tsx',
            '**/components/table/ExecutionTimestamp.tsx',
            '**/components/table/UserTimestamp.tsx',
            '**/routes/builder/SaveWorkflowButton.tsx',
          ],
        },
      ],
      // Ban non-null assertions in project source; tests/e2e turn this off below.
      '@typescript-eslint/no-non-null-assertion': 'error',
      // Catch unnecessary useEffect patterns. Aligns with https://react.dev/learn/you-might-not-need-an-effect
      'reactYouMightNotNeedAnEffect/no-derived-state': 'warn',
      'reactYouMightNotNeedAnEffect/no-chain-state-updates': 'warn',
      'reactYouMightNotNeedAnEffect/no-event-handler': 'warn',
      'reactYouMightNotNeedAnEffect/no-adjust-state-on-prop-change': 'warn',
      'reactYouMightNotNeedAnEffect/no-reset-all-state-on-prop-change': 'error',
      'reactYouMightNotNeedAnEffect/no-pass-live-state-to-parent': 'warn',
      'reactYouMightNotNeedAnEffect/no-pass-data-to-parent': 'warn',
      'reactYouMightNotNeedAnEffect/no-initialize-state': 'warn',
    },
  },
  {
    // Test utility files that export factory functions alongside components
    files: ['**/test/createTestRouter.tsx'],
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
  {
    // `useWorkflowStore` preserves selector exports for existing consumers while
    // `workflowStoreSelectors` imports the store to implement those selectors.
    // The cycle is safe because the store binding is only read when a hook runs.
    files: ['src/stores/useWorkflowStore.ts', 'src/stores/workflowStoreSelectors.ts'],
    rules: {
      'import-x/no-cycle': 'off',
    },
  },
  {
    files: ['**/index.tsx', '**/main.tsx', '**/vite.config.ts', '**/vitest.config.ts'],
    rules: {
      'no-console': 'off',
      'no-restricted-exports': 'off',
      'react-refresh/only-export-components': 'off',
    },
  },
  {
    // Currents requires a default export for its config file — exempt from the default-export ban
    files: ['currents.config.ts'],
    rules: {
      'no-restricted-exports': 'off',
    },
  },
  {
    // Playwright globalSetup / reporters run in Node — require default export and use console for logging
    files: ['e2e/global-setup.ts', 'e2e/xfailReporter.ts'],
    rules: {
      'no-console': 'off',
      'no-restricted-exports': 'off',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    // Keep established aliases for builder registration, grouped drag symbols, and compatibility tests.
    ignores: [
      'src/components/ResizableColumnDivider.tsx',
      'src/forms/formFieldTypeEnum.ts',
      'src/routes/builder/edges/LoopDoneEdge.tsx',
      'src/routes/builder/edges/LoopOutgoingEdge.tsx',
      'src/routes/builder/panels/utils/dragTypes.ts',
      'src/routes/builder/step-forms/triggerFormFieldBuilderCommitContext.ts',
      'src/routes/workflows/canvas/nodes/nodeIconResolver.ts',
      'src/routes/workflows/canvas/nodes/nodeMetadata.ts',
      'src/routes/workflows/canvas/nodes/renderNodeIcon.tsx',
    ],
    rules: {
      '@ansible/no-barrel-files': 'error',
    },
  },
  {
    // Storybook CSF requires `export default meta`; Storybook config files require a default export —
    // exempt both from the default-export ban
    files: ['**/*.stories.{ts,tsx}', '**/.storybook/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-exports': 'off',
      'react-refresh/only-export-components': 'off',
    },
  },
  {
    // Storybook stories use the TanStack Router framework integration configured by this package.
    // Keep the existing TypeScript import restrictions here because flat config replaces
    // array-valued rules instead of merging them.
    files: ['**/*.stories.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          ...SHARED_RESTRICTED_IMPORT_OPTIONS,
          paths: [
            {
              name: '@storybook/react-vite',
              message: 'Use @storybook/tanstack-react for stories in this package.',
            },
          ],
        },
      ],
    },
  },
  {
    files: [...TEST_FILES, 'e2e/visual-regression/**/*.ts'],
    rules: {
      'max-lines': 'off',
      'max-lines-per-function': 'off',
      'max-nested-callbacks': 'off',
      complexity: 'off',
      'sonarjs/cognitive-complexity': 'off',
      'syntara/prefer-pf-list-components': 'off',
      'syntara/prefer-pf-text-components': 'off',
      'syntara/use-design-tokens-not-hardcoded': 'off',
      'syntara/prefer-confirmation-dialog': 'off',
      'syntara/no-locale-date-format': 'off',
      'no-warning-comments': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      'reactYouMightNotNeedAnEffect/no-derived-state': 'off',
      'reactYouMightNotNeedAnEffect/no-chain-state-updates': 'off',
      'reactYouMightNotNeedAnEffect/no-event-handler': 'off',
      'reactYouMightNotNeedAnEffect/no-adjust-state-on-prop-change': 'off',
      'reactYouMightNotNeedAnEffect/no-reset-all-state-on-prop-change': 'off',
      'reactYouMightNotNeedAnEffect/no-pass-live-state-to-parent': 'off',
      'reactYouMightNotNeedAnEffect/no-pass-data-to-parent': 'off',
      'reactYouMightNotNeedAnEffect/no-initialize-state': 'off',
    },
  },
  {
    ...testingLibrary.configs['flat/react'],
    files: TEST_FILES,
    ignores: ['e2e/**'],
    rules: {
      ...testingLibrary.configs['flat/react'].rules,
      'testing-library/no-debugging-utils': 'error',
      // Prefer userEvent over fireEvent for realistic user interaction simulation
      'testing-library/prefer-user-event': 'error',
      'testing-library/no-container': 'error',
      'testing-library/no-node-access': 'error',
    },
  },
  {
    files: TEST_FILES,
    ignores: ['e2e/**'],
    rules: {
      // Prefer semantic Testing Library queries (getByRole, getByLabelText, etc.) over raw DOM lookups.
      // document.getElementById bypasses a11y semantics and is as fragile as querySelector in tests.
      'no-restricted-properties': [
        'error',
        {
          object: 'document',
          property: 'getElementById',
          message:
            'Use a Testing Library semantic query instead (e.g. screen.getByRole(...)). document.getElementById() bypasses accessibility semantics and is as fragile as container.querySelector().',
        },
        {
          object: 'crypto',
          property: 'randomUUID',
          message:
            'crypto.randomUUID is unavailable over HTTP (non-secure contexts). Use generateUUID() from src/utils/generateUUID.ts or React useId() for component keys.',
        },
      ],
    },
  },
  {
    files: TEST_FILES,
    ignores: ['e2e/**'],
    plugins: { vitest },
    rules: {
      // Aligns with Sonar S2699: every test must contain an explicit assertion call.
      // Custom URL helpers count as assertions when invoked in the test body.
      'vitest/expect-expect': [
        'error',
        {
          // expect* matches local helpers like expectStroke in edge/path tests
          assertFunctionNames: [
            'expect',
            'expect*',
            'assertUrlParam',
            'assertUrlParamIsNull',
            'assertSearchParamsWasCalled',
          ],
        },
      ],
      // Catches duplicate test names in the same describe block -- silently skipped or overwritten.
      'vitest/no-identical-title': 'error',
    },
  },
  {
    // Cover helpers + specs: Page must come from fixtures; ban networkidle waits.
    // Fixtures re-export Page; visual-regression keeps direct playwright imports.
    files: ['e2e/**/*.{ts,tsx}'],
    ignores: ['e2e/fixtures.ts', 'e2e/authorization/fixtures.ts', 'e2e/visual-regression/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@playwright/test'],
              importNamePattern: '^Page$',
              message:
                "Import 'type Page' from '../fixtures' (or './fixtures'), which re-exports it. All Playwright primitives must flow through the project fixtures module.",
            },
            {
              group: ['@syntara/contracts/src', '@syntara/contracts/src/**'],
              message:
                "Import from '@syntara/contracts' (the public entry point), not from internal source paths. Internal paths are not part of the published API and can break silently when the package restructures.",
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        MATH_RANDOM_RESTRICTION,
        {
          selector: "CallExpression[callee.property.name='waitForLoadState'][arguments.0.value='networkidle']",
          message:
            "Do not use waitForLoadState('networkidle') in SPAs — long-lived WebSocket connections prevent the network from ever reaching idle, making this assertion unreliable and a source of flakiness. Use explicit locator assertions (e.g. expect(locator).toBeVisible()) to confirm UI readiness instead.",
        },
      ],
    },
  },
  {
    files: ['e2e/**/*.spec.ts'],
    rules: {
      // In flat config, array-valued rules replace (not merge with) earlier blocks.
      // This intentionally overrides the general no-restricted-syntax -- E2E files
      // don't use React hooks, formState, or JSX aria-label patterns from above.
      'no-restricted-syntax': [
        'error',
        MATH_RANDOM_RESTRICTION,
        {
          selector: 'CallExpression[callee.property.name="dispatchEvent"]',
          message:
            'Do not use dispatchEvent() in E2E tests. Use Playwright .click() which simulates real user interaction (scroll, hover, click center). dispatchEvent fires a synthetic event that can mask interaction bugs.',
        },
        {
          selector: "CallExpression[callee.property.name='waitForLoadState'][arguments.0.value='networkidle']",
          message:
            "Do not use waitForLoadState('networkidle') in SPAs — long-lived WebSocket connections prevent the network from ever reaching idle, making this assertion unreliable and a source of flakiness. Use explicit locator assertions (e.g. expect(locator).toBeVisible()) to confirm UI readiness instead.",
        },
        // Block fragile CSS class selectors inside locator(). Targets:
        //   .pf-v6-*           — PatternFly CSS classes (implementation details, break on PF upgrades)
        //   #id                — raw ID shorthand (use getByRole/getByLabel instead)
        //   [class*="pf-..."]  — PF CSS class attribute selectors
        // Allowed (stable identifiers):
        //   [id="..."]              — settings/form field IDs tied to API keys
        //   [data-*]               — explicit test/data attributes
        //   .react-flow__*         — React Flow library API (stable)
        //   [class*="moduleName"]  — CSS module class names (stable, Vite-preserved)
        {
          selector:
            'CallExpression[callee.property.name="locator"] > .arguments:first-child[type="Literal"][value=/^\\.pf-|^#|^\\[class[^\\]]*=[\'"]pf-/]',
          message:
            'Do not use PatternFly CSS class selectors in locator(). Use semantic Playwright locators instead: getByRole, getByLabel, getByPlaceholder, getByText, or getByTestId.',
        },
        // `/workflow-builder\/.+/` reads as "we navigated to a saved workflow", but
        // `.+` matches the literal path segment `new` — so the assertion passes the
        // instant Save is clicked, before any request is sent. And an existing
        // workflow never changes URL at all, so no URL gate can work on the PATCH
        // path. Matches only patterns that mention workflow-builder AND contain
        // `.+`; the `(?!new)` forms and the deliberate `/workflow-builder\/new/`
        // and bare `/workflow-builder/` route checks have no `.+` and are exempt.
        {
          selector:
            'CallExpression[callee.property.name="toHaveURL"] > .arguments:first-child[type="Literal"][regex.pattern=/workflow-builder/][regex.pattern=/\\.\\+/]:not([regex.pattern=/\\(\\?!new/])',
          message:
            'Do not gate a workflow save on toHaveURL(/workflow-builder\\/.+/) — `.+` matches the literal `new` segment, so the assertion passes before the save request is sent, and an existing workflow never changes URL at all. Use clickSaveAndWait() from e2e/helpers/workflow-save.ts.',
        },
      ],
      // Targets Playwright locator.first() / .nth() -- not standard JS/Array methods,
      // so false positives on non-Playwright code are rare in E2E specs.
      'no-restricted-properties': [
        'error',
        CRYPTO_RANDOM_UUID_RESTRICTION,
        {
          property: 'first',
          message:
            'Avoid .first() — the locator should be specific enough to match exactly one element. If there are duplicates, scope with a parent locator.',
        },
        {
          property: 'nth',
          message:
            'Avoid .nth() — use a specific locator that matches exactly one element instead. Exception: when asserting on an ordered list where position is semantically meaningful (e.g. table rows). Never use .nth(0).waitFor({ state: "hidden" }) to wait for all elements to disappear — use expect(locator).toHaveCount(0) instead.',
        },
      ],
    },
  },
  {
    // Separate block so the ignores here don't accidentally drop no-restricted-syntax
    // or no-restricted-properties from visual-regression specs (those rules live above).
    // Visual-regression specs intentionally import test from @playwright/test directly
    // to avoid the app fixture so that page.clock can be controlled for determinism.
    files: ['e2e/**/*.spec.ts'],
    ignores: ['e2e/visual-regression/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@playwright/test'],
              importNamePattern: '^test$',
              message:
                "Import `test` from the local fixtures file (e2e/fixtures.ts) instead of @playwright/test directly. The local fixtures extend Playwright's test with Currents action fixtures for automatic flaky test quarantine.",
            },
            {
              group: ['@playwright/test'],
              importNamePattern: '^Page$',
              message:
                "Import 'type Page' from '../fixtures' (or './fixtures'), which re-exports it. All Playwright primitives must flow through the project fixtures module.",
            },
            {
              group: ['@syntara/contracts/src', '@syntara/contracts/src/**'],
              message:
                "Import from '@syntara/contracts' (the public entry point), not from internal source paths. Internal paths are not part of the published API and can break silently when the package restructures.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      '**/registry/steps/register*.ts',
      '**/app/App.tsx',
      '**/routes/**/Workflows.tsx',
      '**/routes/**/BuilderNew.tsx',
      '**/routes/**/BuilderEdit.tsx',
      '**/routes/**/Executions.tsx',
      '**/routes/**/ExecutionDetail.tsx',
      '**/routes/**/Integrations.tsx',
      '**/routes/**/IntegrationTools.tsx',
      '**/routes/**/ExecutionPlane.tsx',
      '**/routes/**/ExecutionTargetDetail.tsx',
      '**/routes/**/Glossary.tsx',
      '**/routes/**/Settings.tsx',
      '**/routes/**/Approvals.tsx',
      '**/routes/**/Tasks.tsx',
      '**/routes/**/TasksAccessGate.tsx',
      '**/routes/**/Authentication.tsx',
      '**/routes/**/Credentials.tsx',
      '**/routes/**/CredentialDetail.tsx',
      '**/routes/**/CredentialTypes.tsx',
      '**/routes/**/CredentialTypeDetail.tsx',
      '**/vite-env.d.ts',
    ],
    rules: {
      'no-restricted-exports': 'off',
    },
  },
  {
    // Enforce browser tab titles on all top-level page components (default exports) in routes/.
    // Any route file with `export default function Page()` must render
    // <title>{toPageTitle(['...'])}</title>. New pages are covered automatically.
    files: ['**/routes/**/*.tsx'],
    ignores: ['**/*.stories.tsx'],
    rules: {
      'syntara/require-page-title': 'error',
    },
  },
  {
    files: ['e2e/**/*.{ts,tsx}'],
    rules: {
      'react-hooks/rules-of-hooks': 'off',
      'react-refresh/only-export-components': 'off',
      // Testing Library rules target RTL/vitest patterns; Playwright specs use locator-based APIs
      'testing-library/prefer-screen-queries': 'off',
      // Playwright worker-scoped fixtures require destructured first arg even when no deps are needed
      'no-empty-pattern': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  {
    files: ['**/*.js'],
    ...tseslint.configs.disableTypeChecked,
  },
  ...storybook.configs['flat/recommended'],
  eslintConfigPrettier
)
