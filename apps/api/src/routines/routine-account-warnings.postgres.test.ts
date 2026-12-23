import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EncryptedSecretStore,
  FakeSandboxProvider,
  McpOAuthBroker,
  serializeModelSecret,
} from "@rakazo/adapters";
import type { RoutineAccountWarning } from "@rakazo/contracts";
import { resolveEncryptionKey } from "@rakazo/core/node/secrets-guard";
import { runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { routineAccountWarnings } from "./routine-account-warnings.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const origin = "http://127.0.0.1:5173";

describe.skipIf(!databaseUrl)("routines that wait on a dropped account (PostgreSQL)", () => {
  const suffix = randomUUID().slice(0, 8);
  const email = `routine-accounts-${suffix}@example.test`;
  const secrets = new EncryptedSecretStore(resolveEncryptionKey(process.env));
  let dataDir: string;
  let handles: Awaited<ReturnType<typeof createApp>>;
  let cookie: string;
  let userId: string;
  let spaceId: string;
  let botId: string;
  let serverId: string;
  let secretId: string;
  const routineIds: Record<"first" | "second" | "paused" | "unused", string> = {
    first: "",
    second: "",
    paused: "",
    unused: "",
  };

  const call = async (procedure: string, json: unknown = {}) => {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin },
      body: JSON.stringify({ json }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).json;
  };
  const warnings = async (): Promise<RoutineAccountWarning[]> =>
    (await call("routines/accountWarnings")).warnings;
  const material = (value: unknown) =>
    secrets.put(
      JSON.stringify(value),
      {
        operationId: "test",
        traceId: "test",
        spaceId,
        userId,
        signal: new AbortController().signal,
      },
      { recordId: secretId },
    );
  const signIn = async (value: unknown) => {
    const stored = await material(value);
    await runAsSystem("fixture", () =>
      handles.prisma.secret.update({
        where: { id: secretId },
        data: { ciphertext: stored.ciphertext },
      }),
    );
  };

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-routine-accounts-"));
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      sandboxProvider: "docker",
      sandbox: new FakeSandboxProvider(),
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      signupAllowlist: "",
      webOrigin: origin,
      authUrl: origin,
    });
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email, password: "test-password-123", name: "Account tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = signup.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const bot = await call("bots/create", {
      name: "Reports",
      title: "Reports",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    botId = bot.id;
    for (const name of Object.keys(routineIds) as Array<keyof typeof routineIds>) {
      const routine = await call("routines/create", {
        botId,
        name,
        prompt: "Write the report",
        crons: ["0 9 * * *"],
        timezone: "UTC",
        active: name !== "paused",
        notify: false,
      });
      routineIds[name] = routine.id;
    }
    await runAsSystem("fixture", async () => {
      const row = await handles.prisma.bot.findUniqueOrThrow({
        where: { id: botId },
        include: { thread: true },
      });
      userId = row.userId;
      spaceId = row.spaceId;
      secretId = `routine-accounts-secret-${suffix}`;
      const stored = await material({ oauth: {} });
      await handles.prisma.secret.create({
        data: { id: secretId, userId, spaceId, kind: "mcp", ciphertext: stored.ciphertext },
      });
      const server = await handles.prisma.mcpServer.create({
        data: {
          spaceId,
          userId,
          slug: "tracker",
          name: "Tracker",
          transport: "streamable_http",
          endpoint: "https://tracker.example.test/mcp",
          allBots: true,
          secretId,
        },
      });
      serverId = server.id;
      // Both active routines and the paused one have called the app; "unused" never has.
      for (const name of ["first", "second", "paused"] as const) {
        const task = await handles.prisma.task.create({
          data: { spaceId, userId, botId, threadId: row.thread!.id, prompt: "p", status: "done" },
        });
        const run = await handles.prisma.run.create({
          data: {
            spaceId,
            userId,
            botId,
            threadId: row.thread!.id,
            taskId: task.id,
            routineId: routineIds[name],
            status: "completed",
            trigger: "routine",
          },
        });
        await handles.prisma.externalEffect.create({
          data: {
            spaceId,
            runId: run.id,
            kind: "mcp__tracker__list_issues",
            idempotencyKey: `${run.id}:1`,
            status: "succeeded",
            request: {},
          },
        });
      }
    });
  });

  afterAll(async () => {
    if (handles) {
      await runAsSystem("fixture", () => handles.prisma.user.deleteMany({ where: { email } }));
      await handles.stop();
    }
    await secrets.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("names the app once, with only the active routines that have used it", async () => {
    expect(await warnings()).toEqual([
      {
        kind: "app",
        accountId: serverId,
        name: "Tracker",
        canRepair: true,
        routineIds: expect.arrayContaining([routineIds.first, routineIds.second]),
      },
    ]);
    expect((await warnings())[0]!.routineIds).toHaveLength(2);
  });

  it("says nothing to a member who has no part in it", async () => {
    const other = { spaceId, userId: `someone-else-${suffix}` };
    const found = await runAsTenant(other, () =>
      routineAccountWarnings(
        {
          prisma: handles.prisma,
          secrets,
          mcpOAuth: new McpOAuthBroker(handles.prisma, secrets),
          defaults: {},
        },
        { ...other, email: "other@example.test", isDeploymentOwner: false },
      ),
    );
    expect(found).toEqual([]);
  });

  it("goes away once the app is signed in again", async () => {
    await signIn({ oauth: { tokens: { access_token: "fake", token_type: "bearer" } } });
    expect(await warnings()).toEqual([]);
    await signIn({ oauth: {} });
  });

  it("shows an organization's shared app to its members, and only admins may repair it", async () => {
    await signIn({ oauth: { tokens: { access_token: "fake", token_type: "bearer" } } });
    const sharedId = `routine-accounts-shared-${suffix}`;
    const { organizationId } = await runAsSystem("fixture", async () => {
      const space = await handles.prisma.space.findUniqueOrThrow({ where: { id: spaceId } });
      const stored = await secrets.put(
        JSON.stringify({ oauth: {} }),
        {
          operationId: "test",
          traceId: "test",
          spaceId,
          userId,
          signal: new AbortController().signal,
        },
        { recordId: `${sharedId}-secret` },
      );
      await handles.prisma.secret.create({
        data: {
          id: `${sharedId}-secret`,
          organizationId: space.organizationId,
          kind: "mcp",
          ciphertext: stored.ciphertext,
        },
      });
      await handles.prisma.mcpServer.create({
        data: {
          id: sharedId,
          organizationId: space.organizationId,
          slug: "orders",
          name: "Orders",
          transport: "streamable_http",
          endpoint: "https://orders.example.test/mcp",
          allBots: true,
          secretId: `${sharedId}-secret`,
        },
      });
      await handles.prisma.routine.update({
        where: { id: routineIds.unused },
        data: {
          watch: { kind: "mcp", mcpEvent: { serverId: sharedId, name: "order" }, everyMinutes: 15 },
        },
      });
      return space;
    });
    const expected = { accountId: sharedId, routineIds: [routineIds.unused] };
    expect(await warnings()).toMatchObject([{ ...expected, canRepair: true }]);
    await runAsSystem("fixture", () =>
      handles.prisma.member.updateMany({
        where: { organizationId, userId },
        data: { role: "member" },
      }),
    );
    expect(await warnings()).toMatchObject([{ ...expected, canRepair: false }]);
    await runAsSystem("fixture", () =>
      handles.prisma.mcpServer.delete({ where: { id: sharedId } }),
    );
  });

  it("warns about a routine's own model, and about its bot's only while no backup can start", async () => {
    await signIn({ oauth: { tokens: { access_token: "fake", token_type: "bearer" } } });
    const credentialId = `routine-accounts-model-${suffix}`;
    await runAsSystem("fixture", async () => {
      const stored = await secrets.put(
        serializeModelSecret({ kind: "oauth", reconnectRequired: true }),
        {
          operationId: "test",
          traceId: "test",
          spaceId,
          userId,
          signal: new AbortController().signal,
        },
        { recordId: `${credentialId}-secret` },
      );
      await handles.prisma.secret.create({
        data: {
          id: `${credentialId}-secret`,
          userId,
          kind: "model",
          ciphertext: stored.ciphertext,
        },
      });
      await handles.prisma.userModelCredential.create({
        data: {
          id: credentialId,
          userId,
          provider: "anthropic",
          label: "Claude",
          secretId: `${credentialId}-secret`,
        },
      });
      await handles.prisma.routine.update({
        where: { id: routineIds.first },
        data: { modelProvider: "anthropic", modelId: "claude-test" },
      });
      await handles.prisma.bot.update({
        where: { id: botId },
        data: { modelProvider: "anthropic", modelId: "claude-test" },
      });
    });
    const [model] = await warnings();
    expect(model).toMatchObject({
      kind: "model",
      accountId: credentialId,
      name: "Claude",
      provider: "anthropic",
      canRepair: true,
    });
    expect(model!.routineIds).toHaveLength(3);

    // With a backup that can start, only the routine that keeps its own model still waits.
    await runAsSystem("fixture", async () => {
      const backupId = `routine-accounts-backup-${suffix}`;
      const stored = await secrets.put(
        serializeModelSecret({ kind: "api_key", key: "fake-backup-key" }),
        {
          operationId: "test",
          traceId: "test",
          spaceId,
          userId,
          signal: new AbortController().signal,
        },
        { recordId: `${backupId}-secret` },
      );
      await handles.prisma.secret.create({
        data: { id: `${backupId}-secret`, userId, kind: "model", ciphertext: stored.ciphertext },
      });
      await handles.prisma.userModelCredential.create({
        data: {
          id: backupId,
          userId,
          provider: "openai",
          label: "OpenAI",
          secretId: `${backupId}-secret`,
        },
      });
      await handles.prisma.userModelRoleChoice.createMany({
        data: [
          { position: 0, provider: "anthropic", modelId: "claude-test", credentialId },
          { position: 1, provider: "openai", modelId: "gpt-test", credentialId: backupId },
        ].map((choice) => ({ userId, role: "main", ...choice })),
      });
    });
    expect((await warnings())[0]?.routineIds).toEqual([routineIds.first]);
  });
});
