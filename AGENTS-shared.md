# Shared agent rules (ReView repositories)

*Rules shared by `review-core`, `review-plugins` and `review-desktop`, for people and coding agents.*

> Updated: 2026-12-03

This file is the single source of sections 3, 4, 5, 8 and 16. `review-core/CLAUDE.md` imports it,
and so do the `CLAUDE.md` files of the two other repositories (`@../review-core/AGENTS-shared.md`):
never copy these sections elsewhere, change them here.

## 3. Branching, commits, PRs

- Work on `dev`; `main` receives merges through PRs only. **Never push to `main`.**
- Before every commit: `pnpm validate` (= `scripts/validate.sh`) green. No exceptions,
  no `--no-verify`.
- Before every push: the workspace `bash tools/ci-local/run-ci-local.sh <checkout>` green (the same jobs as
  GitHub, about 4 min; needs ports 3000 and 5173 free, stop the test servers then restart them).
- Commits: Conventional Commits, in **English only**: `feat(scope):`, `fix:`, `refactor:`, `test:`,
  `docs:`, `chore:`, `perf:`, `ci:`. Scope = package or plugin (`feat(dailies): …`). One
  logical change per commit; a renormalisation, ESM switch or dependency bump is its own commit.
- Commit by path (`git add <paths>`), never `git add -A`.
- PR description: what, why, how verified (commands run, screens checked), risks,
  migration notes. A changed Simple baseline needs a labelled image review.
- Review: boundaries, tests, no new hard-coded value, i18n, docs, SPDX, no secret.

## 4. Naming

| Thing | Convention | Example |
|---|---|---|
| Files and directories (TS, CSS, Python modules excepted) | kebab-case | `video-player.tsx`, `use-level.ts` |
| Python modules and packages | snake_case | `bake_lut.py` |
| TS variables, functions, object keys | camelCase | `frameCount` |
| Types, interfaces, classes, React components | PascalCase | `VersionCard` |
| Module constants | UPPER_SNAKE with unit suffix | `TOOLTIP_DELAY_MS`, `THUMB_WIDTH_PX` |
| Python functions/variables | snake_case; classes PascalCase | `bake_lut()`, `LutBaker` |
| Packages | `@review/<kebab>` | `@review/core-server` |
| Prisma | models PascalCase, fields camelCase, tables/columns snake_case via `@@map`/`@map` | |
| Env vars | `REVIEW_UPPER_SNAKE` | `REVIEW_S3_ENDPOINT` |
| i18n keys | `namespace.camelCase`, level variants `…<code>.<level>` | `status.rtk.simple` |
| MCP tools | generated from the operation id, snake_case | `version.setStatus` → `version_set_status` |
| Queues | kebab-case, declared with their worker | `ocio-bake` |
| Events | `domain.pastTense`, declared in the event registry | `version.statusChanged` |
| Tests | unit `*.test.ts`, integration `*.itest.ts`, e2e `*.spec.ts`, colocated | |

Enforced by `naming-convention`, `eslint-plugin-check-file`, ruff `N`.

## 5. Lint, format, types

- **ESLint 10 flat, type-aware** (`projectService`), `strictTypeChecked` +
  `stylisticTypeChecked`, jsx-a11y, react-hooks, vitest plugin, `--max-warnings 0`. One
  shared config: `@review/eslint-config`. Never weaken a rule to pass; fix the code or add a
  justified, scoped `eslint-disable-next-line <rule> -- reason`.
- **Prettier**: 110 cols, single quotes, trailing commas, `endOfLine: lf`.
  `.gitattributes` has `* text=auto eol=lf`. Writing a file from Windows must not convert it
  to CRLF.
- **TypeScript**: every package extends `@review/tsconfig/base.json` (`strict`,
  `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`,
  `noImplicitReturns`, `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax`,
  `isolatedModules`, `composite`). ESM only. `tsc -b` (TypeScript 7, native) from the root;
  type-aware ESLint and `api-extractor` keep `@typescript/typescript6` until TypeScript 7.1 ships its
  programmatic API. Banned: `any` without a
  comment, `@ts-ignore` (use `@ts-expect-error -- reason`), `allowJs`, non-null `!` on
  request data, `eval`, `new Function`.
