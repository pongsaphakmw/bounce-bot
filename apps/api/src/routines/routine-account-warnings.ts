import type { SecretStore } from "@rakazo/adapter-kit";
import type {
  ConnectorRegistry,
  DeploymentModelDefaults,
  IntegrationProviderSettings,
  McpOAuthBroker,
} from "@rakazo/adapters";
import {
  effectiveModelRole,
  findConnectedModelCredential,
  listModelCredentials,
  mcpServerOAuthStatus,
  resolveMemberMainModel,
  selectConfiguredModel,
  signInDroppedAt,
  toolNameAccount,
} from "@rakazo/adapters";
import type { Actor, RoutineAccountWarning } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  connectionListIn,
  managedOrganizationId,
  Prisma,
  routineActorVisibleWhere,
  safeIsSpaceOwner,
  serverSecretIn,
  usableMcpServerIn,
  visibleBotWhere,
} from "@rakazo/db";

/** An app counts as one a routine uses when its runs called it this recently. */
const APP_USE_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

type Deps = {
  prisma: PrismaClient;
  secrets: Pick<SecretStore, "load">;
  mcpOAuth: Pick<McpOAuthBroker, "summaryForCiphertext">;
  defaults: DeploymentModelDefaults;
  connectors: Pick<ConnectorRegistry, "managed">;
  integrationSettings?: Pick<IntegrationProviderSettings, "has" | "resolve">;
};

type Routine = Awaited<ReturnType<typeof activeRoutines>>[number];

function activeRoutines(prisma: PrismaClient, actor: Actor, spaceOwner: boolean, mine: boolean) {
  return prisma.routine.findMany({
    where: {
      spaceId: actor.spaceId,
      active: true,
      ...(mine ? { userId: actor.userId } : {}),
      AND: [routineActorVisibleWhere(actor.userId)],
      bot: { archivedAt: null, ...visibleBotWhere(actor.userId, spaceOwner) },
    },
    select: {
      id: true,
      userId: true,
      botId: true,
      watch: true,
      modelProvider: true,
      modelId: true,
      thinkingLevel: true,
      bot: {
        select: {
          modelProvider: true,
          modelId: true,
          modelCredentialId: true,
          thinkingLevel: true,
        },
      },
    },
  });
}

/**
 * The accounts that need a new sign-in while an active routine waits on them, from what the
 * server has stored: no provider or app is asked. A member sees their own accounts, and the
 * organization's shared apps their routines use; its admins see those for every routine they can
 * see, and may repair them.
 */
export async function routineAccountWarnings(
  deps: Deps,
  actor: Actor,
): Promise<RoutineAccountWarning[]> {
  const [organizationId, spaceOwner] = await Promise.all([
    managedOrganizationId(deps.prisma, actor),
    safeIsSpaceOwner(deps.prisma, actor),
  ]);
  const routines = await activeRoutines(deps.prisma, actor, spaceOwner, !organizationId);
  if (routines.length === 0) return [];
  const [apps, connections, models] = await Promise.all([
    appWarnings(deps, actor, organizationId, routines),
    connectionWarnings(deps, actor, organizationId, routines),
    modelWarnings(
      deps,
      actor,
      routines.filter((routine) => routine.userId === actor.userId),
    ),
  ]);
  return [...apps, ...connections, ...models].sort((a, b) => a.name.localeCompare(b.name));
}

/** The id of the MCP server a routine's watch names, or its tool's `mcp__slug__` prefix. */
function watchesServer(watch: unknown, server: { id: string; slug: string }): boolean {
  if (typeof watch !== "object" || watch === null) return false;
  const { mcpEvent, tool } = watch as { mcpEvent?: { serverId?: unknown }; tool?: unknown };
  return (
    mcpEvent?.serverId === server.id ||
    (typeof tool === "string" && tool.startsWith(`mcp__${server.slug}__`))
  );
}

