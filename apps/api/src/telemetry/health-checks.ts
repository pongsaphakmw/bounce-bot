// What the server can read about itself, shared by the diagnostics report and the admin page.

import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@rakazo/db";
import type { DiagnosticsJobQueue } from "./diagnostics.js";

type JobQueueHealth = DiagnosticsJobQueue & {
  /** Due long enough that no worker is coming for it, not just waiting its turn in a queue. */
  stuck: number;
  /** Jobs that used their last attempt in the past day. */
  gaveUpLastDay: number;
};

/** A pg pool, or anything that runs one SQL statement as one does. */
type JobQueueReader = { query(sql: string): Promise<{ rows: unknown[] }> };

const STUCK_AFTER_MINUTES = 10;
// No access to Graphile's schema, or the worker never created it.
const QUEUE_UNREADABLE = new Set(["42501", "42P01", "3F000"]);

/** Graphile deletes finished jobs, so only waiting, locked and permanently failed ones show. */
export async function jobQueueHealth(
  database: JobQueueReader,
): Promise<JobQueueHealth | undefined> {
  try {
    const { rows } = await database.query(`
      SELECT
        count(*) FILTER (WHERE jobs.is_available AND jobs.run_at <= now()) AS due,
        extract(epoch FROM now() - min(jobs.run_at) FILTER (WHERE jobs.is_available AND jobs.run_at <= now()))::float8 AS oldest,
        count(*) FILTER (WHERE jobs.locked_at < now() - interval '1 hour') AS locked,
        count(*) FILTER (
          WHERE jobs.attempts >= jobs.max_attempts AND jobs.updated_at > now() - interval '24 hours'
        ) AS failed,
        count(*) FILTER (
          WHERE jobs.is_available AND jobs.run_at < now() - interval '${STUCK_AFTER_MINUTES} minutes'
            AND queues.locked_at IS NULL
        ) AS stuck,
        -- A failed attempt moves run_at and leaves updated_at; routine.retry rows are notices.
        count(*) FILTER (
          WHERE jobs.attempts >= jobs.max_attempts AND jobs.locked_at IS NULL
            AND greatest(jobs.updated_at, jobs.run_at) > now() - interval '24 hours'
            AND tasks.identifier <> 'routine.retry'
        ) AS gave_up
      FROM graphile_worker._private_jobs AS jobs
      JOIN graphile_worker._private_tasks AS tasks ON tasks.id = jobs.task_id
      LEFT JOIN graphile_worker._private_job_queues AS queues ON queues.id = jobs.job_queue_id`);
    const row = rows[0] as {
      due: string;
      oldest: number | null;
      locked: string;
      failed: string;
      stuck: string;
      gave_up: string;
    };
    return {
      dueUnclaimed: Number(row.due),
      oldestDueSeconds: row.oldest,
      lockedOverAnHour: Number(row.locked),
      failedPermanentlyLastDay: Number(row.failed),
      stuck: Number(row.stuck),
      gaveUpLastDay: Number(row.gave_up),
    };
  } catch (error) {
    if (QUEUE_UNREADABLE.has((error as { code?: string }).code ?? "")) return undefined;
    throw error;
  }
}

/** The runtime login normally has no grant on the migration table; that is reported, not fatal. */
export async function appliedMigrations(prisma: PrismaClient) {
  try {
    const rows = await prisma.$queryRaw<Array<{ name: string; failed: boolean }>>`
      SELECT migration_name AS name, finished_at IS NULL AS failed
      FROM _prisma_migrations WHERE rolled_back_at IS NULL`;
    return {
      appliedMigrations: rows.filter((row) => !row.failed).map((row) => row.name),
      failedMigrations: rows.filter((row) => row.failed).length,
    };
  } catch {
    return {};
  }
}

/** Where this build's migrations are, from the source tree or from either server bundle. */
export function migrationsDir(from: string | URL = import.meta.url): string {
  // dist/index.js sits one folder higher than src/telemetry and dist/cli.
  for (const up of ["../../../", "../../../../"]) {
    const dir = fileURLToPath(new URL(`${up}packages/db/prisma/migrations`, from));
    if (existsSync(dir)) return dir;
  }
  throw new Error("Migrations folder not found");
}

export function migrationsInImage(): string[] {
  return readdirSync(migrationsDir(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}
