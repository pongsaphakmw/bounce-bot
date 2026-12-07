import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { connectMcpOauth } from "../../lib/integrations/mcp-connect";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorCode } from "../../lib/query/user-error";

/**
 * Signs in to a connected calendar's server again, then reads its sources afresh. A source's
 * `connectorId` is its server's id. A server that needs a client registered first opens its page.
 */
export function useSourceSignIn(onSignedIn?: () => void) {
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const sources = queries.calendar.sources.queryKey({ input: {} });
  return useSave({
    save: async (connectorId: string, rpc) => {
      if ((await connectMcpOauth(connectorId)) === "cancelled") return false;
      // The refreshed list is the plain read's answer too, so the page shows it without asking again.
      queryClient.setQueryData(sources, await rpc.calendar.sources({ refresh: true }));
      return true;
    },
    stale: [queries.calendar.events.key()],
    onSaved: (signedIn) => {
      if (signedIn) onSignedIn?.();
    },
    onFailed: (error, connectorId) => {
      if (errorCode(error) === MCP_OAUTH_CLIENT_REQUIRED)
        void navigate(`/app?mcp=${encodeURIComponent(connectorId)}`);
    },
  });
}
