import { deadlineSignal, redactSecrets, redactSecretsAfter, withAbort } from "@rakazo/core";
import type { OpenRequestPart, RunEndLog } from "@rakazo/db";
import { threadTopic } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { isGoalRun } from "../../goals/goal-advance.js";
import type { ReplyState, RunContext } from "../assembly/run-context.js";
import { isSilentEnding } from "../lifecycle/run-progress.js";
import type { RunEvidence } from "./request-gate.prompt.js";
import {
  PART_OUTCOMES,
  partQuestion,
  partsInstructions,
  partsPrompt,
} from "./request-gate.prompt.js";
import { openRequestParts, tracksRequests } from "./request-list.js";
import type { CheckModel } from "./run-check.js";
import { clipEvidence, MIN_CHAT_CONFIDENCE, withCheckModel } from "./run-check.js";
import { keptToolArguments } from "./tool-step-calls.js";
import { watchTopic } from "./watch-topic.js";

// Before a run ends, one look for a request its reply passed over. It only ever sends the run on
// once, with a reminder: it approves nothing, and any doubt lets the reply stand.

/** The person has the reply already, but the run stays busy meanwhile. */
const GATE_TIMEOUT_MS = 10_000;
/** More than this is not judged: with some of the reply cut, a part it deals with looks missed. */
const MAX_EVIDENCE_CHARS = 60_000;
/** Every call stays listed; the arguments are shortened, step by step, until all calls fit. */
const ARGUMENT_CHARS = [1_000, 300, 100, 40];
const FAILURE_CHARS = 200;

/** Whether the runtime asks before this run ends. */
export function checksBeforeEnding(ctx: RunContext): boolean {
  const { run } = ctx;
  return (
    tracksRequests(ctx) &&
    !ctx.source.voiceCall &&
    // It may leave a message that named nobody unanswered.
    !ctx.groupReplyOptional &&
    // A goal's turns end in the goal's own check.
    !isGoalRun(run) &&
    // What the failed run did is not known here.
    !run.retryOfRunId
  );
}

/**
 * The parts of the request the finished reply passed over, in the person's words. None when
 * nothing is open or was missed, when the run was already sent on once, and whenever that cannot
 * be told in time: the reply stands. Stopping the run or writing to it ends the wait.
 */
export async function missedRequestParts(ctx: RunContext): Promise<string[]> {
  const { deps, run } = ctx;
  const { reply } = ctx.state;
  if (reply.requestCheck?.continued || ctx.state.handedOff) return [];
  const written = new AbortController();
  const signal = deadlineSignal(
    GATE_TIMEOUT_MS,
    AbortSignal.any([
      ctx.context.signal,
      written.signal,
      ...(deps.stoppingSignal ? [deps.stoppingSignal] : []),
    ]),
  );
  const watch = watchTopic(deps.realtime, threadTopic(run.threadId), "new message", async () => {
    if (await personIsWaiting(ctx)) written.abort();
  });
  try {
    const missed = await withAbort(findMissedParts(ctx, signal), signal);
    if (!missed || !reply.requestCheck) return [];
    reply.requestCheck.missed = missed.length;
    reply.requestCheck.continued = missed.length > 0;
    return [...new Set(missed.map(({ words }) => words))];
  } catch (error) {
    if (!signal.aborted)
      // Only the error's name: messages can carry what the person wrote.
      getLogger().warn("request_gate.failed", {
        "error.name": error instanceof Error ? error.name : typeof error,
      });
    return [];
  } finally {
    void bestEffort("stop watching for new messages", watch.stop());
  }
}

/** What the run's end is logged with. */
export function requestCheckRecord({
  deps,
  run,
  state,
}: RunContext): Pick<RunEndLog, "requestCheck" | "experiments"> {
  return {
    requestCheck: state.reply.requestCheck,
    experiments: deps.experiments?.tags("request-tracking", run.userId),
  };
}

/** The arguments of a call its step does not keep, for the check to read. */
export function checkedArguments(ctx: RunContext, args: unknown): string | undefined {
  if (!tracksRequests(ctx)) return undefined;
  return clipEvidence(keptToolArguments(args, ctx.secrets) ?? "", ARGUMENT_CHARS[0]!);
}

/** A message the run has not read, which is answered next once the run ends. */
async function personIsWaiting({ deps, run }: RunContext): Promise<boolean> {
  const waiting = await deps.prisma.steeringMessage.findFirst({
    where: {
      botId: run.botId,
      userId: run.userId,
      claimedAt: null,
      message: { threadId: run.threadId },
    },
    select: { id: true },
  });
  return waiting !== null;
}

/** Undefined when no check model could tell. */
async function findMissedParts(
  ctx: RunContext,
  signal: AbortSignal,
): Promise<OpenRequestPart[] | undefined> {
  const parts = await openRequestParts(ctx);
  if (parts.length > 0 && (await judgedElsewhere(ctx))) return undefined;
  signal.throwIfAborted();
  ctx.state.reply.requestCheck = { open: parts.length, continued: false };
  if (parts.length === 0 || !runEvidence(ctx, parts)) return undefined;
  return withCheckModel({ ...ctx, context: { ...ctx.context, signal } }, async (model) => {
    // Built for each model: loading its key can add to the secrets to hide.
    const evidence = runEvidence(ctx, parts);
    const missed = evidence && (await pickMissed(model, evidence));
    return missed && parts.filter((_, index) => missed.has(index));
  });
}

