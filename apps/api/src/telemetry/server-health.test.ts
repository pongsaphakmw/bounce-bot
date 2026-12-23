import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { loadEnv } from "../env.js";
import { migrationsDir } from "./health-checks.js";
import type { ServerHealthDeps } from "./server-health.js";
import { runServerChecks, serverProblems } from "./server-health.js";

const broken = async () => true;
const fine = async () => false;

describe("server checks", () => {
  it("names each broken thing once", async () => {
    await expect(
      runServerChecks({ model: broken, computers: fine, jobs: broken, migrations: fine }),
    ).resolves.toEqual(["model", "jobs"]);
  });

  it("leaves out a check that fails or takes too long", async () => {
    await expect(
      runServerChecks(
        {
          model: async () => {
            throw new Error("database unavailable");
          },
          computers: () => new Promise<boolean>(() => undefined),
          jobs: broken,
          migrations: fine,
        },
        20,
      ),
    ).resolves.toEqual(["jobs"]);
  });
});

describe("bot computers", () => {
  const source = {
    DATABASE_URL: "postgres://rakazo:rakazo@127.0.0.1:5433/rakazo",
    NODE_ENV: "production",
    BETTER_AUTH_SECRET: "prod-auth-secret-with-enough-length",
    ENCRYPTION_KEY: "prod-encryption-key-with-enough-length",
    SCREEN_PROXY_SECRET: "prod-screen-proxy-secret-with-enough-length",
  };

  function check(extra: Record<string, string>, saved: object | null = null) {
    const env = loadEnv({ ...source, ...extra });
    return serverProblems({
      prisma: {
        deploymentSettings: { findUnique: async () => saved },
        $queryRaw: async () => {
          throw new Error("permission denied");
        },
      } as unknown as ServerHealthDeps["prisma"],
      env: { ...env, agentRuntime: "scripted" },
    });
  }

  it("reports computers the environment cannot run", async () => {
    // Docker is the default, and production cannot run it without the supervisor token.
    await expect(check({})).resolves.toEqual(["computers"]);
    await expect(
      check({ SANDBOX_SUPERVISOR_TOKEN: "real-supervisor-token-with-enough-length" }),
    ).resolves.toEqual([]);
  });

  it("says nothing when computers were turned off or an admin chose another place", async () => {
    await expect(check({ SANDBOX_PROVIDER: "none" })).resolves.toEqual([]);
    await expect(check({ SANDBOX_PROVIDER: "" })).resolves.toEqual([]);
    await expect(
      check({}, { computerProvider: "e2b", computerProviderCipher: "sealed" }),
    ).resolves.toEqual([]);
  });
});

it("finds the migrations from the source tree and from both server bundles", () => {
  const api = new URL("../../", import.meta.url);
  for (const from of ["src/telemetry/health-checks.ts", "dist/index.js", "dist/cli/x.js"]) {
    const url = pathToFileURL(new URL(from, api).pathname);
    expect(existsSync(migrationsDir(url)), from).toBe(true);
  }
});
