import { createHash } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { ModelCatalogEntry } from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import { parseModelSecret } from "../models/model-secret.js";
import { LiveCatalogCache, liveModelCatalogEnabled } from "../runtime/pi/models/pi-live-cache.js";
import type { CatalogReads, CatalogSpaceAuth } from "../runtime/pi/models/pi-live-catalog.js";
import { readOnce } from "../runtime/pi/models/pi-live-catalog.js";
import { decisionHost, decisionModel } from "./decision-models.js";
import type { DecisionPricing, ListedDecisionModel } from "./model-descriptor.js";

type SecretRow = { id: string; ciphertext: string };

/** Each connection's live decision models, on the chat catalog's cache lifecycle. */
export class DecisionCatalogCache {
  private readonly cache = new LiveCatalogCache<ListedDecisionModel>({
    ttlMs: 6 * 60 * 60_000,
    failureTtlMs: 10 * 60_000,
    waitMs: 1_500,
    deadlineMs: 5_000,
    staleMaxAgeMs: 24 * 60 * 60_000,
    maxEntries: 256,
  });
  get enabled(): boolean {
    return liveModelCatalogEnabled();
  }
  /**
   * The key is decrypted only to list, and only for an allowed provider that lists decision models.
   * No raw key enters cache identity: a changed key is a changed ciphertext.
   */
  read(
    provider: string,
    row: SecretRow,
    secrets: Pick<SecretStore, "load">,
  ): Promise<ListedDecisionModel[] | undefined> {
    const host = decisionHost(provider);
    if (!this.enabled || !host || !modelProviderAllowed(modelProviderAllowlist(), provider))
      return Promise.resolve(undefined);
    return this.cache.read(
      `${provider}:${row.id}:${createHash("sha256").update(row.ciphertext).digest("hex")}`,
      async (signal) => {
        const secret = parseModelSecret(await secrets.load(row.ciphertext, row.id));
        if (secret.kind !== "api_key" || signal.aborted)
          return { attempted: true, models: undefined };
        return {
          attempted: true,
          models: await host.listModels(secret.key, signal),
        };
      },
    );
  }
}

const decisionCatalogCache = new DecisionCatalogCache();

/** Approval picker entries for the decision models the member's own keys list; a curated entry wins. */
export async function liveDecisionCatalog(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  userId: string,
  auth: CatalogSpaceAuth,
): Promise<ModelCatalogEntry[]> {
  if (!decisionCatalogCache.enabled) return [];
  const slots = new Map<string, string>();
  for (const [provider, kind] of Object.entries(auth.byProvider)) {
    const id = auth.secretIdByProvider?.[provider];
    if (kind === "api_key" && id && decisionHost(provider)) slots.set(id, provider);
  }
  for (const [provider, models] of Object.entries(auth.byModel)) {
    if (!decisionHost(provider)) continue;
    for (const [model, kind] of Object.entries(models ?? {})) {
      const id = auth.secretIdByModel?.[provider]?.[model];
      if (kind === "api_key" && id) slots.set(id, provider);
    }
  }
  if (!slots.size) return [];
  const rows = await prisma.secret.findMany({
    where: { id: { in: [...slots.keys()] }, userId, spaceId: null },
    select: { id: true, ciphertext: true },
  });
  const lists = await Promise.all(
    rows.map(async (row) => {
      const provider = slots.get(row.id)!;
      return { provider, models: (await decisionCatalogCache.read(provider, row, secrets)) ?? [] };
    }),
  );
  const entries = new Map<string, ModelCatalogEntry>();
  for (const { provider, models } of lists) {
    const host = decisionHost(provider)!;
    for (const model of models) {
      const key = `${provider}:${model.id}`;
      if (entries.has(key) || decisionModel(provider, model.id)) continue;
      entries.set(key, {
        ...host.catalog,
        id: model.id,
        label: model.label,
        protocol: "decisions",
        ...(host.dataRetentionControl ? { dataRetentionControl: true as const } : {}),
      });
    }
  }
  return [...entries.values()];
}

/** The model as the connection behind `secretId` lists it now, through the listing cache. */
export async function listedDecisionModel(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
  provider: string,
  modelId: string,
  reads?: CatalogReads,
): Promise<ListedDecisionModel | undefined> {
  provider = canonicalPiProviderId(provider);
  if (!decisionCatalogCache.enabled || !decisionHost(provider)) return undefined;
  const row = await readOnce(reads, `secret:${userId}:${secretId}`, () =>
    prisma.secret.findFirst({
      where: { id: secretId, userId, spaceId: null },
      select: { id: true, ciphertext: true },
    }),
  );
  if (!row) return undefined;
  return (await decisionCatalogCache.read(provider, row, secrets))?.find(
    (model) => model.id === modelId,
  );
}

/** A listed model's price, named for usage records. */
export function listedDecisionPricing(
  provider: string,
  listed: ListedDecisionModel,
): DecisionPricing | undefined {
  const host = decisionHost(provider);
  return host && { inputUsdPerMillion: listed.inputUsdPerMillion, ...host.pricing(listed.id) };
}
