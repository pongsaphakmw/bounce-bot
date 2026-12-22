import { GOAL_CONDITION_MAX_LENGTH } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { extractForcedSkillName } from "../skills/agent-skill.js";
import { parseGoalCommand } from "./goal-command.js";

describe("parseGoalCommand", () => {
  it("sets a goal from the text after the command", () => {
    expect(parseGoalCommand("/goal every page of the site loads")).toEqual({
      kind: "set",
      condition: "every page of the site loads",
    });
  });

  it("takes a last verify line as the check command and keeps the lines before it", () => {
    expect(parseGoalCommand("/goal all tests pass\nand lint is clean\nverify: pnpm test")).toEqual({
      kind: "set",
      condition: "all tests pass\nand lint is clean",
      verifyCommand: "pnpm test",
    });
  });

  it.each(["verify: pnpm test\nlimit: $2.50", "Limit: 2,50\nverify: pnpm test"])(
    "takes a check command and a spending limit from the last lines: %j",
    (lines) => {
      expect(parseGoalCommand(`/goal all tests pass\n${lines}`)).toEqual({
        kind: "set",
        condition: "all tests pass",
        verifyCommand: "pnpm test",
        limitCents: 250,
      });
    },
  );

  it.each([
    ["/goal", { kind: "status" }],
    ["  /GOAL  ", { kind: "status" }],
    ["/goal clear", { kind: "clear" }],
    ["/goal stop", { kind: "clear" }],
    ["/goal Off", { kind: "clear" }],
    ["/goal resume", { kind: "resume" }],
    ["/goal resume\nlimit: 10", { kind: "resume", limitCents: 1000 }],
  ])("reads %j as a command about the goal already set", (text, command) => {
    expect(parseGoalCommand(text)).toEqual(command);
  });

  it.each([
    ["/goal verify: pnpm test", "no_condition"],
    [`/goal ${"x".repeat(GOAL_CONDITION_MAX_LENGTH + 1)}`, "condition_too_long"],
    ["/goal all tests pass\nlimit: a little", "limit_invalid"],
    ["/goal all tests pass\nlimit: 0", "limit_invalid"],
    ["/goal resume\nlimit:", "limit_invalid"],
  ])("refuses a goal it cannot set", (text, reason) => {
    expect(parseGoalCommand(text)).toEqual({ kind: "invalid", reason });
  });

  it.each(["set a goal for me", "/goals are nice", "see /goal"])(
    "leaves %j as an ordinary message",
    (text) => {
      expect(parseGoalCommand(text)).toBeNull();
    },
  );

  it("is never read as a skill named goal", () => {
    expect(extractForcedSkillName("/goal all tests pass")).toBeNull();
    expect(extractForcedSkillName("/goalkeeper drills")).toEqual({
      name: "goalkeeper drills",
      rest: "",
    });
  });
});
