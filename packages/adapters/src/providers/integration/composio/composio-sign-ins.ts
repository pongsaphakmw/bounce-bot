import type { AdapterContext, ConnectedConnector } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import { composioSlugKey } from "./composio-connection-state.js";

type Context = Pick<AdapterContext, "recordSignIn"> | undefined;

/** The connections that name one remote account. A slug-only row names none to judge. */
function pinned(connections: ConnectedConnector[]) {
  return connections.flatMap(({ id, externalId, providerRef }) => {
    const ref = providerRef?.trim();
    return ref && composioSlugKey(ref) !== composioSlugKey(externalId) ? [{ id, ref }] : [];
  });
}

async function report(context: Context, dropped: string[], live: string[]) {
  if (!context?.recordSignIn) return;
  await bestEffort("record app sign-ins", context.recordSignIn({ dropped, live }));
}

/** What the provider's list of live accounts shows. Null, a failed lookup, shows nothing. */
export async function reportListedSignIns(
  context: Context,
  connections: ConnectedConnector[],
  listed: Set<string> | null,
) {
  if (!listed) return;
  const accounts = pinned(connections);
  await report(
    context,
    accounts.filter(({ ref }) => !listed.has(ref)).map(({ id }) => id),
    accounts.filter(({ ref }) => listed.has(ref)).map(({ id }) => id),
  );
}

/** The accounts of the apps a refused session had to leave out. */
export async function reportRefusedSignIns(
  context: Context,
  connections: ConnectedConnector[],
  accounts: Record<string, string[]>,
  apps: string[],
) {
  const refused = apps.flatMap((app) => accounts[app] ?? []);
  const ids = pinned(connections).filter(({ ref }) => refused.includes(ref));
  await report(
    context,
    ids.map(({ id }) => id),
    [],
  );
}
