import type { SecretStore, WebProvider } from "@rakazo/adapter-kit";
import { ConnectableSearchProviderIdSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { getUserSearchProviderChoices, listUserSearchCredentials } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { MemberWebChoice } from "./web-provider-factory.js";
import {
  createMemberWebProvider,
  resolveWebProviderKind,
  webProviderLabel,
} from "./web-provider-factory.js";

export function serializeSearchSecret(secret: { apiKey: string }): string {
  return JSON.stringify({ apiKey: secret.apiKey });
}

export function parseSearchSecret(plaintext: string): { apiKey: string } | null {
  const trimmed = plaintext.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as { apiKey?: unknown } | null;
    if (parsed && typeof parsed === "object" && typeof parsed.apiKey === "string") {
      const apiKey = parsed.apiKey.trim();
      return apiKey ? { apiKey } : null;
    }
  } catch {
    // Legacy or raw key string fallback.
  }
  return { apiKey: trimmed };
}

type SearchProviderResolveDeps = {
  prisma?: Partial<
    Pick<PrismaClient, "userSearchProviderChoice" | "userSearchCredential" | "secret">
  >;
  secretStore?: Pick<SecretStore, "load">;
};

export async function resolveUserWebProvider(
  deps: SearchProviderResolveDeps,
  userId: string,
  fallbackProvider: WebProvider,
  options?: Parameters<typeof createMemberWebProvider>[1],
): Promise<{ provider: WebProvider; redact: string[] }> {
  if (
    !userId ||
    !deps.prisma?.userSearchProviderChoice ||
    !deps.prisma?.userSearchCredential ||
    !deps.prisma?.secret ||
    !deps.secretStore
  ) {
    return { provider: fallbackProvider, redact: [] };
  }

  const choices = await deps.prisma.userSearchProviderChoice.findMany({
    where: { userId },
    orderBy: { position: "asc" },
  });
  if (choices.length === 0) {
    return { provider: fallbackProvider, redact: [] };
  }

  const credentials = await deps.prisma.userSearchCredential.findMany({
    where: { userId },
  });
  const credentialByProvider = new Map(credentials.map((entry) => [entry.provider, entry]));
  const secretIds = [...new Set(credentials.map((entry) => entry.secretId).filter(Boolean))];
  const secrets =
    secretIds.length > 0
      ? await deps.prisma.secret.findMany({
          where: { id: { in: secretIds }, userId, spaceId: null },
          select: { id: true, ciphertext: true },
        })
      : [];
  const secretById = new Map(secrets.map((entry) => [entry.id, entry]));

  const chosen: MemberWebChoice[] = [];
  const redact: string[] = [];

  for (const choice of choices) {
    if (choice.provider === "keyless-http") {
      chosen.push({ kind: "keyless-http" });
      continue;
    }
    const cred = credentialByProvider.get(choice.provider);
    if (!cred) {
      getLogger().warn("Skipping search provider without saved credentials", {
        provider: choice.provider,
        userId,
      });
      continue;
    }
    const secret = secretById.get(cred.secretId);
    if (!secret) {
      getLogger().warn("Skipping search provider without saved secret", {
        provider: choice.provider,
        userId,
      });
      continue;
    }
    try {
      const plaintext = await deps.secretStore.load(secret.ciphertext, secret.id);
      const parsed = parseSearchSecret(plaintext);
      if (!parsed) continue;
      redact.push(parsed.apiKey);
      const kind = ConnectableSearchProviderIdSchema.safeParse(choice.provider);
      if (kind.success)
        chosen.push({
          kind: kind.data,
          apiKey: parsed.apiKey,
          baseUrl: cred.baseUrl ?? undefined,
          engine: cred.engine ?? undefined,
        });
    } catch (error) {
      getLogger().warn("Failed to load user search provider credential", {
        provider: choice.provider,
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const [first, ...rest] = chosen;
  if (!first) return { provider: fallbackProvider, redact };
  return { provider: createMemberWebProvider([first, ...rest], options), redact };
}

/** A user's saved search settings by provider name, without keys, endpoints or engines. */
export async function describeUserWebSearch(
  prisma: Pick<PrismaClient, "userSearchProviderChoice" | "userSearchCredential">,
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const [choices, credentials] = await Promise.all([
    getUserSearchProviderChoices(prisma, userId),
    listUserSearchCredentials(prisma, userId),
  ]);
  const connected = new Set(credentials.map((entry) => entry.provider));
  const chosen = [...(choices.primary ? [choices.primary] : []), ...choices.fallbacks];
  const usable = chosen.filter((kind) => kind === "keyless-http" || connected.has(kind));
  return {
    source: usable.length > 0 ? "account settings" : "server default",
    order: (usable.length > 0 ? usable : resolveWebProviderKind(env).split(",")).map(
      webProviderLabel,
    ),
    connected: [...connected].map(webProviderLabel),
  };
}