- **Python**: root `pyproject.toml`; `ruff check` (E,W,F,I,N,B,UP,C4,SIM,PIE,T20,D,RUF,
  ANN,S,PTH,TRY,PERF,ASYNC), `ruff format --check`, **pyright strict** on workers and
  `clients/python`, `standard` on DCC add-ons. Python 3.10 floor (DCCs).
- **Boundaries** (dependency-cruiser + `exports` maps, CI-blocking):
  no cycles; `core-server` never imports `Plugins/*`; a plugin imports only `@review/sdk`
  and its own files; plugin-to-plugin only through declared `requires` via the SDK;
  `packages/ui` has no data fetching, sockets or SDK; front packages never import
  `core-server`; the desktop repository consumes only published `@review/*` packages, never
  `apps/web`; no deep imports past a package's `exports`. Exemption lists only shrink.
- Budgets: component/page ≤ 300 lines, route file ≤ 200 lines.

## 8. i18n (14 languages, English base)

1. No literal reaches the screen: all visible text goes through `t()` (front and back),
   including toasts, confirms, fallbacks and label props. The check reads the AST.
2. A key exists in all 14 catalogues at once: write the batch once in English and apply it
   with `node scripts/i18n-add.mjs <batch.json>`. Never edit 14 files by hand.
3. Never reuse a key for a new message; a counted variant gets its own key.
4. `count` is for plurals and is a number; dates and numbers use `intlLocale()`.
5. A translated string is never an identifier (grouping, sort, match). Label tables are
   functions of `t`, not module constants.
6. Use known label prop names (`label`, `title`, `placeholder`, `aria-label`…); technical
   literals go in `<code>/<pre>/<kbd>`.
7. The production glossary (`scripts/i18n-glossary.json`: shot, version, review, retake…)
   is never translated, CJK included. The plain-words vocabulary (a profile
   setting, separate from Simple / Pro) is translated; the studio vocabulary keeps glossary terms.
Plugins ship their own catalogues under the same checks.

## 16. AI-agent rules

- **At most 8 agents per workflow**, all phases included. Count before launching
  (axes × items × verifiers). Bound every list from a previous phase before fanning out.
  No unbounded loops. Larger work = several workflows in sequence, each result read first.
- **Verify, don't trust.** An agent report is a hypothesis. Check it yourself, preferably
  by running something (probe script, test). A failed or silent agent is not agreement.
- Never claim something is validated unless the test ran. State what was verified and what
  was not.
- UI work: verify in the browser pane (text tools before screenshots). Never type a
  password; if it lands on `/login`, ask the user once.
- Check the working tree before writing (concurrent sessions); never rebase others' work.
- Session start: the workspace `CLAUDE.md` + current phase plan section + `logs/phase-N/etat.md` (≤ 30
  lines). Session end: overwrite `etat.md`, append the journal. Targeted reads only.
- Only conversations with the product owner are in French. Everything that enters a
  repository is English: code, identifiers, comments, commits, branches, PRs, ADRs, docs, logs,
  errors, tests, file names and UI source strings. The 14 UI catalogues are the only exception.
- Context menus and dialogs carry only actions about the selection or the open page; never
  generic entries (Back, Reload, Settings, Shortcuts).
- Clean room: features may be inspired by other products, but only the idea is reproduced.
  Never copy code, assets, texts or UI from another product, open source or proprietary
  (a dependency used through its licence is not copying). Never name another product or its
  vendor in code, comments, identifiers, commit messages, tests or UI strings; product names
  may appear only in research notes outside the repositories and in integration plugins whose
  purpose is that product (for example the `tracker-link` ShotGrid connector, `prism`).
- Settings model: display choices are studio defaults that each user may override unless the
  studio locks them (thumbnail size, group-row info, status style, motion, hover scrub, compare
  mode...). The UI always shows whether a value is the studio default or a personal override.
