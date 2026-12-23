import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  EncryptedSecretStore,
  GraphileJobPublisher,
  GraphileJobWorkerHost,
} from "@rakazo/adapters";
import type { Actor, ServerProblem } from "@rakazo/contracts";
import { asSystem, createDb, createPool, DEFERRED_MIGRATION_MARKER } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { DeploymentModelSettingsDeps } from "../models/deployment-model-settings.js";
import { updateDeploymentModelSettings } from "../models/deployment-model-settings.js";
import { migrationsDir, migrationsInImage } from "./health-checks.js";
import { serverProblems } from "./server-health.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

describe.skipIf(!databaseUrl)("what is broken on this server", () => {
  const encryptionKey = "offline-server-health-encryption-key";
  const adminEmail = `health-admin-${randomUUID()}@example.test`;
  let handles: Awaited<ReturnType<typeof createApp>>;
  let dataDir = "";
  let admin: { cookie: string; actor: Actor };
  let memberCookie = "";

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-health-"));
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      encryptionKey,
      // The product's runtime with nothing connected. No run starts, so no model is asked.
      agentRuntime: "pi",
      deploymentModelConfigured: false,
      sandboxProvider: "fake",
      wakeupDriver: "graphile",
      signupsEnabled: "true",
      adminEmails: [adminEmail],
    });
    const cookie = await signup(adminEmail);
    await asSystem(handles.prisma).user.update({
      where: { email: adminEmail },
      data: { emailVerified: true },
    });
    const { json } = (await (await call(cookie, "me")).json()) as {
      json: { userId: string; spaceId: string };
    };
    admin = {
      cookie,
      actor: { ...json, email: adminEmail, isDeploymentOwner: false },
    };
    memberCookie = await signup(`health-member-${randomUUID()}@example.test`);
  });

  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  async function signup(email: string) {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({ email, password: "password12", name: "Health" }),
    });
    expect(response.status).toBeLessThan(400);
    return response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
  }

  function call(cookie: string, procedure: string) {
    return handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({ json: {} }),
    });
  }

  async function shown(): Promise<ServerProblem[]> {
    const response = await call(admin.cookie, "serverHealth");
    expect(response.status).toBe(200);
    return ((await response.json()) as { json: ServerProblem[] }).json;
  }

  it("refuses anyone but a server admin", async () => {
    expect((await call(memberCookie, "serverHealth")).status).toBe(403);
  });

  it("shows a missing model until the admin or a member connects one", async () => {
    expect(await shown()).toEqual(["model"]);

    const deps: DeploymentModelSettingsDeps = {
      prisma: handles.prisma,
      secrets: new EncryptedSecretStore(encryptionKey),
      jobs: {} as DeploymentModelSettingsDeps["jobs"],
      modelConnectionCheck: async () => undefined,
      modelConnectionFetch: async () => {
        throw new Error("No network in this test");
      },
      env: { adminEmails: [adminEmail], mcpAllowPrivateEndpoint: false },
    };
    await updateDeploymentModelSettings(deps, admin.actor, {
      provider: "anthropic",
      modelId: "claude-sonnet-5",
      apiKey: "fake-admin-key",
    });
    expect(await shown()).toEqual([]);
    await updateDeploymentModelSettings(deps, admin.actor, { provider: null });
    expect(await shown()).toEqual(["model"]);

    // Someone else's own connection counts too, past row-level security.
    const prisma = asSystem(handles.prisma);
    const owner = await prisma.user.findFirstOrThrow({ where: { email: { not: adminEmail } } });
    const credential = await prisma.userModelCredential.create({
      data: { userId: owner.id, provider: "anthropic", label: "Own", secretId: "unused" },
    });
    expect(await shown()).toEqual([]);
    await prisma.userModelCredential.delete({ where: { id: credential.id } });
  });

  it("shows jobs that no worker picks up, or that gave up", async () => {
    const db = createDb(databaseUrl!);
    const publisher = new GraphileJobPublisher(db.pool);
    const host = new GraphileJobWorkerHost(db.pool, { concurrency: 1, pollInterval: 25 });
    const jobs = async () => (await shown()).includes("jobs");
    const key = `health-${randomUUID()}`;
    const overdue = () =>
      publisher.enqueue({
        name: "run.continue",
        payload: { runId: key },
        replaceKey: key,
        availableAt: new Date(Date.now() - 20 * 60_000),
        maxAttempts: 1,
      });
    try {
      expect(await jobs()).toBe(false);
      await overdue();
      expect(await jobs()).toBe(true);
      await publisher.cancel(key);
      expect(await jobs()).toBe(false);

      await overdue();
      await host.start({
        "run.continue": async () => {
          throw new Error("fixture failure");
        },
      });
      await expect
        .poll(async () => {
          const { rows } = await db.pool.query(
            "select 1 from graphile_worker._private_jobs where key = $1 and attempts >= max_attempts and locked_at is null",
            [key],
          );
          return rows.length;
        })
        .toBe(1);
      expect(await jobs()).toBe(true);
      await publisher.cancel(key);
      expect(await jobs()).toBe(false);
    } finally {
      await host.stop();
      await publisher.close();
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("does not call a job stuck while it waits behind another in its queue", async () => {
    const owner = createPool(process.env.DATABASE_MIGRATION_URL!);
    const key = `health-${randomUUID()}`;
    try {
      await owner.query(
        `select graphile_worker.add_job('health_fixture', '{}'::json, queue_name => $1,
           run_at => now() - interval '20 minutes', job_key => $1)`,
        [key],
      );
      expect(await shown()).toContain("jobs");
      await owner.query(
        "update graphile_worker._private_job_queues set locked_at = now(), locked_by = 'w' where queue_name = $1",
        [key],
      );
      expect(await shown()).not.toContain("jobs");
    } finally {
      await owner.query("select graphile_worker.remove_job($1)", [key]);
      await owner.end();
    }
  });

  it("shows a missing migration to a login that can read them", async () => {
    // The app's own login usually cannot, so this check then says nothing.
    const db = createDb(process.env.DATABASE_MIGRATION_URL!);
    const owner = asSystem(db.prisma);
    const check = () =>
      serverProblems({
        prisma: db.prisma,
        env: { agentRuntime: "scripted", sandboxProvider: "fake" },
      });
    const sql = (name: string) =>
      readFileSync(path.join(migrationsDir(), name, "migration.sql"), "utf8");
    const rollBack = (name: string, at: Date | null) =>
      owner.$executeRaw`UPDATE _prisma_migrations SET rolled_back_at = ${at} WHERE migration_name = ${name}`;
    const names = migrationsInImage();
    const needed = names.findLast((name) => !sql(name).startsWith(DEFERRED_MIGRATION_MARKER))!;
    const deferred = names.findLast((name) => sql(name).startsWith(DEFERRED_MIGRATION_MARKER))!;
    try {
      expect(await check()).toEqual([]);
      await rollBack(deferred, new Date());
      expect(await check()).toEqual([]);
      await rollBack(needed, new Date());
      expect(await check()).toEqual(["migrations"]);
    } finally {
      await rollBack(needed, null);
      await rollBack(deferred, null);
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });
});
