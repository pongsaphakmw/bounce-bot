import type { GoalRow } from "@rakazo/db";
import { readJsonColumn } from "@rakazo/db";
import * as z from "zod";

/** Past this many, what is left of the condition stays one criterion. */
const CRITERIA_MAX = 10;
/** Items kept for one criterion. */
const EVIDENCE_MAX = 4;

/**
 * What a check pointed at: a call by its place among its reply's `replyCalls`, a message the
 * goal's owner wrote or answered, a reply's own text, or the goal's check command. Never the text
 * itself: it is read again where it stands, so what is gone from the chat, or was never the
 * owner's to see, proves nothing.
 */
const GoalEvidenceRefSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("call"),
    messageId: z.string(),
    call: z.number().int().nonnegative(),
  }),
  z.object({ kind: z.literal("message"), messageId: z.string() }),
  z.object({ kind: z.literal("reply"), messageId: z.string() }),
  z.object({ kind: z.literal("check") }),
]);
export type GoalEvidenceRef = z.infer<typeof GoalEvidenceRefSchema>;

/** The criteria in order. Their texts joined are the goal's condition, letter for letter. */
const StoredCriteriaSchema = z.array(
  z.object({
    text: z.string(),
    /** It asks only for text in the chat, where a reply is the result. Judged once, with the cut. */
    inChat: z.boolean().default(false),
    met: z.boolean(),
    /** What showed it, or, while it is open, what already counts toward it. */
    evidence: z.array(GoalEvidenceRefSchema),
  }),
);
export type GoalCriterion = z.infer<typeof StoredCriteriaSchema>[number];

/**
 * The goal's criteria as its last check left them, or null when no check has cut the condition
 * yet. Those of an earlier condition are void: they no longer join up to this one, whichever
 * release wrote it.
 */
export function goalCriteria(
  goal: Pick<GoalRow, "id" | "condition" | "criteria">,
): GoalCriterion[] | null {
  if (goal.criteria === null) return null;
  const criteria = readJsonColumn(
    StoredCriteriaSchema,
    goal.criteria,
    { table: "goals", column: "criteria", id: goal.id },
    { fallback: [] },
  );
  return criteria.map((criterion) => criterion.text).join("") === goal.condition ? criteria : null;
}

/** The criteria of a goal that has more than one; a single one is the goal itself. */
export function severalCriteria(
  goal: Pick<GoalRow, "id" | "condition" | "criteria">,
): GoalCriterion[] | null {
  const criteria = goalCriteria(goal);
  return criteria && criteria.length > 1 ? criteria : null;
}

/** The criteria with only the evidence that still stands; one left with none is open again. */
export function withStandingEvidence(
  criteria: readonly GoalCriterion[],
  stands: (ref: GoalEvidenceRef) => boolean,
): GoalCriterion[] {
  return criteria.map((criterion) => {
    const evidence = criterion.evidence.filter(stands);
    return { ...criterion, met: criterion.met && evidence.length > 0, evidence };
  });
}

/** What the judge said of one criterion, with the pointers that name a real item. */
interface JudgedCriterion {
  met: boolean;
  evidence: GoalEvidenceRef[];
}

/**
 * Cuts the condition where the judge says each criterion starts, and settles each from its
 * answer. The pieces hold every word of the condition and no other, whatever the judge writes:
 * a start that is not in the condition cuts nothing, and its answer counts toward the piece
 * before it.
 */
export function cutCriteria(
  condition: string,
  answers: readonly (JudgedCriterion & { starts: string; inChat: boolean })[],
): GoalCriterion[] {
  const cuts: { at: number; answers: (typeof answers)[number][] }[] = [];
  let from = 0;
  for (const answer of answers) {
    const words = answer.starts.trim();
    const found = words ? condition.indexOf(words, from) : -1;
    if (found >= 0) from = found + 1;
    const last = cuts.at(-1);
    const at = last ? listMarkStart(condition, found) : 0;
    if (last && (at <= last.at || cuts.length === CRITERIA_MAX)) last.answers.push(answer);
    else cuts.push({ at, answers: [answer] });
  }
  return cuts.map(({ at, answers: own }, index) => {
    const text = condition.slice(at, cuts[index + 1]?.at);
    const inChat = own.every((answer) => answer.inChat);
    return settled({ text, inChat, met: false, evidence: [] }, own);
  });
}

/** Settles the stored criteria from the judge's answers, each by its place in the list. */
export function settleCriteria(
  criteria: readonly GoalCriterion[],
  answers: readonly (JudgedCriterion & { place: number })[],
): GoalCriterion[] {
  return criteria.map((criterion, index) =>
    settled(
      criterion,
      answers.filter((answer) => answer.place === index),
    ),
  );
}

/**
 * Met takes a real item every time the judge finds it so, except that one met before stays met
 * on what showed it then. Not met is taken at its word, so a later result can take a criterion
 * back. One the judge left out is open until the next check, which still sees its evidence. A
 * reply shows only what was asked for in the chat; anywhere else it is a claim.
 */
function settled(before: GoalCriterion, answers: readonly JudgedCriterion[]): GoalCriterion {
  if (answers.length === 0) return { ...before, met: false };
  const foundMet = answers.every((answer) => answer.met);
  const shown = answers.map(({ evidence }) =>
    evidence.filter((ref) => before.inChat || ref.kind !== "reply"),
  );
  const cited = shown.flat();
  return {
    ...before,
    met: foundMet && (before.met || shown.every((evidence) => evidence.length > 0)),
    evidence: (cited.length || !foundMet ? cited : before.evidence).slice(0, EVIDENCE_MAX),
  };
}

/** Where the line's list mark starts when only that stands before `at`: "- " or "2. ". */
function listMarkStart(text: string, at: number): number {
  if (at < 0) return at;
  const line = text.lastIndexOf("\n", at - 1) + 1;
  return at > line && !/\p{L}/u.test(text.slice(line, at)) ? line : at;
}