/**
 * Whether the request has a check of its own, as a `/goal` does, or an earlier run worked on it,
 * whose work is not known here.
 */
async function judgedElsewhere({ deps, run }: RunContext): Promise<boolean> {
  const { sourceMessageId, threadId, botId } = run;
  if (!sourceMessageId) return false;
  const [goal, earlier] = await Promise.all([
    deps.prisma.goal.findFirst({
      where: { threadId, sourceMessageId, setBy: "user" },
      select: { id: true },
    }),
    deps.prisma.run.findFirst({
      where: { sourceMessageId, threadId, botId, createdAt: { lt: run.createdAt } },
      select: { id: true },
    }),
  ]);
  return goal !== null || earlier !== null;
}

const Verdicts = z.object({ parts: z.array(z.unknown()) });
const Verdict = z.object({
  id: z.number(),
  choice: z.string(),
  confidence: z.number().min(0).max(1),
});

/** The parts the model is sure were missed, by their place; undefined when it gave no verdict. */
async function pickMissed(
  model: CheckModel,
  evidence: RunEvidence,
): Promise<Set<number> | undefined> {
  if (model.kind === "choices") {
    const { parts, ...rest } = evidence;
    const ids = parts.map((_, index) => `p${index + 1}`);
    const { picks } = await model.pick(
      { ...rest, parts: Object.fromEntries(ids.map((id, index) => [id, parts[index]])) },
      Object.fromEntries(ids.map((id) => [id, partQuestion(id)])),
    );
    return placesOf(ids, (id) => {
      const pick = picks[id];
      return pick !== undefined && pick !== "unsure" && pick.choice === "missed";
    });
  }
  const answer = Verdicts.safeParse(
    await model.json({ instructions: partsInstructions(), prompt: partsPrompt(evidence) }),
  );
  if (!answer.success) return undefined;
  const verdicts = answer.data.parts.flatMap((part) => {
    const { success, data } = Verdict.safeParse(part);
    return success && Object.hasOwn(PART_OUTCOMES, data.choice) ? [data] : [];
  });
  if (verdicts.length === 0) return undefined;
  const missed = new Set(
    verdicts
      .filter(({ choice, confidence }) => choice === "missed" && confidence >= MIN_CHAT_CONFIDENCE)
      .map(({ id }) => id),
  );
  return placesOf(evidence.parts, (_, index) => missed.has(index + 1));
}

const placesOf = <T>(items: readonly T[], matches: (item: T, index: number) => boolean) =>
  new Set(items.flatMap((item, index) => (matches(item, index) ? [index] : [])));

/** What the run was asked, did and said; undefined when it is too much to judge whole. */
export function runEvidence(
  ctx: Pick<RunContext, "secrets" | "groupReplyOptional" | "allowSilentEmptyRun"> & {
    state: { reply: ReplyState };
  },
  open: readonly Pick<OpenRequestPart, "words" | "paragraph">[],
): RunEvidence | undefined {
  const { reply } = ctx.state;
  const redacted = (text: string) => redactSecrets(text, ctx.secrets);
  const last = redactSecretsAfter(reply.narrationSoFar, reply.assembled, ctx.secrets).trim();
  const evidence = {
    request: redacted([...new Set(open.map(({ paragraph }) => paragraph))].join("\n\n")),
    parts: open.map(({ words }) => redacted(words)),
    reply: [...reply.midTurnUserTexts.map(redacted), isSilentEnding(ctx, last) ? "" : last]
      .filter(Boolean)
      .join("\n\n"),
  };
  const used = [evidence.request, ...evidence.parts, evidence.reply].join("").length;
  for (const max of ARGUMENT_CHARS) {
    const actions = redacted(actionLines(reply, max));
    if (used + actions.length <= MAX_EVIDENCE_CHARS) return { ...evidence, actions };
  }
  return undefined;
}

/** One line a call: its name, its arguments and how it ended. */
function actionLines(reply: ReplyState, maxArguments: number): string {
  const calls = new Map<string, { names: string[]; args?: string }>();
  for (const { executionId, label, tool, args } of reply.toolCalls) {
    const call = calls.get(executionId);
    if (call) call.names.push(label);
    else calls.set(executionId, { names: [tool ?? label], args });
  }
  return [...calls]
    .map(([executionId, { names, args }]) => {
      const kept = reply.toolStepCalls.get(executionId);
      const given = args ?? kept?.arguments ?? "";
      const outcome = reply.toolOutcomes.get(executionId) ?? "no result";
      const reason = outcome === "failed" && kept?.result ? `: ${kept.result}` : "";
      return `${names.join(", ")} ${clipEvidence(given, maxArguments)} ${outcome}${clipEvidence(reason, FAILURE_CHARS)}`;
    })
    .map((line) => line.replace(/\s+/g, " "))
    .join("\n");
}
