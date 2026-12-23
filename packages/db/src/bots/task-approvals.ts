import { connectionToolRuleValue } from "@rakazo/contracts";
import {
  approvalRuleTargetKey,
  standingApprovalSite,
  toolAllowsStandingApproval,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { JsonColumnMismatchError, reportJsonColumnOnce } from "../database/json-column.js";
import { currentBatchStandingApproval, storedBatchActions } from "./approval-settings.js";

type StandingTarget = { matchKind: "site" | "tool" | "connection_tool"; matchValue: string };

/**
 * What an answer that outlasts its call covers: the site a request goes to, or each action the
 * call runs. Always allow saves these as rules, and "Allow for this task" holds them for the run.
 * Empty when the call names nothing a rule could match.
 */
export async function standingApprovalTargets(
  tx: Parameters<typeof currentBatchStandingApproval>[0],
  effect: { id: string; kind: string; request: unknown; batchActions: Prisma.JsonValue },
  answer = "always",
): Promise<StandingTarget[]> {
  // A request to a site allows only that site. A batch allows its individual actions.
  const site = standingApprovalSite(effect, answer);
  if (site) return [{ matchKind: "site", matchValue: site }];
  if (effect.kind === "web_fetch") return [];
  try {
    const actions = storedBatchActions(effect.batchActions, effect.id) ?? [effect.kind];
    const tools = await currentBatchStandingApproval(
      tx,
      actions.filter((tool) => typeof tool !== "string" || toolAllowsStandingApproval(tool)),
    );
    return tools.map((tool) =>
      typeof tool === "string"
        ? { matchKind: "tool", matchValue: tool }
        : { matchKind: "connection_tool", matchValue: connectionToolRuleValue(tool) },
    );
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    reportJsonColumnOnce("Skipping standing approval for invalid batch actions", error.row);
    return [];
  }
}

/**
 * The actions this run's person allowed for the rest of it, as the rules Always allow would have
 * saved. They come from the run's own answered calls, so no other run has them. Denying an action
 * afterwards ends it.
 */
export async function taskApprovalRules(
  prisma: Pick<PrismaClient, "externalEffect" | "mcpServer" | "$queryRaw">,
  runId: string,
) {
  const allowed = await prisma.externalEffect.findMany({
    where: {
      runId,
      taskAllowedAt: { not: null },
      status: { in: ["approved", "executing", "completed", "uncertain"] },
    },
    select: { id: true, kind: true, request: true, batchActions: true, taskAllowedAt: true },
  });
  if (!allowed.some((effect) => effect.taskAllowedAt)) return [];
  const refused = await prisma.externalEffect.findMany({
    where: { runId, status: "denied" },
    select: {
      id: true,
      kind: true,
      request: true,
      batchActions: true,
      result: true,
      updatedAt: true,
    },
  });
  const targetKey = ({ matchKind, matchValue }: StandingTarget) =>
    `${matchKind}:${approvalRuleTargetKey(matchKind, matchValue)}`;
  const deniedAt = new Map<string, Date>();
  for (const effect of refused) {
    // A review's refusal and an expired card carry a result; only a person's denial has none.
    if (effect.result != null) continue;
    for (const target of await standingApprovalTargets(prisma, effect)) {
      const key = targetKey(target);
      const known = deniedAt.get(key);
      if (!known || known < effect.updatedAt) deniedAt.set(key, effect.updatedAt);
    }
  }
  const rules: Array<StandingTarget & { effect: "always_allow" }> = [];
  for (const { taskAllowedAt, ...effect } of allowed) {
    if (!taskAllowedAt) continue;
    for (const target of await standingApprovalTargets(prisma, effect)) {
      const denied = deniedAt.get(targetKey(target));
      if (!denied || denied < taskAllowedAt) rules.push({ effect: "always_allow", ...target });
    }
  }
  return rules;
}
