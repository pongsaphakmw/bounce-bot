import type {
  AdapterContext,
  AgentHomeStore,
  JobPublisher,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import { disabledBuiltinToolSet } from "@rakazo/contracts";
import { redactSecrets } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { parseComputerMode } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { loadLoginPasswordRedactions, shellCommandEnvironment } from "../secrets/bot-secrets.js";
import { recordVaultItemUse } from "../secrets/vault/vault-activity.js";
import { scheduleComputerSleep } from "./computer-idle.js";
import { ComputerBusyError, provisionComputer } from "./computer-lifecycle.js";
import { nativeShellCommandArgv } from "./host/native-shell.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";
import { resolveBotWorkspaceCwd } from "./screens/computer-support.js";

const PROVISION_TIMEOUT_MS = 5 * 60_000;

export interface CheckCommandDeps {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: JobPublisher;
  events: ThreadEvents;
  dataDir?: string;
  secretStore: SecretStore;
  /** The shell tool's desktop-protection guard: why a command is refused on a graphical computer. */
  commandRefusal?: (command: string) => string | undefined;
}

/** The command cannot run at all: no computer, a refused command, or a computer that won't start. */
export class CheckCommandUnavailable extends Error {}

/** The computer is busy or still starting: try again shortly. */
export class CheckCommandRetry extends Error {}

/**
 * Runs one shell command on a bot's computer, in the bot's folder, outside any run: equivalent
 * to the bot running it itself, with its command variables and with saved secrets hidden in the
 * output. Returns the exit status whatever it is; throws only when the command could not run.
 */
export async function runCheckCommand(
  deps: CheckCommandDeps,
  target: { spaceId: string; userId: string; botId: string },
  command: string,
  options: { timeoutMs: number; operation: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const bot = await deps.prisma.bot.findUnique({
    where: { id: target.botId },
    include: { computer: true },
  });
  if (!bot?.computer) throw new CheckCommandUnavailable("This bot has no computer.");
  // The bot could not run it itself. A strict login bot relies on this: nothing may run there.
  if (disabledBuiltinToolSet(bot.disabledBuiltinTools).has("shell"))
    throw new CheckCommandUnavailable("The bot's shell is turned off in its settings.");
  // The guard reads bash, so it protects the Linux desktop and never a native shell.
  const nativeShell = sandboxKindCapabilities(bot.computer.kind).nativeShell;
  const refusal =
    !nativeShell && deps.sandbox.describe().capabilities.graphical
      ? deps.commandRefusal?.(command)
      : undefined;
  if (refusal) throw new CheckCommandUnavailable(`The command is refused: ${refusal}.`);
  const secrets = new Set<string>();
  const scope = { spaceId: target.spaceId, userId: target.userId, botId: bot.id };
  const [environment, loginRedactions] = await Promise.all([
    shellCommandEnvironment({
      prisma: deps.prisma,
      secretStore: deps.secretStore,
      scope,
      registerRedactions: (values) => {
        for (const value of values) secrets.add(value);
      },
    }),
    loadLoginPasswordRedactions(deps.prisma, deps.secretStore, scope),
  ]);
  for (const value of loginRedactions) secrets.add(value);
  const operationId = `${options.operation}:${Date.now()}`;
  const ctx: AdapterContext = {
    operationId,
    traceId: operationId,
    ...scope,
    signal: AbortSignal.timeout(PROVISION_TIMEOUT_MS),
  };
  const computerId = bot.computer.id;
  let computer: Awaited<ReturnType<typeof provisionComputer>>;
  try {
    computer = await getLogger().withContext({ reason: options.operation }, () =>
      provisionComputer(deps, computerId, ctx),
    );
  } catch (error) {
    if (
      error instanceof ComputerBusyError ||
      (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))
    )
      throw new CheckCommandRetry();
    throw new CheckCommandUnavailable(
      `Could not start the bot's computer: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  scheduleComputerSleep(deps.jobs, computerId);
  // The command's own time budget starts once the computer is up.
  ctx.signal = AbortSignal.timeout(options.timeoutMs);
  const shellEnvironment = nativeShell
    ? await deps.sandbox.environment?.(computer, ctx)
    : undefined;
  const argv = shellEnvironment
    ? nativeShellCommandArgv(command, shellEnvironment)
    : ["sh", "-lc", command];
  let stdout = "";
  let stderr = "";
  let code = -1;
  try {
    for await (const event of deps.sandbox.execute(
      computer,
      {
        argv,
        cwd: resolveBotWorkspaceCwd(parseComputerMode(bot.computer.scope), bot.id, undefined),
        timeoutMs: options.timeoutMs,
        ...(Object.keys(environment.env).length > 0 ? { env: environment.env } : {}),
        unsetEnv: environment.unsetEnv,
      },
      ctx,
    )) {
      if (event.type === "stdout") stdout += event.data;
      else if (event.type === "stderr") stderr += event.data;
      else if (event.type === "exit") code = event.code;
    }
  } catch (error) {
    throw new CheckCommandUnavailable(
      `The command could not run on the computer: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    // The computer was sent the command with its variables, so each is a use from then on.
    for (const item of environment.used)
      await recordVaultItemUse({
        bot,
        spaceId: target.spaceId,
        userId: target.userId,
        tool: options.operation,
        item,
      });
  }
  const revealed = [...secrets];
  return { code, stdout: redactSecrets(stdout, revealed), stderr: redactSecrets(stderr, revealed) };
}
