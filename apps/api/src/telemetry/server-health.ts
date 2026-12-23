// What is broken on this server, from what the server already knows: no model is asked and no
// outside service is called.

import { readFileSync } from "node:fs";
import path from "node:path";
import { adminDeploymentModel } from "@rakazo/adapters";
import type { ServerProblem } from "@rakazo/contracts";
import { deadlineSignal, withAbort } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { DEFERRED_MIGRATION_MARKER, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { effectiveSandboxProvider } from "../computers/computer-provider-config.js";
import {
  appliedMigrations,
  jobQueueHealth,
  migrationsDir,
  migrationsInImage,
} from "./health-checks.js";

export type ServerHealthDeps = {
  prisma: PrismaClient;
  env: {
    agentRuntime?: string;
    deploymentModelConfigured?: boolean;
    sandboxProvider: string;
    computersMisconfigured?: boolean;
  };
};

const CHECK_TIMEOUT_MS = 2_000;

/** True when broken. A check that cannot tell, because it failed or was slow, reports nothing. */
export async function runServerChecks(
  checks: Record<ServerProblem, () => Promise<boolean>>,
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<ServerProblem[]> {
  const found = await Promise.all(
    (Object.keys(checks) as ServerProblem[]).map(async (problem) => {
      try {
        return (await withAbort(checks[problem](), deadlineSignal(timeoutMs))) ? problem : [];
      } catch (error) {
        getLogger().warn("server_health.check_failed", { check: problem, error });
        return [];
      }
    }),
  );
  return found.flat();
}

export function serverProblems(deps: ServerHealthDeps): Promise<ServerProblem[]> {
  return runAsSystem("check what is broken on this server", () =>
    runServerChecks({
      model: () => noModelAnywhere(deps),
      computers: () => computersCannotStart(deps),
      jobs: () => jobsNotRunning(deps),
      migrations: () => migrationsMissing(deps),
    }),
  );
}

/** Neither the server nor any member has a model connected. */
async function noModelAnywhere({ prisma, env }: ServerHealthDeps): Promise<boolean> {
  if (env.agentRuntime === "scripted" || env.deploymentModelConfigured) return false;
  const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
  if (adminDeploymentModel(settings)) return false;
  const [own, shared] = await Promise.all([
    prisma.userModelCredential.count(),
    prisma.organizationModelConnection.count(),
  ]);
  return own + shared === 0;
}

/** Computers were asked for, the environment cannot run them and no admin chose another place. */
async function computersCannotStart({ prisma, env }: ServerHealthDeps): Promise<boolean> {
  if (!env.computersMisconfigured) return false;
  const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
  return effectiveSandboxProvider(settings, env.sandboxProvider) === "none";
}

/** Without a job queue, as when jobs stay in memory, the read fails and nothing is reported. */
async function jobsNotRunning({ prisma }: ServerHealthDeps): Promise<boolean> {
  const queue = await jobQueueHealth({
    query: async (sql) => ({ rows: await prisma.$queryRawUnsafe<unknown[]>(sql) }),
  });
  return Boolean(queue && (queue.stuck || queue.gaveUpLastDay));
}

async function migrationsMissing({ prisma }: ServerHealthDeps): Promise<boolean> {
  const { appliedMigrations: applied, failedMigrations } = await appliedMigrations(prisma);
  if (!applied) return false;
  if (failedMigrations) return true;
  const done = new Set(applied);
  const dir = migrationsDir();
  // A deferred migration is held back for a release on purpose.
  return migrationsInImage().some(
    (name) =>
      !done.has(name) &&
      !readFileSync(path.join(dir, name, "migration.sql"), "utf8").startsWith(
        DEFERRED_MIGRATION_MARKER,
      ),
  );
}
