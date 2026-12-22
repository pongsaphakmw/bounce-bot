import * as z from "zod";

export const CONNECTABLE_SEARCH_PROVIDER_IDS = ["brave", "firecrawl", "serpapi"] as const;
export const ConnectableSearchProviderIdSchema = z.enum(CONNECTABLE_SEARCH_PROVIDER_IDS);
export type ConnectableSearchProviderId = z.infer<typeof ConnectableSearchProviderIdSchema>;

export const SEARCH_PROVIDER_CHOICE_IDS = [
  "brave",
  "firecrawl",
  "serpapi",
  "keyless-http",
] as const;
const SearchProviderChoiceIdSchema = z.enum(SEARCH_PROVIDER_CHOICE_IDS);
export type SearchProviderChoiceId = z.infer<typeof SearchProviderChoiceIdSchema>;

export const MAX_SEARCH_PROVIDER_FALLBACKS = 3;

const SearchProviderConnectionSchema = z.object({
  id: z.string(),
  provider: ConnectableSearchProviderIdSchema,
  baseUrl: z.string().nullable(),
  engine: z.string().nullable(),
  updatedAt: z.string(),
});
export type SearchProviderConnection = z.infer<typeof SearchProviderConnectionSchema>;

export const SearchProviderSettingsViewSchema = z.object({
  primary: SearchProviderChoiceIdSchema.nullable(),
  fallbacks: z.array(SearchProviderChoiceIdSchema),
  deploymentDefault: z.string(),
  connections: z.array(SearchProviderConnectionSchema),
});
export type SearchProviderSettingsView = z.infer<typeof SearchProviderSettingsViewSchema>;

export const SearchProviderConnectInputSchema = z.object({
  provider: ConnectableSearchProviderIdSchema,
  apiKey: z.string().trim().optional(),
  baseUrl: z.string().trim().optional(),
  engine: z.string().trim().optional(),
});

export const SearchProviderSetChoicesInputSchema = z.object({
  primary: SearchProviderChoiceIdSchema.nullable(),
  fallbacks: z.array(SearchProviderChoiceIdSchema).max(MAX_SEARCH_PROVIDER_FALLBACKS),
});

export const SearchProviderDisconnectInputSchema = z.object({
  provider: ConnectableSearchProviderIdSchema,
});
