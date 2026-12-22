import { oc } from "@orpc/contract";
import {
  SearchProviderConnectInputSchema,
  SearchProviderDisconnectInputSchema,
  SearchProviderSetChoicesInputSchema,
  SearchProviderSettingsViewSchema,
} from "./search-providers.js";

export const searchProvidersRpc = {
  searchProviders: {
    get: oc.output(SearchProviderSettingsViewSchema),
    connect: oc.input(SearchProviderConnectInputSchema).output(SearchProviderSettingsViewSchema),
    disconnect: oc
      .input(SearchProviderDisconnectInputSchema)
      .output(SearchProviderSettingsViewSchema),
    setChoices: oc
      .input(SearchProviderSetChoicesInputSchema)
      .output(SearchProviderSettingsViewSchema),
  },
};
