# Automated sprint tests

Use Node.js 20 with `process.loadEnvFile` support or newer and install Microsoft Edge. Run `npm install` in `tests/`. Copy `.env.example` to `.env` if you need to change the default URLs.

Start the API with `npm --prefix server run dev` and Vite with `npm --prefix client run dev` from the repo root. Use the same dev database for the API and the tests. The two login cases that access Prisma use `DATABASE_URL` from the environment or fall back to `server/.env`. Configure the API's JWT secrets and GitHub client ID, leave `JWT_ACCESS_EXPIRES_IN` unset, and use the standard auth rate limits.

From `tests/`:

- `npm run test:s1` runs the Sprint 1 Jest and API cases and writes `reports/sprint1/jest-results.json`.
- `npm run test:s1:ui` runs the Sprint 1 UI cases and writes `reports/ui-results.json`, `reports/ui-html/index.html`, and failure artifacts under `reports/ui-artifacts/`.
