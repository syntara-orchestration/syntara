import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';
import { correctnessRules, eslintIgnores } from '../eslint.base.mjs';


export default tseslint.config(
  { ignores: eslintIgnores, linterOptions: { reportUnusedDisableDirectives: 'error' } },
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
        { pattern: 'src/instance.ts', category: 'workflow' },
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
