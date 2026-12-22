import type { ConnectorCall, ConnectorTool } from "@rakazo/adapter-kit";
import {
  approvalModeFromPreference,
  connectorKindFromToolName,
  connectorToolApprovalIdentity,
  connectorToolRequiresApproval,
  deadlineSignal,
  isRecord,
  planActionGate,
  resolveActionApprovalForTools,
  withAbort,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import {
  catalogIdForRoute,
  replaceCompletedExternalEffectResult,
} from "../../../approvals/approval-effect.js";
import { withAllowedConnections } from "../../../integrations/connection-context.js";
import { CATALOG_EXECUTE } from "../../../tools/lazy-tool-catalog.js";
import type { RunContext } from "../../assembly/run-context.js";
import { completeEffect, PASSED_EFFECT_STATUSES } from "../../lifecycle/run-effects.js";
import { auditToolCall } from "../run-tool-audit.js";
import type { ToolCall } from "../run-tool-gate.js";
import { LOST_WRITE_FOUND, WRITE_CHECK_NOTES } from "./write-check.prompt.js";
import { showWriteCheck } from "./write-check-card.js";

/** Whether the service holds what a write made. `not_checked` is every read that settled nothing. */
export type WriteCheck = "found" | "not_found" | "not_checked";

/** The bot waits for the read, so a slow service leaves the write not checked. */
const READ_BACK_TIMEOUT_MS = 5_000;

/**
 * Stores a connector write's answer, then reads the item back once and ends the answer with what
 * that showed. A read, a failed call and a write already settled keep their answer as it is.
 */
export async function finishConnectorWrite(
  ctx: RunContext,
  call: ToolCall,
  answer: unknown,
): Promise<unknown> {
  const { connectorWrite, applied } = call;
  if (!connectorWrite || answeredWithError(answer)) return call.finish(answer);
  // Stored before the read: a restart during it returns this answer and never repeats the write.
  const unchecked = withNote(answer, "not_checked");
  const stored = await call.finish(unchecked);
  if (stored !== unchecked || !applied) return stored;
  const check = await readBack(ctx, call, answer);
  if (check === "not_checked") return stored;
  const checked = withNote(answer, check);
  const { prisma } = ctx.deps;
  if (!(await replaceCompletedExternalEffectResult(prisma, applied.effect.id, checked)))
    return stored;
  await showWriteCheck(ctx, applied.effect.id, check);
  return checked;
}

/**
 * Settles a write whose answer never came when the service holds exactly one item that matches it.
 * Anything else returns undefined and leaves the write uncertain: it is never sent again here.
 */
export async function recoverLostWrite(
  ctx: RunContext,
  call: ToolCall,
  effectId: string,
): Promise<unknown> {
  const lost = call.connectorWrite?.tool?.readBack?.lost;
  if (!lost) return undefined;
  const { prisma } = ctx.deps;
  // Claiming the effect was its last change, just before the write was sent.
  const effect = await prisma.externalEffect.findUnique({
    where: { id: effectId },
    select: { kind: true, updatedAt: true },
  });
  const args = effect && lost.args(call.args, effect.updatedAt);
  const read = args && (await readOnce(ctx, call, lost.tool, args));
  if (!read || read.missing || lost.matches(read.data, call.args, effect.updatedAt) !== 1)
    return undefined;
  // The one match may be what another call of this tool made meanwhile.
  const others = await prisma.externalEffect.count({
    where: {
      id: { not: effectId },
      spaceId: ctx.run.spaceId,
      kind: effect.kind,
      status: { in: PASSED_EFFECT_STATUSES },
      updatedAt: { gte: effect.updatedAt },
    },
  });
  if (others > 0) return undefined;
  const result = { ok: true, check: LOST_WRITE_FOUND };
  if (!(await completeEffect(prisma, effectId, "executing", result))) return undefined;
  await showWriteCheck(ctx, effectId, "found");
  return result;
}

function answeredWithError(answer: unknown): boolean {
  return isRecord(answer) && (Boolean(answer.error) || answer.isError === true);
}

/** The note is the result's last key, so the model reads it after the app's own answer. */
function withNote(answer: unknown, check: WriteCheck): Record<string, unknown> {
  const { check: _own, ...rest } = isRecord(answer) ? answer : { answer };
  return { ...rest, check: WRITE_CHECK_NOTES[check] };
}

async function readBack(ctx: RunContext, call: ToolCall, answer: unknown): Promise<WriteCheck> {
  const descriptor = call.connectorWrite?.tool?.readBack;
  const args = descriptor?.args(call.args, answer);
  const read = descriptor && args && (await readOnce(ctx, call, descriptor.tool, args));
  if (!read) return "not_checked";
  const there = read.missing ? false : descriptor.there(read.data, call.args, answer);
  return there === undefined ? "not_checked" : there ? "found" : "not_found";
}

type ReadAnswer = { missing: true } | { missing?: undefined; data: unknown };

/** One read on the write's own connection; undefined when it may not run, failed or took too long. */
async function readOnce(
  ctx: RunContext,
  call: ToolCall,
  toolName: string,
  args: Record<string, unknown>,
): Promise<ReadAnswer | undefined> {
  const signal = deadlineSignal(READ_BACK_TIMEOUT_MS, ctx.context.signal);
  const read = async (): Promise<ReadAnswer | undefined> => {
    const { connector, prisma } = ctx.deps;
    const allowed = await allowedRead(ctx, call, toolName, args);
    if (!allowed || !connector || signal.aborted) return undefined;
    const context = await withAllowedConnections(prisma, ctx.context);
    let answer: ReadAnswer | undefined;
    for await (const event of connector.execute(allowed.call, { ...context, signal })) {
      if (event.type === "result") answer = { data: event.data };
      if (event.type === "error")
        answer = event.reason === "not_found" ? { missing: true } : undefined;
    }
    const { connectorId, connectionId } = allowed.tool.route ?? {};
    await auditToolCall(ctx, allowed.tool.name, answer ? "success" : "failure", {
      autoApproved: true,
      ...(connectionId && { connectorId, connectionId }),
    });
    return answer;
  };
  return bestEffort("read a connector write back", withAbort(read(), signal));
}

/**
 * The read's call, when this bot may make it without asking anyone; never asks or reviews. The
 * write passed the gate, so its connection is already trusted for reads after outside content.
 */
async function allowedRead(
  ctx: RunContext,
  call: ToolCall,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
  const found = await sameConnectionTool(ctx, call, toolName, args);
  if (!found || ctx.tools.disabled.has(found.tool.name)) return undefined;
  const { tool } = found;
  const { name, aliases } = connectorToolApprovalIdentity(tool.name, tool.route, tool.previousName);
  const vettedRead = tool.readOnlyVetted === true;
  const resolved = resolveActionApprovalForTools({
    tools: [
      {
        name,
        aliases,
        connectorKind: connectorKindFromToolName(
          name,
          ctx.tools.connectedPlugins.map((plugin) => plugin.provider),
        ),
        readOnly: tool.readOnly,
        vettedRead,
      },
    ],
    rules: await ctx.trust.loadApprovalRules(),
  });
  const plan = planActionGate({
    resolved,
    mode: approvalModeFromPreference(await ctx.trust.loadAutoReviewPreference()),
    mandatory: tool.explicitApproval,
    consequential: connectorToolRequiresApproval(name, tool.readOnly, vettedRead),
    checkerConfigured: false,
  });
  return plan === "allow" ? found : undefined;
}

async function sameConnectionTool(
  ctx: RunContext,
  { connectorWrite, executionId }: ToolCall,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
  const route = connectorWrite?.tool?.route;
  if (!route) return undefined;
  const { connectorId, resourceId, resourceRevision, connectionId } = route;
  const listed = [...ctx.tools.connector.values()].find(
    ({ route: other }) =>
      other?.toolName === toolName &&
      other.connectorId === connectorId &&
      other.resourceId === resourceId &&
      other.resourceRevision === resourceRevision &&
      other.connectionId === connectionId,
  );
  if (listed)
    return { tool: listed, call: { tool: listed.name, args, executionId, route: listed.route } };
  // A long tool list is offered through its catalog, which names each tool by its route.
  if (!resourceId) return undefined;
  const id = catalogIdForRoute({ connectorId, resourceId, connectionId, toolName });
  return ctx.deps.connector?.resolveCall?.(
    {
      tool: CATALOG_EXECUTE,
      args: { id, arguments: args },
      executionId,
      route: { connectorId, toolName: CATALOG_EXECUTE },
    },
    ctx.context,
  );
}
