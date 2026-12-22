import type {
  DecisionAnswer,
  DecisionProvider,
  DecisionProviderOptions,
} from "@rakazo/adapter-kit";
import type { ModelCatalogEntry } from "@rakazo/contracts";
import { openRouterDecisionHost } from "../providers/decision/openrouter/decision-host.js";
import { DECISION_MODEL_SPECS, decisionInputCost } from "./decision-specs.js";
import { HttpDecisionProvider } from "./http-decisions.js";
import type {
  DecisionCalibration,
  DecisionHostDescriptor,
  DecisionModelDescriptor,
  DecisionPricing,
} from "./model-descriptor.js";

export { decisionInputCost };

const models: readonly DecisionModelDescriptor[] = DECISION_MODEL_SPECS.map((spec) => ({
  ...spec,
  create: (options) => new HttpDecisionProvider(spec.provider, options),
}));

const hosts: readonly DecisionHostDescriptor[] = [openRouterDecisionHost];

/** A curated decision model: the only kind the deployment itself configures or pays for. */
export function decisionModel(provider: string, id: string) {
  return models.find(
    (model) => model.provider === provider && (model.id === id || model.aliases?.includes(id)),
  );
}

/** The host that lists decision models live for this provider's connections, if any. */
export function decisionHost(provider: string) {
  return hosts.find((host) => host.provider === provider);
}

/**
 * The floor for a listed model nobody calibrated: it passes only when very sure. Guidance on
 * letting a classifier approve permission prompts by itself puts that at 0.9 or above.
 */
const UNCALIBRATED_DECISION_CALIBRATION: DecisionCalibration = {
  confidenceScale: "linear",
  minPassProbability: 0.9,
};

/** How a saved checker runs as a decision model. */
type CheckerDecisionModel = Pick<
  DecisionModelDescriptor,
  "provider" | "id" | "calibration" | "dataRetentionControl" | "deploymentApiKey"
> & {
  /** Listed by a member's own connection rather than curated. */
  live?: true;
  create: (options: DecisionProviderOptions, pricing?: DecisionPricing) => DecisionProvider;
};

/**
 * A saved checker as a decision model, or undefined when it is a chat model. A curated model keeps
 * its own descriptor, so rows saved before the protocol was recorded still run. Any other model runs
 * as one only when the server recorded it as a decision model, on a host that lists them.
 */
export function checkerDecisionModel(checker: {
  provider: string;
  model: string;
  protocol?: "decisions";
}): CheckerDecisionModel | undefined {
  const curated = decisionModel(checker.provider, checker.model);
  if (curated) return curated;
  const host = checker.protocol === "decisions" ? decisionHost(checker.provider) : undefined;
  if (!host) return undefined;
  return {
    provider: host.provider,
    id: checker.model,
    live: true,
    calibration: UNCALIBRATED_DECISION_CALIBRATION,
    ...(host.dataRetentionControl ? { dataRetentionControl: true as const } : {}),
    // The deployment never pays for a model only a member's key lists.
    deploymentApiKey: () => undefined,
    create: host.create,
  };
}
export function decisionModelCatalog(): ModelCatalogEntry[] {
  return models.flatMap((model) =>
    model.catalog
      ? [
          {
            ...model.catalog,
            ...(model.dataRetentionControl ? { dataRetentionControl: true as const } : {}),
          },
        ]
      : [],
  );
}

/** Only a single explicitly designated, configured default can supply included checks. */
export function includedDecisionModel(env: NodeJS.ProcessEnv = process.env) {
  const defaults = models.filter((model) => model.includedByDefault && model.deploymentApiKey(env));
  return defaults.length === 1 ? defaults[0] : undefined;
}

/**
 * Each scale's confidence for a chosen answer of probability p among n options, and the reverse;
 * a new scale must add its own.
 */
const scales: Record<
  DecisionCalibration["confidenceScale"],
  {
    confidenceAt: (p: number, options: number) => number;
    probabilityAt: (confidence: number, options: number) => number;
  }
> = {
  linear: {
    confidenceAt: (p, options) => (p - 1 / options) / (1 - 1 / options),
    probabilityAt: (confidence, options) => 1 / options + confidence * (1 - 1 / options),
  },
};

/** The model's own confidence that matches its pass probability floor, so the gate compares like with like. */
export function passConfidenceFloor(calibration: DecisionCalibration, options: number): number {
  const floor = scales[calibration.confidenceScale].confidenceAt(
    calibration.minPassProbability,
    options,
  );
  // Rounded so a model reporting exactly the floor (0.32 for p 0.66) is not lost to float error.
  return Math.round(floor * 1e9) / 1e9;
}

/** How likely the chosen answer is right, from whichever figure the host reports. */
export function answerProbability(
  calibration: DecisionCalibration,
  answer: DecisionAnswer,
  options: number,
): number | undefined {
  const reported = answer.probabilities?.[answer.choice];
  if (reported !== undefined) return reported;
  return answer.confidence === undefined
    ? undefined
    : scales[calibration.confidenceScale].probabilityAt(answer.confidence, options);
}

/** Whether an answer clears the floor: the operator's on confidence, else the calibration's. */
export function clearsConfidenceFloor(
  calibration: DecisionCalibration,
  answer: DecisionAnswer,
  options: number,
  operatorFloor: number | undefined,
): boolean {
  const probability = answer.probabilities?.[answer.choice];
  if (operatorFloor === undefined && typeof probability === "number")
    return probability >= calibration.minPassProbability;
  return (
    typeof answer.confidence === "number" &&
    answer.confidence >= (operatorFloor ?? passConfidenceFloor(calibration, options))
  );
}
