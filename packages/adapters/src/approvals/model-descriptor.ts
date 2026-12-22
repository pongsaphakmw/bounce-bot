import type { DecisionProvider, DecisionProviderOptions } from "@rakazo/adapter-kit";
import type { ModelCatalogEntry } from "@rakazo/contracts";

/** The hosts that serve the decision protocol. */
export const DECISION_HOSTS = ["openrouter", "typesafe", "opencode-go", "opencode"] as const;
export type DecisionHost = (typeof DECISION_HOSTS)[number];
export const isDecisionHost = (value: string): value is DecisionHost =>
  (DECISION_HOSTS as readonly string[]).includes(value);

/** How a decision model's `confidence` relates to p, the probability of the answer it chose. */
export interface DecisionCalibration {
  /** `linear`: confidence is (p - 1/n) / (1 - 1/n) for n options, so 2p - 1 for two. */
  confidenceScale: "linear";
  /** The p a pass needs before the action runs without asking, tuned for this model. */
  minPassProbability: number;
}

/** What one call to a decision model costs, and where that price came from. */
export interface DecisionPricing {
  inputUsdPerMillion: number;
  pricingVersion: string;
  pricingUrl: string;
}

/** Provider-owned decision protocol identifiers, pricing provenance and calibration. */
export interface DecisionModelSpec extends DecisionPricing {
  provider: DecisionHost;
  id: string;
  aliases?: readonly string[];
  calibration: DecisionCalibration;
  catalog?: ModelCatalogEntry;
  deploymentApiKey: (env: NodeJS.ProcessEnv) => string | undefined;
  /** Whether its host can keep requests to endpoints that retain no prompts. */
  dataRetentionControl?: true;
  includedByDefault?: boolean;
}

export interface DecisionModelDescriptor extends DecisionModelSpec {
  create: (options: DecisionProviderOptions) => DecisionProvider;
}

/** A decision model a host's live list offers to the account whose key read it. */
export interface ListedDecisionModel {
  id: string;
  label: string;
  inputUsdPerMillion: number;
}

/** A host that serves the decision protocol for any model its live list names. */
export interface DecisionHostDescriptor {
  provider: DecisionHost;
  /** What the picker shows for its models, as a curated entry of the host would. */
  catalog: Pick<ModelCatalogEntry, "provider" | "providerName" | "billing" | "auth">;
  create: (options: DecisionProviderOptions, pricing?: DecisionPricing) => DecisionProvider;
  dataRetentionControl?: true;
  /** Names the listed price on usage records. */
  pricing: (id: string) => Pick<DecisionPricing, "pricingVersion" | "pricingUrl">;
  /** The priced, pinned decision models the key can call; floating aliases are left out. */
  listModels: (apiKey: string, signal: AbortSignal) => Promise<ListedDecisionModel[]>;
}
