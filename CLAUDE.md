# CLAUDE.md — review-core

*The ReView core repository: the minimal self-hosted review app and the plugin platform.*

> Updated: 2026-12-03

The GitHub repository is named `ReView`; locally it is cloned as `review-core`, beside
`review-plugins` (private, every plugin) and `review-desktop` (private, Electron shell and Rust
media engine) in the `ReView/` workspace folder. A commit never spans repositories.

## Layout

| Folder | What |
|---|---|
| `apps/server` | `@review/server`: API, sockets, workers (V2 code, Express until phase 2a) |
| `apps/web` | `@review/web`: the React front-end, served as a static build |
| `packages/*` | `@review/*` 3.0 packages (`sdk`, `contracts`, `ui`, `app`, `core-server`, `config`, shared `tsconfig` and `eslint-config`); empty until a phase moves code in |
| `scripts/` | validation checkers (`validate.sh`) and operator scripts |
| `DOCUMENTATION/` | the manual, served in-app at `/docs` |
| `clients/` | Python client and DCC add-ons |

## Commands

- Install once, at the repository root: `pnpm install` (one workspace, one lockfile).
- Validate before every commit: `pnpm validate` (= `bash scripts/validate.sh`).
- Packages only: `pnpm run packages` (Turborepo: lint and build in dependency order).
- Docker images build from the repository root: `docker build -f apps/server/Dockerfile .`.

## Rules

@AGENTS-shared.md
