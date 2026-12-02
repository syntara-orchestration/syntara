import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import slop from 'eslint-plugin-slop';
import boundaries from 'eslint-plugin-boundaries';

const correctnessRules = {
  'no-regex-spaces': 'off',
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-unsafe-assignment': 'error',
  '@typescript-eslint/no-unsafe-call': 'error',
  '@typescript-eslint/no-unsafe-member-access': 'error',
  '@typescript-eslint/no-unsafe-return': 'error',
  '@typescript-eslint/no-unsafe-argument': 'error',
  '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }],
  '@typescript-eslint/no-misused-promises': 'error',
  '@typescript-eslint/await-thenable': 'error',
  '@typescript-eslint/only-throw-error': 'error',
  '@typescript-eslint/use-unknown-in-catch-callback-variable': 'error',
  '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: false }],
  '@typescript-eslint/strict-boolean-expressions': [
    'error',
    { allowString: false, allowNumber: false, allowNullableObject: false },
  ],
  '@typescript-eslint/no-unnecessary-condition': 'error',
  '@typescript-eslint/no-non-null-assertion': 'error',
  '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
  '@typescript-eslint/no-unnecessary-type-assertion': 'error',
  '@typescript-eslint/ban-ts-comment': [
    'error',
    {
      'ts-expect-error': 'allow-with-description',
      'ts-ignore': true,
      'ts-nocheck': true,
      'ts-check': false,
      minimumDescriptionLength: 10,
    },
  ],
  'no-unreachable': 'error',
  'no-fallthrough': 'error',
  'no-constant-binary-expression': 'error',
  'no-loss-of-precision': 'error',
  'no-unsafe-finally': 'error',
  'no-async-promise-executor': 'error',
  'require-atomic-updates': 'error',
  'slop/no-chained-type-assertions': 'error',
};

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**'], linterOptions: { reportUnusedDisableDirectives: 'error' } },
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    plugins: { slop, boundaries },
    settings: {
      'boundaries/root-path': import.meta.dirname,
      'import/resolver': { typescript: { project: `${import.meta.dirname}/tsconfig.json` } },
      'boundaries/files': [
        { pattern: 'src/qa-run/contracts.ts', category: 'contract' },
        { pattern: 'src/qa-plan/plan.ts', category: 'workflow' },
        { pattern: 'src/qa-run/{engine,store,export,live-server}.ts', category: 'workflow' },
        { pattern: 'src/browser/*.ts', category: 'workflow' },
        { pattern: 'src/qa-plan/cli.ts', category: 'cli' },
        { pattern: 'src/qa-run-cli.ts', category: 'cli' },
        { pattern: 'scripts/**/*.ts', category: 'cli' },
        { pattern: 'test/**/*.ts', category: 'test' },
      ],
    },
    rules: {
      ...correctnessRules,
      'boundaries/no-unknown-files': 'error',
      'boundaries/no-unknown-dependencies': 'error',
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          checkAllOrigins: true,
          checkUnknownLocals: true,
          checkInternals: true,
          policies: [
            {
              from: { file: { categories: 'contract' } },
              allow: { to: { module: { origin: 'external', source: 'zod' } } },
            },
            {
              from: { file: { categories: 'workflow' } },
              allow: {
                to: [{ file: { categories: ['contract', 'workflow'] } }, { module: { origin: ['external', 'core'] } }],
              },
            },
            {
              from: { file: { categories: 'cli' } },
              allow: {
                to: [{ file: { categories: ['contract', 'workflow'] } }, { module: { origin: ['external', 'core'] } }],
              },
            },
            {
              from: { file: { categories: 'test' } },
              allow: {
                to: [
                  { file: { categories: ['contract', 'workflow', 'cli', 'test'] } },
                  { module: { origin: ['external', 'core'] } },
                ],
              },
            },
          ],
        },
      ],
    },
  },
);
