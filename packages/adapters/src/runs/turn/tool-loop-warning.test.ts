import { describe, expect, it } from "vitest";
import type { LoopGuardStreak } from "./tool-loop.js";
import {
  advanceToolCallLoopGuard,
  isLoopGuardStopText,
  loopGuardStop,
  loopGuardStopText,
  toolResultFingerprint,
} from "./tool-loop.js";
import { advanceLoopWarning, NO_LOOP_WARNINGS } from "./tool-loop-note.js";

const ok = (text: string) => toolResultFingerprint({ content: [{ type: "text", text }] });
const no = (text = "permission denied") => toolResultFingerprint(undefined, new Error(text));

type Call = [name: string, args: object, result: string];

/**
 * Both halves of the guard over `responses`, one array of calls per model response: the warnings
 * by call number, and the call that stops the run, read the way the run loop reads them.
 */
function play(responses: Call[][]) {
  let streak: LoopGuardStreak = { key: undefined, count: 0 };
  let warnings = NO_LOOP_WARNINGS;
  const results = new Map<string, string>();
  const warned: Array<[call: number, warning: string]> = [];
  let call = 0;
  for (const [response, calls] of responses.entries()) {
    const finished: Array<[string, string]> = [];
    for (const [name, args, result] of calls) {
      call += 1;
      const previous = streak.executionId ? results.get(streak.executionId) : undefined;
      const guard = advanceToolCallLoopGuard(streak, name, args, previous, response);
      if (guard.streak !== streak) streak = { ...guard.streak, executionId: `${call}` };
      if (guard.stuck) return { warned, stoppedAt: call, streak };
      const next = advanceLoopWarning(warnings, { name, args, response, result });
      warnings = next.state;
      if (next.warning) warned.push([call, next.warning]);
      finished.push([`${call}`, result]);
    }
    for (const [id, result] of finished) results.set(id, result);
  }
  return { warned, stoppedAt: undefined, streak };
}

const times = (count: number, call: (n: number) => Call) =>
  Array.from({ length: count }, (_, n) => [call(n)]);
const word = (n: number) => String.fromCharCode(97 + (n % 26)).repeat(1 + Math.floor(n / 26));
const A: Call = ["read_file", { path: "a" }, no()];
const B: Call = ["shell", { command: "build" }, no()];
const C: Call = ["web_fetch", { url: "x" }, no()];

describe("healthy work is neither warned nor stopped", () => {
  const healthy: Array<[string, Call[][]]> = [
    [
      "polling whose answer changes",
      times(40, (n) => ["shell", { command: "cat log" }, ok(`${word(n)}`)]),
    ],
    [
      "polling two jobs whose answers change",
      times(40, (n) => ["shell", { job: n % 2 }, no(word(n))]),
    ],
    ["reading a file in chunks", times(20, (n) => ["read_file", { offset: n }, ok(word(n))])],
    ["paging through a site", times(20, (n) => ["web_fetch", { url: `page/${n}` }, ok(word(n))])],
    [
      "writing then testing while the test result changes",
      times(30, (n) =>
        n % 2
          ? ["shell", { command: "npm test" }, no(word(n))]
          : ["write_file", { path: "a" }, no()],
      ),
    ],
    [
      "writing then testing while the write succeeds",
      times(30, (n) =>
        n % 2
          ? ["shell", { command: "npm test" }, no()]
          : ["write_file", { path: "a" }, ok("saved")],
      ),
    ],
    [
      "many writes that all answer alike",
      times(20, (n) => ["write_file", { path: word(n) }, ok("ok")]),
    ],
    [
      "distinct failing calls in one response",
      [
        [A, B, C],
        [A, B, C],
        [A, B, C],
        [A, B, C],
      ],
    ],
    ["a script that tries two calls in turn", [[A, B, A, B, A, B, A, B]]],
    ["a script that repeats one failing call", [[A, A, A, A, A, A, A, A]]],
    ["two failing calls among changing ones", [[A], [B], [A], [["shell", {}, ok("1")]], [B], [A]]],
  ];

  it.each(healthy)("%s", (_name, responses) => {
    expect(play(responses)).toMatchObject({ warned: [], stoppedAt: undefined });
  });
});

describe("one call repeated", () => {
  it("is warned once on its third identical failure and still stopped at the sixth", () => {
    const run = play(times(10, () => A));
    expect(run.warned).toEqual([[3, expect.stringContaining("same failure 3 times in a row")]]);
    expect(run.stoppedAt).toBe(6);
  });

  it("is warned once half way when it keeps succeeding alike", () => {
    const run = play(times(30, () => ["shell", { command: "cat log" }, ok("running")]));
    expect(run.warned).toEqual([[13, expect.stringContaining("same result 13 times in a row")]]);
    expect(run.stoppedAt).toBe(25);
  });

  it("is warned once half way when one tool fails alike whatever its input", () => {
    const run = play(times(30, (n) => ["web_fetch", { url: word(n) }, no()]));
    expect(run.warned).toEqual([[13, expect.stringContaining("whatever the input")]]);
    expect(run.stoppedAt).toBe(25);
  });
});

describe("calls failing in turn", () => {
  it("warns after two passes and stops on the third", () => {
    const run = play(times(20, (n) => [A, B][n % 2]!));
    expect(run.warned).toEqual([[4, expect.stringContaining("sequence of 2 calls")]]);
    expect(run.stoppedAt).toBe(6);
    expect(loopGuardStop(run.streak)).toMatchObject({ kind: "cycle", count: 3 });
    const text = loopGuardStopText("Shell", run.streak);
    expect(text).toMatch(
      /^I got stuck calling Read file and Shell in turn with the same failures 3 times in a row/,
    );
    expect(isLoopGuardStopText(text)).toBe(true);
  });

  it("covers three calls", () => {
    const run = play(times(20, (n) => [A, B, C][n % 3]!));
    expect(run.warned).toEqual([[6, expect.stringContaining("sequence of 3 calls")]]);
    expect(run.stoppedAt).toBe(9);
    expect(loopGuardStopText("Web fetch", run.streak)).toContain(
      "calling Read file, Shell and Web fetch in turn",
    );
  });

  it("names one tool once", () => {
    const run = play(times(20, (n) => ["shell", { command: ["test", "build"][n % 2] }, no()]));
    expect(run.stoppedAt).toBe(6);
    expect(loopGuardStopText("Shell", run.streak)).toContain(
      "calling Shell in different ways in turn",
    );
  });

  it("covers a sequence with one call twice", () => {
    expect(play(times(20, (n) => [A, A, B][n % 3]!)).stoppedAt).toBe(9);
  });
});

it.each([
  "I got stuck calling Shell with the same input 6 times in a row without making progress, so I stopped early. Try rephrasing this, or ask me to try a different approach.",
  "I got stuck calling Shell with nearly the same input 25 times in a row without making progress, so I stopped early. Try rephrasing this, or ask me to try a different approach.",
  "I got stuck calling Message user with the same result 25 times in a row without making progress, so I stopped early. Try rephrasing this, or ask me to try a different approach.",
  "I got stuck calling Computer act with too many actions 4 times in a row without making progress, so I stopped early. Try rephrasing this, or ask me to try a different approach.",
])("still recognises a stop saved by an earlier release", (text) => {
  expect(isLoopGuardStopText(text)).toBe(true);
});
