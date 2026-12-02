// Runs before every test file: applies migrations/*.sql to the simulated D1.
// applyD1Migrations skips migrations that were already applied.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
