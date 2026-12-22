import { ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { resolveWebProviderKind, serializeSearchSecret } from "@rakazo/adapters";
import type { SearchProviderChoiceId, SearchProviderSettingsView } from "@rakazo/contracts";
import { SEARCH_PROVIDER_CHOICE_IDS } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  deleteUnreferencedCredentialSecret,
  getUserSearchProviderChoices,
  listUserSearchCredentials,
  Prisma,
  withTransactionRetry,
  writeUserSearchProviderChoices,
} from "@rakazo/db";
import type { RouterContext } from "./context.js";

function secretStoreOutage(error: unknown): unknown {
  return error instanceof SecretStoreUnavailableError
    ? new ClientError("SERVICE_UNAVAILABLE", "Service Unavailable", undefined, { cause: error })
    : error;
}

function normalizeOptionalUrl(raw?: string): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ClientError("BAD_REQUEST", "Base URL must be a valid http or https URL.");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  ) {
    throw new ClientError("BAD_REQUEST", "Base URL must be a valid http or https URL.");
  }
  return trimmed.replace(/\/+$/, "");
}

function normalizeOptionalEngine(raw?: string): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  if (trimmed.length > 64) {
    throw new ClientError("BAD_REQUEST", "Search engine name is too long.");
  }
  return trimmed;
}

const VALID_CHOICE_SET = new Set<string>(SEARCH_PROVIDER_CHOICE_IDS);

function asChoiceId(value: string | null): SearchProviderChoiceId | null {
  return value && VALID_CHOICE_SET.has(value) ? (value as SearchProviderChoiceId) : null;
}

async function readSearchProviderView(
  prisma: Pick<PrismaClient, "userSearchCredential" | "userSearchProviderChoice">,
  userId: string,
): Promise<SearchProviderSettingsView> {
  const [credentials, savedChoices] = await Promise.all([
    listUserSearchCredentials(prisma, userId),
    getUserSearchProviderChoices(prisma, userId),
  ]);
  const connectedSet = new Set(credentials.map((entry) => entry.provider));
  const isUsableChoice = (provider: string | null): provider is SearchProviderChoiceId => {
    const id = asChoiceId(provider);
    if (!id) return false;
    return id === "keyless-http" || connectedSet.has(id);
  };
  const ordered = [
    ...(savedChoices.primary ? [savedChoices.primary] : []),
    ...savedChoices.fallbacks,
  ].filter(isUsableChoice);

  return {
    primary: ordered[0] ?? null,
    fallbacks: ordered.slice(1),
    deploymentDefault: resolveWebProviderKind(),
    connections: credentials.map((entry) => ({
      id: entry.id,
      provider: entry.provider as SearchProviderSettingsView["connections"][number]["provider"],
      baseUrl: entry.baseUrl,
      engine: entry.engine,
      updatedAt: entry.updatedAt.toISOString(),
    })),
  };
}

