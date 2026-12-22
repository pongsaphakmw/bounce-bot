import { HttpDecisionProvider } from "../../../approvals/http-decisions.js";
import type { DecisionHostDescriptor } from "../../../approvals/model-descriptor.js";
import { listOpenRouterDecisionModels } from "./decision-list.js";

/** Any decision model a member's own key lists; a curated model keeps its own calibration. */
export const openRouterDecisionHost: DecisionHostDescriptor = {
  provider: "openrouter",
  catalog: {
    provider: "openrouter",
    providerName: "OpenRouter",
    billing: "Uses your API key",
    auth: "api-key",
  },
  create: (options, pricing) => new HttpDecisionProvider("openrouter", options, pricing),
  dataRetentionControl: true,
  pricing: (id) => ({
    pricingVersion: "live-model-list",
    pricingUrl: `https://openrouter.ai/${id}`,
  }),
  listModels: listOpenRouterDecisionModels,
};
