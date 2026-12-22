import { expect, it, vi } from "vitest";
import type { CheckCommandDeps } from "./computer-check-command.js";
import { CheckCommandUnavailable, runCheckCommand } from "./computer-check-command.js";

it("runs nothing on a private bot's shared computer when the member has none of their own", async () => {
  const execute = vi.fn();
  const provision = vi.fn();
  const deps = {
    prisma: {
      bot: {
        findUnique: async () => ({
          id: "bot-1",
          spaceId: "space-1",
          conversationMode: "private",
          disabledBuiltinTools: [],
          computer: { id: "computer-1", kind: "desktop", scope: "dedicated" },
        }),
      },
    },
    sandbox: { describe: () => ({ capabilities: {} }), execute, provision },
  } as unknown as CheckCommandDeps;
  const check = runCheckCommand(
    deps,
    { spaceId: "space-1", userId: "user-1", botId: "bot-1" },
    "pnpm test",
    { timeoutMs: 1_000, operation: "goal_check" },
  );
  await expect(check).rejects.toBeInstanceOf(CheckCommandUnavailable);
  await expect(check).rejects.toThrow("off in private chats");
  expect(provision).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it("runs nothing for a bot whose shell is turned off", async () => {
  const execute = vi.fn();
  const provision = vi.fn();
  const deps = {
    prisma: {
      bot: {
        findUnique: async () => ({
          id: "bot-1",
          disabledBuiltinTools: ["shell"],
          computer: { id: "computer-1", kind: "docker", scope: "dedicated" },
        }),
      },
    },
    sandbox: { describe: () => ({ capabilities: {} }), execute, provision },
  } as unknown as CheckCommandDeps;
  const check = runCheckCommand(
    deps,
    { spaceId: "space-1", userId: "user-1", botId: "bot-1" },
    "cat ~/.cookies",
    { timeoutMs: 1_000, operation: "goal_check" },
  );
  await expect(check).rejects.toBeInstanceOf(CheckCommandUnavailable);
  await expect(check).rejects.toThrow("shell is turned off");
  expect(provision).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});