export function searchProvidersRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    searchProviders: {
      get: authed.searchProviders.get.handler(async ({ context }) =>
        readSearchProviderView(deps.prisma, context.actor.userId),
      ),

      connect: authed.searchProviders.connect.handler(async ({ context, input }) => {
        const { actor } = context;
        const baseUrl =
          input.provider === "brave" || input.provider === "firecrawl"
            ? normalizeOptionalUrl(input.baseUrl)
            : null;
        const engine = input.provider === "serpapi" ? normalizeOptionalEngine(input.engine) : null;
        const apiKey = input.apiKey?.trim() || "";

        const existing = await deps.prisma.userSearchCredential.findUnique({
          where: { userId_provider: { userId: actor.userId, provider: input.provider } },
        });
        if (!existing && !apiKey) {
          throw new ORPCError("BAD_REQUEST", { message: "API key is required." });
        }

        let stored: Awaited<ReturnType<typeof deps.secrets.put>> | null = null;
        if (apiKey) {
          try {
            stored = await deps.secrets.put(serializeSearchSecret({ apiKey }), {
              operationId: "search-cred",
              traceId: "search-cred",
              spaceId: actor.spaceId,
              userId: actor.userId,
              signal: context.signal ?? new AbortController().signal,
            });
          } catch (error) {
            throw secretStoreOutage(error);
          }
        }

        return withTransactionRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              const current = await tx.userSearchCredential.findUnique({
                where: { userId_provider: { userId: actor.userId, provider: input.provider } },
              });
              if (!current && !stored) {
                throw new ORPCError("BAD_REQUEST", { message: "API key is required." });
              }
              if (stored) {
                await tx.secret.create({
                  data: {
                    id: stored.id,
                    userId: actor.userId,
                    spaceId: null,
                    kind: "search",
                    ciphertext: stored.ciphertext,
                  },
                });
              }
              const saved = current
                ? await tx.userSearchCredential.update({
                    where: { id: current.id },
                    data: {
                      ...(stored ? { secretId: stored.id } : {}),
                      baseUrl,
                      engine,
                    },
                  })
                : await tx.userSearchCredential.create({
                    data: {
                      userId: actor.userId,
                      provider: input.provider,
                      secretId: stored!.id,
                      baseUrl,
                      engine,
                    },
                  });
              if (current && stored) {
                await deleteUnreferencedCredentialSecret(tx, {
                  credentialKind: "search",
                  credentialId: saved.id,
                  secretId: current.secretId,
                });
              }
              // Only a user's first search connection picks itself. After that, an empty choice
              // means they chose the deployment default, so connecting or editing keeps it.
              if (!current) {
                const credentialCount = await tx.userSearchCredential.count({
                  where: { userId: actor.userId },
                });
                const choiceCount = await tx.userSearchProviderChoice.count({
                  where: { userId: actor.userId },
                });
                if (credentialCount === 1 && choiceCount === 0) {
                  await writeUserSearchProviderChoices(tx, actor.userId, [input.provider]);
                }
              }
              return readSearchProviderView(tx, actor.userId);
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
      }),

      disconnect: authed.searchProviders.disconnect.handler(async ({ context, input }) => {
        const { actor } = context;
        return withTransactionRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              const existing = await tx.userSearchCredential.findUnique({
                where: { userId_provider: { userId: actor.userId, provider: input.provider } },
              });
              if (existing) {
                await tx.userSearchCredential.delete({ where: { id: existing.id } });
                await deleteUnreferencedCredentialSecret(tx, {
                  credentialKind: "search",
                  credentialId: existing.id,
                  secretId: existing.secretId,
                });
              }
              const current = await tx.userSearchProviderChoice.findMany({
                where: { userId: actor.userId },
                orderBy: { position: "asc" },
              });
              const remaining = current
                .map((row) => row.provider)
                .filter((provider) => provider !== input.provider);
              await writeUserSearchProviderChoices(tx, actor.userId, remaining);
              return readSearchProviderView(tx, actor.userId);
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
      }),

      setChoices: authed.searchProviders.setChoices.handler(async ({ context, input }) => {
        const { actor } = context;
        const seen = new Set<SearchProviderChoiceId>();
        const ordered: SearchProviderChoiceId[] = [];
        if (input.primary !== null) {
          for (const provider of [input.primary, ...input.fallbacks]) {
            if (seen.has(provider)) continue;
            seen.add(provider);
            ordered.push(provider);
          }
        }

        return withTransactionRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              const needed = ordered.filter((provider) => provider !== "keyless-http");
              if (needed.length > 0) {
                const creds = await tx.userSearchCredential.findMany({
                  where: { userId: actor.userId, provider: { in: needed } },
                  select: { provider: true },
                });
                const connected = new Set(creds.map((entry) => entry.provider));
                const missing = needed.find((provider) => !connected.has(provider));
                if (missing) {
                  throw new ORPCError("BAD_REQUEST", {
                    message: "Connect this search provider before selecting it.",
                  });
                }
              }
              await writeUserSearchProviderChoices(tx, actor.userId, ordered);
              return readSearchProviderView(tx, actor.userId);
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
      }),
    },
  };
}
