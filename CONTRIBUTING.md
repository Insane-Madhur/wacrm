# Development & Contributing Guide

This guide covers local development, testing, database migrations, and repository conventions for **WA CRM**.

## Local Setup

```bash
git clone https://github.com/Insane-Madhur/wacrm.git
cd wacrm
npm install
cp .env.local.example .env.local
npm run dev
```

Apply SQL migrations in [`supabase/migrations/`](./supabase/migrations) against your Supabase project before running authenticated flows. Docker instructions are documented in [`docs/docker.md`](./docs/docker.md).

## Scripts & Verification

| Command | Description |
| --- | --- |
| `npm run dev` | Next.js development server on port 3000 |
| `npm run build` | Production Next.js build |
| `npm run typecheck` | `tsc --noEmit` strict TypeScript check |
| `npm run lint` | ESLint verification |
| `npm test` | Full Vitest unit & API route test suite |
| `npm run format` | Format files with Prettier |
| `npm run format:check` | Verify formatting in check-only mode |

## Pull Request & Code Guidelines

- Run `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` before opening a PR.
- Add or update unit/route tests alongside backend or parser changes.
- Keep translation files (`messages/en.json`, `messages/es.json`, `messages/ko.json`, `messages/pt.json`) in sync — `src/i18n/messages.test.ts` enforces full key and ICU placeholder parity.
- Keep database schema changes idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`) inside numbered files under `supabase/migrations/`.
- Report security issues privately as described in [`.github/SECURITY.md`](./.github/SECURITY.md).
