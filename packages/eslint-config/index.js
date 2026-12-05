// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared ESLint flat configuration of the ReView packages: type-aware (`projectService`),
 * `strictTypeChecked` + `stylisticTypeChecked`, the vitest rules on tests, Prettier last.
 *
 * The two apps keep their own configuration for now. `apps/web` runs ESLint 10 too, but
 * `eslint-plugin-jsx-a11y` does not declare ESLint 10 support yet (it runs, with a peer warning):
 * the React rules (jsx-a11y, react-hooks) join this package once it does.
 */
import js from '@eslint/js';
import vitest from '@vitest/eslint-plugin';
import prettier from 'eslint-config-prettier';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * @param {{ tsconfigRootDir: string }} options the package folder (`import.meta.dirname`).
 */
export function reviewConfig({ tsconfigRootDir }) {
  return defineConfig([
    globalIgnores(['dist', 'coverage']),
    {
      files: ['**/*.ts', '**/*.tsx'],
      extends: [
        js.configs.recommended,
        tseslint.configs.strictTypeChecked,
        tseslint.configs.stylisticTypeChecked,
      ],
      languageOptions: {
        globals: globals.node,
        parserOptions: { projectService: true, tsconfigRootDir },
      },
    },
    {
      files: ['**/*.js', '**/*.mjs'],
      extends: [js.configs.recommended],
      languageOptions: { globals: globals.node },
    },
    {
      files: ['**/*.test.ts', '**/*.test.tsx'],
      plugins: { vitest },
      rules: vitest.configs.recommended.rules,
    },
    prettier,
  ]);
}
