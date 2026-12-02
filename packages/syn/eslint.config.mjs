import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';

const correctnessRules = {
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-unsafe-assignment': 'error',
  '@typescript-eslint/no-unsafe-call': 'error',
  '@typescript-eslint/no-unsafe-member-access': 'error',
  '@typescript-eslint/no-unsafe-return': 'error',
  '@typescript-eslint/no-unsafe-argument': 'error',
  '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }],
  '@typescript-eslint/no-misused-promises': 'error',
  '@typescript-eslint/only-throw-error': 'error',
  '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: false }],
  '@typescript-eslint/strict-boolean-expressions': [
    'error',
    { allowString: false, allowNumber: false, allowNullableObject: false },
  ],
  '@typescript-eslint/no-unnecessary-condition': 'error',
  '@typescript-eslint/no-non-null-assertion': 'error',
  '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
};

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**'], linterOptions: { reportUnusedDisableDirectives: 'error' } },
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    plugins: { boundaries },
    settings: {
      'boundaries/root-path': import.meta.dirname,
      'import/resolver': { typescript: { project: `${import.meta.dirname}/tsconfig.json` } },
      'boundaries/files': [
        { pattern: 'src/*-contracts.ts', category: 'contract' },
        { pattern: 'src/compose.ts', category: 'contract' },
        { pattern: 'src/*-decide.ts', category: 'decision' },
        { pattern: 'src/*-adapters.ts', category: 'adapter' },
        { pattern: 'src/{compat,instance}.ts', category: 'workflow' },
        { pattern: 'src/*-cli.ts', category: 'cli' },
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
              from: { file: { categories: 'decision' } },
              allow: {
                to: [
                  { file: { categories: ['contract', 'decision'] } },
                  { module: { origin: 'core', source: 'node:crypto' } },
                ],
              },
            },
            {
              from: { file: { categories: 'adapter' } },
              allow: {
                to: [{ file: { categories: ['contract', 'adapter'] } }, { module: { origin: ['external', 'core'] } }],
              },
            },
            {
              from: { file: { categories: 'workflow' } },
              allow: {
                to: [
                  { file: { categories: ['contract', 'decision', 'adapter', 'workflow'] } },
                  { module: { origin: ['external', 'core'] } },
                ],
              },
            },
            {
              from: { file: { categories: 'cli' } },
              allow: {
                to: [
                  { file: { categories: ['contract', 'decision', 'workflow'] } },
                  { module: { origin: ['external', 'core'] } },
                ],
              },
            },
            {
              from: { file: { categories: 'test' } },
              allow: {
                to: [
                  { file: { categories: ['contract', 'decision', 'adapter', 'workflow', 'cli', 'test'] } },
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