async function appWarnings(
  deps: Deps,
  actor: Actor,
  organizationId: string | null,
  routines: Routine[],
): Promise<RoutineAccountWarning[]> {
  const { prisma } = deps;
  const rows = await prisma.mcpServer.findMany({
    where: await usableMcpServerIn(prisma, actor),
    include: { assignments: { where: { spaceId: actor.spaceId } } },
  });
  // The member's own server takes a shared one's name, so their runs never reach the shared one.
  const ownSlugs = new Set(rows.filter((row) => !row.organizationId).map((row) => row.slug));
  const secretIds = rows.flatMap((row) => (row.secretId ? [row.secretId] : []));
  const secrets = secretIds.length
    ? await prisma.secret.findMany({
        where: { id: { in: secretIds }, ...serverSecretIn(actor) },
        select: { id: true, ciphertext: true },
      })
    : [];
  const ciphertexts = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
  const warnings: RoutineAccountWarning[] = [];
  for (const server of rows) {
    const summary = await deps.mcpOAuth.summaryForCiphertext(
      server.secretId ? ciphertexts.get(server.secretId) : undefined,
      server.secretId ?? undefined,
      server.endpoint,
    );
    if (mcpServerOAuthStatus(server, summary) !== "reconnect") continue;
    const shared = Boolean(server.organizationId);
    const waiting: string[] = [];
    for (const routine of routines) {
      const own = routine.userId === actor.userId;
      // Another member's own app is theirs alone to know about.
      if (!own && !shared) continue;
      if (own && shared && ownSlugs.has(server.slug)) continue;
      const assigned =
        server.allBots ||
        server.assignments.some(
          (row) => row.botId === routine.botId && row.userId === routine.userId,
        );
      if (!assigned) continue;
      if (watchesServer(routine.watch, server) || (await calledApp(prisma, routine.id, server)))
        waiting.push(routine.id);
    }
    if (waiting.length === 0) continue;
    warnings.push({
      kind: "app",
      accountId: server.id,
      name: server.name,
      canRepair: !shared || server.organizationId === organizationId,
      routineIds: waiting,
    });
  }
  return warnings;
}

async function calledApp(
  prisma: PrismaClient,
  routineId: string,
  server: { slug: string },
): Promise<boolean> {
  const call = await prisma.externalEffect.findFirst({
    where: {
      kind: { startsWith: `mcp__${server.slug}__` },
      createdAt: { gte: new Date(Date.now() - APP_USE_WINDOW_MS) },
      run: { routineId },
    },
    select: { id: true },
  });
  return call !== null;
}

type ConnectionRow = Prisma.ConnectionGetPayload<Record<string, never>>;

/**
 * Since when an integration account has needed a new sign-in. Either a status read marked the
 * row, or a read or call recorded it. A row that never held an account is a failed sign-in.
 */
function droppedSince(row: ConnectionRow): Date | undefined {
  if (!row.providerRef || row.providerRef === row.provider) return undefined;
  if (row.status === "error") return row.updatedAt;
  return row.status === "connected" ? signInDroppedAt(row.metadata) : undefined;
}

/** Signing the same app in again can leave the dead row beside the new one. */
function signedInAgain(dead: ConnectionRow, since: Date, rows: ConnectionRow[]): boolean {
  return rows.some(
    (row) =>
      row.status === "connected" &&
      row.createdAt > since &&
      !droppedSince(row) &&
      row.connectorId === dead.connectorId &&
      row.organizationId === dead.organizationId &&
      row.provider.toLowerCase() === dead.provider.toLowerCase(),
  );
}

const actionName = (value: string) => value.toLowerCase().replaceAll(/[^a-z0-9]+/g, "_");

/**
 * Whether a tool or action name a routine used goes to this account. A name that carries an
 * account is exact; a bare one belongs to the longest app name that starts it, and is the
 * member's own account when they have one for that app.
 */
function namesAccount(name: string, row: ConnectionRow, rows: ConnectionRow[]): boolean {
  const scoped = toolNameAccount(name, row.id);
  if (scoped !== undefined) return scoped;
  const action = actionName(name);
  const starts = (provider: string) => action.startsWith(`${actionName(provider)}_`);
  if (!starts(row.provider)) return false;
  const apps = rows.filter(
    (other) => other.connectorId === row.connectorId && other.status !== "revoked",
  );
  if (apps.some((other) => other.provider.length > row.provider.length && starts(other.provider)))
    return false;
  return (
    !row.organizationId ||
    !apps.some((other) => !other.organizationId && other.provider === row.provider)
  );
}

