import type { SecretStore } from "@rakazo/adapter-kit";
import type { DeploymentModelDefaults, McpOAuthBroker } from "@rakazo/adapters";
import {
  effectiveModelRole,
  findConnectedModelCredential,
  listModelCredentials,
  mcpServerOAuthStatus,
  resolveMemberMainModel,
  selectConfiguredModel,
} from "@rakazo/adapters";
import type { Actor, RoutineAccountWarning } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  managedOrganizationId,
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
  const [apps, models] = await Promise.all([
    appWarnings(deps, actor, organizationId, routines),
    modelWarnings(
      deps,
      actor,
      routines.filter((routine) => routine.userId === actor.userId),
    ),
  ]);
  return [...apps, ...models].sort((a, b) => a.name.localeCompare(b.name));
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
