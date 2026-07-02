## Neon

This project is a Neon Functions app: a chat function (`src/index.ts`) plus a
Next.js web app (`web/`). Neon Auth and Postgres are declared in `neon.ts` and
provisioned by `neon deploy`.

## Mandatory Feature Workflow

For any feature, bug fix, or investigation that may touch app code using the database:

1. Before editing application code, create a git feature branch.
2. Before querying, migrating, or running database-backed app code, create a Neon branch.
3. Set the Neon branch to expire after 7 days unless a longer-lived branch is explicitly requested.
4. Update local `.env.local` so `DATABASE_URL` points to the new Neon branch.
5. Apply schema changes only to the Neon feature branch, never to `main`.
6. After deploying to a branch, run `npm test` (see the README) against that branch's function URL.