/** What a routine watches and what its recent runs called: names, and scoped batch actions. */
async function routineActions(prisma: PrismaClient, routine: Routine) {
  const where = {
    createdAt: { gte: new Date(Date.now() - APP_USE_WINDOW_MS) },
    run: { routineId: routine.id },
  };
  const [kinds, batches] = await Promise.all([
    prisma.externalEffect.groupBy({ by: ["kind"], where }),
    prisma.externalEffect.findMany({
      where: { ...where, batchActions: { not: Prisma.DbNull } },
      select: { batchActions: true },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
  ]);
  const watched = (routine.watch as { tool?: unknown } | null)?.tool;
  const names = new Set(kinds.map((call) => call.kind));
  if (typeof watched === "string") names.add(watched);
  const connectionIds = new Set<string>();
  for (const { batchActions } of batches) {
    for (const action of Array.isArray(batchActions) ? batchActions : []) {
      if (typeof action === "string") names.add(action);
      else if (action && typeof action === "object" && "connectionId" in action)
        connectionIds.add(String(action.connectionId));
    }
  }
  return { names: [...names], connectionIds };
}

/** Accounts connected through an integration provider, from their stored rows. */
async function connectionWarnings(
  deps: Deps,
  actor: Actor,
  organizationId: string | null,
  routines: Routine[],
): Promise<RoutineAccountWarning[]> {
  const { prisma } = deps;
  const rows = await prisma.connection.findMany({
    where: await connectionListIn(prisma, actor),
  });
  const dead = rows.filter((row) => {
    const since = droppedSince(row);
    return since && !signedInAgain(row, since, rows);
  });
  if (dead.length === 0) return [];
  const configured = new Set<string>();
  for (const id of new Set(dead.map((row) => row.connectorId))) {
    const provider = deps.integrationSettings?.has(id)
      ? await deps.integrationSettings.resolve(id)
      : deps.connectors.managed(id);
    if (provider) configured.add(id);
  }
  const used = new Map<string, ReturnType<typeof routineActions>>();
  const warnings: RoutineAccountWarning[] = [];
  for (const row of dead) {
    if (!configured.has(row.connectorId)) continue;
    const waiting: string[] = [];
    for (const routine of routines) {
      // Another member's own account is theirs alone to know about.
      if (!row.organizationId && routine.userId !== actor.userId) continue;
      let actions = used.get(routine.id);
      if (!actions) {
        actions = routineActions(prisma, routine);
        used.set(routine.id, actions);
      }
      const { names, connectionIds } = await actions;
      if (connectionIds.has(row.id) || names.some((name) => namesAccount(name, row, rows)))
        waiting.push(routine.id);
    }
    if (waiting.length === 0) continue;
    warnings.push({
      kind: "app",
      accountId: row.id,
      connectorId: row.connectorId,
      name: row.displayName,
      canRepair: !row.organizationId || row.organizationId === organizationId,
      routineIds: waiting,
    });
  }
  return warnings;
}

/**
 * A routine waits on a model account when its run would pick that account and, for a routine
 * following its bot, no backup model could start instead. A routine with its own model never
 * moves to a backup.
 */
async function modelWarnings(
  deps: Deps,
  actor: Actor,
  routines: Routine[],
): Promise<RoutineAccountWarning[]> {
  if (routines.length === 0) return [];
  const { prisma } = deps;
  const credentials = await listModelCredentials({ prisma, secretStore: deps.secrets }, actor);
  const dropped = new Map(
    credentials.filter((row) => row.reconnectRequired).map((row) => [row.id, row]),
  );
  if (dropped.size === 0) return [];
  const modelDeps = { prisma, secretStore: deps.secrets };
  const main = await resolveMemberMainModel(modelDeps, actor);
  const backups = (await effectiveModelRole(prisma, actor, "main", deps.defaults)).backups;
  let backupStarts = false;
  for (const backup of backups) {
    if (backup.creditOfferingId) backupStarts = true;
    else {
      const credential = await findConnectedModelCredential(
        prisma,
        deps.secrets,
        actor,
        backup.provider,
        backup.modelId,
        { credentialId: backup.credentialId },
      );
      // A deployment's backup runs on the server's own key, with no account of the member's.
      backupStarts ||= credential
        ? !dropped.has(credential.id)
        : !backup.credentialId && backup.provider === deps.defaults.deployment?.provider;
    }
  }

  const waiting = new Map<string, string[]>();
  for (const routine of routines) {
    const pinned = Boolean(routine.modelProvider && routine.modelId);
    const override = pinned ? routine : routine.bot;
    const overrideCredential = override.modelProvider
      ? await findConnectedModelCredential(
          prisma,
          deps.secrets,
          actor,
          override.modelProvider,
          override.modelId,
          pinned ? {} : { preferredCredentialId: routine.bot.modelCredentialId },
        )
      : null;
    const selected = selectConfiguredModel({
      override,
      overrideCredential,
      main,
      hostedProvider: deps.defaults.deployment?.provider,
      defaults: deps.defaults,
    });
    const id = selected.credential?.id;
    if (!id || !dropped.has(id)) continue;
    if (!pinned && !selected.fixedPersonalConnection && backupStarts) continue;
    waiting.set(id, [...(waiting.get(id) ?? []), routine.id]);
  }
  return [...waiting].map(([id, routineIds]) => {
    const credential = dropped.get(id)!;
    return {
      kind: "model" as const,
      accountId: id,
      name: credential.label,
      provider: credential.provider,
      canRepair: true,
      routineIds,
    };
  });
}
