import { expect, it, vi } from "vitest";
import { taskApprovalRules } from "./task-approvals.js";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 9, minute));

const effect = (id: string, fields: Record<string, unknown>) => ({
  id,
  kind: "COMPOSIO_MULTI_EXECUTE_TOOL",
  request: {},
  batchActions: null,
  result: null,
  ...fields,
});

function rulesFrom(allowed: unknown[], denied: unknown[]) {
  const findMany = vi.fn(async ({ where }: { where: { status: unknown } }) =>
    where.status === "denied" ? denied : allowed,
  );
  return taskApprovalRules({ externalEffect: { findMany } } as never, "run-1");
}

it("ends for the actions a person denied after allowing them, and for no others", async () => {
  const allowed = [
    effect("batch", { batchActions: ["NOTES_ADD", "NOTES_RENAME"], taskAllowedAt: at(5) }),
    effect("page", {
      kind: "web_fetch",
      request: { url: "https://docs.example.org/a?b=c" },
      taskAllowedAt: at(5),
    }),
  ];
  const rename = { effect: "always_allow", matchKind: "tool", matchValue: "NOTES_RENAME" };
  const add = { ...rename, matchValue: "NOTES_ADD" };
  const site = { effect: "always_allow", matchKind: "site", matchValue: "example.org" };
  const refusal = { kind: "notes_add", updatedAt: at(6) };

  await expect(rulesFrom(allowed, [])).resolves.toEqual([add, rename, site]);
  await expect(rulesFrom(allowed, [effect("denied", refusal)])).resolves.toEqual([rename, site]);
  // An expired card and a check's refusal carry a result, and a person's earlier denial was
  // followed by this answer.
  await expect(
    rulesFrom(allowed, [
      effect("expired", { ...refusal, result: { expired: true } }),
      effect("earlier", { ...refusal, updatedAt: at(4) }),
    ]),
  ).resolves.toEqual([add, rename, site]);
});
