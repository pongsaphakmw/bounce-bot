// `docker compose exec api node dist/cli/diagnostics.js`: a redacted report for a support issue.

import { contentKeyProviderFromEnv, unwrapEnvFromKeyManager } from "@rakazo/adapters";
import { normalizeRunError } from "@rakazo/core";
import type { Pool, PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { AppEnv } from "../env.js";
import { loadEnv } from "../env.js";
import type { DiagnosticsInput } from "../telemetry/diagnostics.js";
import { renderDiagnostics } from "../telemetry/diagnostics.js";
import {
  appliedMigrations,
  jobQueueHealth,
  migrationsInImage,
} from "../telemetry/health-checks.js";

const RECENT_RUNS = 10;
const GROUPED_FAILURES = 5000;
const DAY_MS = 24 * 60 * 60_000;
const serverFields = {
  id: true,
  spaceId: true,
  userId: true,
  organizationId: true,
  transport: true,
  enabled: true,
  allSpaces: true,
  availableIn: { select: { spaceId: true } },
  healthStatus: true,
  healthMessage: true,
  healthToolCount: true,
  healthCheckedAt: true,
} as const;

// Raw errors can carry connection strings or paths, so only the error's class is printed.
try {
  process.stdout.write(await report());
} catch (error) {
  const kind = error instanceof Error && /^\w+$/.test(error.name) ? error.name : "Error";
  process.stderr.write(`Diagnostics failed (${kind}). Run it in the api service.\n`);
  process.exitCode = 1;
}

async function report(): Promise<string> {
  await unwrapEnvFromKeyManager();
  const env = loadEnv();
  const { prisma, pool } = createDb(env.databaseUrl, { keyProvider: contentKeyProviderFromEnv() });
  try {
    return renderDiagnostics(
      await runAsSystem("diagnostics report", () => collect(env, prisma, pool)),
    );
  } finally {
    await bestEffort("disconnect database client", prisma.$disconnect());
    await bestEffort("close database pool", pool.end());
  }
}

async function collect(env: AppEnv, prisma: PrismaClient, pool: Pool): Promise<DiagnosticsInput> {
  const base = {
    env: {
      gitSha: env.gitSha,
      nodeEnv: env.nodeEnv,
      agentRuntime: env.agentRuntime,
      sandboxProvider: env.sandboxProvider,
      cloudAgentProvider: env.cloudAgentProvider,
      deploymentModelConfigured: env.deploymentModelConfigured,
      contentEncryption: env.contentEncryption,
      wakeupDriver: env.wakeupDriver,
      mcpStdioEnabled: env.mcpStdioEnabled,
      mcpStdioAllowedCommands: env.mcpStdioAllowedCommands,
      mcpAllowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
      deploymentLabs: env.deploymentLabs,
      userDevicesEnabled: env.userDevicesEnabled,
      phoneCallsEnabled: env.phoneCallsEnabled,
      secretStore: process.env.SECRET_STORE?.trim() || "encrypted",
    },
    nodeVersion: process.version,
    bots: [],
    assignments: [],
    unassignedServers: [],
    runs: [],
    failedRunsLastDay: 0,
    runFailures: [],
  };
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    return { ...base, database: { reachable: false } };
  }
  const failedSince = { status: "failed", updatedAt: { gte: new Date(Date.now() - DAY_MS) } };
  const [bots, assignments, unassigned, runs, migrations, jobQueue, failedRunsLastDay, failed] =
    await Promise.all([
      prisma.bot.findMany({ select: { id: true, spaceId: true, userId: true, archivedAt: true } }),
      prisma.botMcpServer.findMany({
        select: { botId: true, spaceId: true, userId: true, server: { select: serverFields } },
        orderBy: { createdAt: "asc" },
      }),
      prisma.mcpServer.findMany({ where: { assignments: { none: {} } }, select: serverFields }),
      prisma.run.findMany({
        select: { id: true, botId: true, status: true, trigger: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take: RECENT_RUNS,
      }),
      appliedMigrations(prisma),
      jobQueueHealth(pool),
      prisma.run.count({ where: failedSince }),
      prisma.run.findMany({
        where: failedSince,
        select: { error: true },
        orderBy: { updatedAt: "desc" },
        take: GROUPED_FAILURES,
      }),
    ]);
  const flatten = <T extends { availableIn: { spaceId: string }[] }>(server: T) => ({
    ...server,
    availableIn: server.availableIn.map((space) => space.spaceId),
  });
  return {
    ...base,
    database: {
      reachable: true,
      migrationsInImage: migrationsInImage(),
      ...migrations,
    },
    bots: bots.map(({ archivedAt, ...bot }) => ({ ...bot, archived: archivedAt !== null })),
    assignments: assignments.map((row) => ({ ...row, server: flatten(row.server) })),
    unassignedServers: unassigned.map(flatten),
    runs,
    jobQueue,
    failedRunsLastDay,
    runFailures: failed.map(({ error }) => {
      if (!error) return {};
      const { kind, status } = normalizeRunError(error);
      return { ...(kind ? { kind } : {}), ...(status !== undefined ? { status } : {}) };
    }),
  };
}
