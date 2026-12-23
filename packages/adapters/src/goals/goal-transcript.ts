import type { MessageBlock } from "@rakazo/contracts";
import { blocksToAgentHistoryText, humanizeToolName, isQuestionAskBlock } from "@rakazo/core";
import type { GoalRow, Prisma, PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { parsedToolHistory } from "../runs/assembly/reply-context.js";
import { RESULT_NOT_KEPT } from "../runs/turn/tool-step-calls.js";
import { WORK_PLAN_TOOL } from "../tasks/work-plan.js";
import type { GoalCall } from "./goal-calls.js";
import { replyCalls } from "./goal-calls.js";
import type { GoalCriterion, GoalEvidenceRef } from "./goal-criteria.js";
import { goalCriteria, withStandingEvidence } from "./goal-criteria.js";

/** The most the judge reads: the newest part of the conversation, with the evidence kept for it. */
const TRANSCRIPT_MAX_CHARS = 30_000;
/** The most of that for evidence of earlier checks, shared evenly between its items. */
const KEPT_EVIDENCE_MAX_CHARS = 15_000;
/** Room for one message's text, so its tool results always fit beside it. */
const MESSAGE_TEXT_MAX_CHARS = 12_000;
const TOOL_ARGUMENTS_MAX_CHARS = 200;
const TOOL_RESULT_MAX_CHARS = 600;
/** Messages read back from the chat; a goal's turns rarely fill the transcript budget sooner. */
const TRANSCRIPT_MAX_MESSAGES = 120;
/** The label of the goal's check command, which stands in no message. */
const CHECK_LABEL = "check";

/** The steps of tools that only hold what the bot itself, or a helper of its own, says. */
const OWN_WORDS_STEPS = new Set(
  [WORK_PLAN_TOOL, "ask_user", "message_user", "run_subagent"].map(humanizeToolName),
);

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

const MESSAGE = {
  id: true,
  role: true,
  runId: true,
  authorUserId: true,
  blocks: true,
  toolHistory: true,
} satisfies Prisma.MessageSelect;
type ChatMessage = Prisma.MessageGetPayload<{ select: typeof MESSAGE }>;

/** A line the judge reads, with what it points at when it can be evidence. */
interface Line {
  text: string;
  ref?: GoalEvidenceRef;
}

export interface GoalTranscript {
  conversation: string;
  /** Evidence of earlier checks that has left the conversation above. */
  kept: string;
  /** The criteria as they stand before this check, with their evidence by label; null when the
   * condition is not cut yet. */
  criteria: { criterion: GoalCriterion; labels: string[] }[] | null;
  /** What each label in the texts points at. Nothing else is evidence. */
  refs: ReadonlyMap<string, GoalEvidenceRef>;
}

/**
 * What the judge reads: every message since the goal was set, with what each reply's tools were
 * sent and returned. A line that can prove something is labeled: what the system recorded of a
 * tool call, and what the goal's owner wrote or answered. The text of the bot's own replies gets
 * labels of its own kind, which count only where that text is itself what was asked for.
 * Tool calls come only from the goal owner's own turns, as a run's own history does: in a shared
 * Space another member's turn may have read what is theirs alone.
 */
export async function goalTranscript(
  prisma: PrismaClient,
  goal: GoalRow,
  checkPassed: boolean,
): Promise<GoalTranscript> {
  const recent = await prisma.message.findMany({
    where: { threadId: goal.threadId, createdAt: { gte: goal.createdAt } },
    orderBy: { seq: "desc" },
    take: TRANSCRIPT_MAX_MESSAGES,
    select: MESSAGE,
  });
  const stored = goalCriteria(goal);
  const known = new Set(recent.map((message) => message.id));
  const earlierIds = (stored ?? []).flatMap(({ evidence }) =>
    evidence.flatMap((ref) =>
      ref.kind === "check" || known.has(ref.messageId) ? [] : [ref.messageId],
    ),
  );
  const earlier = earlierIds.length
    ? await prisma.message.findMany({
        where: { id: { in: earlierIds }, threadId: goal.threadId },
        select: MESSAGE,
      })
    : [];
  const messages = [...recent, ...earlier];
  const runIds = [...new Set(messages.flatMap((m) => (m.role === "bot" && m.runId) || []))];
  const ownRuns = new Set(
    (
      await prisma.run.findMany({
        where: { id: { in: runIds }, userId: goal.userId, botId: goal.botId },
        select: { id: true },
      })
    ).map((run) => run.id),
  );
  const linesOf = new Map(
    messages.map((message) => [message.id, messageLines(message, goal, ownRuns)]),
  );

  const provable = new Map<string, string>();
  for (const lines of linesOf.values())
    for (const { ref, text } of lines) if (ref) provable.set(refKey(ref), text);
  const criteria =
    stored &&
    withStandingEvidence(stored, (ref) =>
      ref.kind === "check" ? checkPassed : provable.has(refKey(ref)),
    );
  const evidence = new Map(
    (criteria ?? []).flatMap((criterion) =>
      criterion.evidence.flatMap((ref) =>
        ref.kind === "check" ? [] : [[refKey(ref), ref] as const],
      ),
    ),
  );
  const evidenceLineMax = Math.floor(KEPT_EVIDENCE_MAX_CHARS / Math.max(evidence.size, 1));
  const evidenceText = (key: string) => clip(provable.get(key) ?? "", evidenceLineMax);

  let room = TRANSCRIPT_MAX_CHARS;
  for (const key of evidence.keys()) room -= evidenceText(key).length;
  const shown: Line[][] = [];
  // Newest first, so the budget keeps the latest turns.
  for (const message of recent) {
    const lines = linesOf.get(message.id) ?? [];
    if (lines.length === 0) continue;
    room -= lines.reduce((sum, line) => sum + line.text.length, 0);
    if (room < 0 && shown.length > 0) break;
    shown.push(lines);
  }
  shown.reverse();

  const refs = new Map<string, GoalEvidenceRef>();
  const labels = new Map<string, string>();
  const labeled = (text: string, ref: GoalEvidenceRef) => {
    const label = `${ref.kind === "reply" ? "r" : ""}${refs.size + 1}`;
    refs.set(label, ref);
    labels.set(refKey(ref), label);
    return `[${label}] ${text}`;
  };
  const inConversation = new Set(
    shown.flat().flatMap((line) => (line.ref ? [refKey(line.ref)] : [])),
  );
  const kept = [...evidence]
    .filter(([key]) => !inConversation.has(key))
    .map(([key, ref]) => labeled(evidenceText(key), ref))
    .join("\n");
  const conversation = shown
    .map((lines) => lines.map(({ text, ref }) => (ref ? labeled(text, ref) : text)).join("\n"))
    .join("\n\n");
  if (checkPassed) {
    refs.set(CHECK_LABEL, { kind: "check" });
    labels.set(CHECK_LABEL, CHECK_LABEL);
  }
  return {
    conversation,
    kept,
    refs,
    criteria:
      criteria?.map((criterion) => ({
        criterion,
        labels: criterion.evidence.flatMap((ref) => labels.get(refKey(ref)) ?? []),
      })) ?? null,
  };
}

const refKey = (ref: GoalEvidenceRef) =>
  ref.kind === "check"
    ? CHECK_LABEL
    : `${ref.kind}:${ref.messageId}${ref.kind === "call" ? `:${ref.call}` : ""}`;

/** A message as the judge reads it: its text, then a line for each tool call it may see. */
function messageLines(message: ChatMessage, goal: GoalRow, ownRuns: ReadonlySet<string>): Line[] {
  const blocks = storedMessageBlocks(message);
  const textOf = (some: MessageBlock[]) =>
    clip(blocksToAgentHistoryText(some).trim(), MESSAGE_TEXT_MAX_CHARS);
  const text = textOf(blocks);
  const messageId = message.id;
  if (message.role === "user") {
    // The message that set the goal says what should hold, not that it does.
    const proves = message.authorUserId === goal.userId && messageId !== goal.sourceMessageId;
    if (!text) return [];
    return [{ text: `User: ${text}`, ...(proves ? { ref: { kind: "message", messageId } } : {}) }];
  }
  const own = message.runId !== null && ownRuns.has(message.runId);
  const calls = own ? replyCalls(blocks, parsedToolHistory(message.toolHistory)) : [];
  if (!text && calls.length === 0) return [];
  // Only the person whose run asked can answer its question.
  const answers = own ? answeredQuestions(blocks) : [];
  // The text of a reply is a line of its own, apart from the notes on its steps.
  const reply = own ? textOf(blocks.filter((block) => block.kind === "text")) : "";
  const rest = reply ? textOf(blocks.filter((block) => block.kind !== "text")) : text;
  return [
    ...(rest || !reply ? [{ text: `${message.role === "bot" ? "Bot" : "System"}: ${rest}` }] : []),
    ...(reply ? [{ text: `Bot: ${reply}`, ref: { kind: "reply" as const, messageId } }] : []),
    ...(answers.length
      ? [
          {
            text: answers.map((one) => `User answered "${one.question}": ${one.answer}`).join("\n"),
            ref: { kind: "message" as const, messageId },
          },
        ]
      : []),
    ...calls.map((call, index): Line => {
      const line = callLine(call);
      return provesSomething(call)
        ? { text: line, ref: { kind: "call", messageId, call: index } }
        : { text: `- ${line}` };
    }),
  ];
}

/** The question cards in a message that were answered, with the answer as the card shows it. */
export function answeredQuestions(
  blocks: readonly MessageBlock[],
): { question: string; answer: string }[] {
  return blocks.flatMap((block) => {
    if (block.kind !== "ask" || !isQuestionAskBlock(block)) return [];
    if (block.status !== "answered" || !block.answer) return [];
    const choice = block.actions?.find((action) => action.id === block.answer);
    return [{ question: block.text, answer: choice?.label ?? block.answer }];
  });
}

/** Whether the system recorded how the call ended, and it is more than the bot's own words. */
function provesSomething({ line }: GoalCall): boolean {
  const ended = line.outcome === "succeeded" || line.outcome === "failed";
  return ended && !OWN_WORDS_STEPS.has(line.name);
}

function callLine({ line, kept }: GoalCall): string {
  const call = kept
    ? `${kept.tool}(${clip(kept.arguments ?? "", TOOL_ARGUMENTS_MAX_CHARS)})`
    : `${line.name}${line.count > 1 ? ` ×${line.count}` : ""}`;
  const ended = line.outcome === null || line.outcome === "succeeded" ? "returned" : line.outcome;
  return `${call} ${ended}: ${clip(kept?.result ?? RESULT_NOT_KEPT, TOOL_RESULT_MAX_CHARS)}`;
}
