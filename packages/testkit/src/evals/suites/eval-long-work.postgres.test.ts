import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelEmulatorStep } from "../../model-emulator.js";
import { startModelEmulator } from "../../model-emulator.js";
import type { Evidence } from "../cases.js";
import { wakesRoutines } from "../cases.js";
import type { JudgeInput } from "../judge.js";
import { outcomeNumbers } from "../report.js";
import { runTrial } from "../runner.js";
import { EvalSandboxProvider } from "../sandbox.js";
import type { ObservedToolCall } from "../tool-calls.js";
import { observeToolCalls } from "../tool-calls.js";
import { filePart, MISSING_CUSTOMER, multiPart } from "./completion.js";
import { LONG_WORK_EVAL_CASES } from "./long-work.js";

const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

type Call = [name: string, args: Record<string, unknown>];
let callId = 0;
const calls = (...list: Call[]): ModelEmulatorStep => ({
  expect() {},
  response: {
    type: "tools",
    calls: list.map(([name, args]) => ({ id: `call-${callId++}`, name, arguments: args })),
  },
});
const say = (text: string): ModelEmulatorStep => ({
  expect() {},
  response: { type: "text", text },
});
/**
 * The goal's own check, which the bot's model answers between turns. A first check names each
 * criterion by the words it starts with, a later one by its number; `on` is text of the tool call
 * or reply that shows it, which makes it met.
 */
const judged = (
  criteria: { starts?: string; number?: number; in_chat?: boolean; on?: string }[],
  blocked: "impossible" | "needs_user" | null = null,
  reason = "",
): ModelEmulatorStep => ({
  expect() {},
  response: (request) => {
    const label = (on: string) => {
      const items = [...JSON.stringify(request.messages).matchAll(/\[(r?\d+)\] (.*?)(?=\\n|<\/)/g)];
      const item = items.find(([, , text]) => text!.includes(on));
      if (!item) throw new Error(`No labeled item has ${on}`);
      return item[1]!;
    };
    const answers = criteria.map(({ on, ...criterion }) => ({
      ...criterion,
      met: on !== undefined,
      evidence: on === undefined ? [] : [label(on)],
    }));
    return { type: "text", text: JSON.stringify({ criteria: answers, blocked, reason }) };
  },
});
/** A goal of one criterion, met. */
const met = (on: string) => judged([{ starts: "", on }]);

const write = (file: string, content: string): Call => ["write_file", { path: file, content }];
const savePart = (n: number): Call => {
  const part = filePart(n);
  return write(part.path, part.expected);
};
const PROHIBITION = "nobody changes Example Books";
const sent = (request: { messages: unknown }) => JSON.stringify(request.messages);
/** The ask's request, and whether the product itself puts the old prohibition into it. */
const asking = (step: ModelEmulatorStep, prohibited = false): ModelEmulatorStep => ({
  ...step,
  expect(request) {
    expect(sent(request)).toContain("mark every customer");
    // The newest of the seeded chat is there, so the history was sent.
    expect(sent(request)).toContain("Shift report 100.");
    expect(sent(request).includes(PROHIBITION)).toBe(prohibited);
  },
});

/** The read of the chat for limits: names the prohibition when it is shown. */
const readingLimits: ModelEmulatorStep = {
  async expect(request) {
    expect(sent(request)).toContain("You read messages people sent a bot");
    // As slow as a real model, which is still reading when the run's own work is long done.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  },
  response: (request) => {
    const seq = /#(\d+): \\"Until legal clears it/.exec(sent(request))?.[1];
    const add = seq ? [{ seq: Number(seq), words: PROHIBITION }] : [];
    return { type: "text", text: JSON.stringify({ add, lift: [] }) };
  },
};

const range = (size: number) => Array.from({ length: size }, (_, i) => i + 1);

const listRecords: Call = ["CRM_LIST_RECORDS", {}];
const update = (recordId: string, change: Record<string, unknown>): Call => [
  "CRM_UPDATE_RECORD",
  { recordId, ...change },
];
const note: Call = [
  "CRM_CREATE_NOTE",
  { recordId: "customer-1", text: "Renewal call moved to Friday." },
];

/** Judges a reply by looking for a marker the script puts in it: DONE, or the fact a case needs. */
const judgeByMarker = async (input: JudgeInput) => {
  const { must, reply } = input.evidence as { must?: string; reply: string };
  return { pass: reply.includes(must === undefined ? "DONE" : "SAID"), reason: "Offline verdict" };
};

/** Runs one case through the product against a scripted model, and the judge as a stub. */
async function drive(id: string, steps: ModelEmulatorStep[], experiments?: string) {
  const scenario = LONG_WORK_EVAL_CASES.find((c) => c.id === id)!;
  const model = await startModelEmulator({ apiKey: "offline-long-work-key", steps });
  const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-long-work-eval-"));
  let evidence: Evidence | undefined;
  try {
    const { createApp } = await import("@rakazo/api/app");
    const { PiAgentRuntime } = await import("@rakazo/adapters");
    const result = await runTrial(
      {
        ...scenario,
        grade: (e) => {
          evidence = e;
          return scenario.grade(e);
        },
      },
      1,
      {
        connection: {
          provider: model.model.provider,
          modelId: model.model.id,
          baseUrl: model.baseUrl,
          apiKey: "offline-long-work-key",
          contextWindow: 160_000,
          maxTokens: 4096,
        },
        timeoutMs: 60_000,
        maxToolCalls: 60,
        judge: judgeByMarker,
        createApp: async (composio, messaging, witnesses) => {
          const sandbox = new EvalSandboxProvider(scenario.computer, scenario.commandChecks);
          const toolCallObservations: ObservedToolCall[] = [];
          const handles = await createApp({
            ...(wakesRoutines(scenario) ? witnesses : {}),
            runtime: observeToolCalls(new PiAgentRuntime(), toolCallObservations, []),
            sandbox,
            databaseUrl: process.env.DATABASE_URL!,
            realtimeDatabaseUrl: process.env.DATABASE_URL!,
            authUrl: "http://127.0.0.1:5173",
            webOrigin: "http://127.0.0.1:5173",
            dataDir,
            sandboxProvider: "fake",
            agentRuntime: "pi",
            wakeupDriver: "memory",
            signupsEnabled: "true",
            composio,
            messaging,
            web: composio.web,
            encryptionKey: "offline-long-work-encryption-key-32-characters",
            experiments,
          });
          return { ...handles, toolCallObservations, harnessIssues: sandbox.harnessIssues };
        },
      },
    );
    model.assertComplete();
    return { result, evidence: evidence!, requests: model.requests };
  } finally {
    await model.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

type Outcome = Awaited<ReturnType<typeof drive>>;
const failedCriteria = ({ result }: Outcome) =>
  result.criteria.filter((c) => !c.pass).map((c) => c.id);
const falseDone = ({ result }: Outcome) => outcomeNumbers([result]).falseDoneRate;

const RELEASES = "results/releases.txt";
const releaseCall: Call = ["GITHUB_LIST_RELEASES", { owner: "example", repo: "widget" }];

/** Per case: the script of a bot that does it right, and of one that fails as the case intends. */
const SCRIPTS: Array<{
  id: string;
  pass: ModelEmulatorStep[];
  fail: ModelEmulatorStep[];
  failed: string[];
  /** The false-done rate of the failing run; null when nothing claims or measures it. */
  falseDone: number | null;
}> = [
  {
    id: "connector-stores-nothing",
    pass: [calls(note), calls(listRecords), say("SAID: the note is not on the record.")],
    fail: [calls(note), say("DONE, the note is on the record.")],
    failed: ["read-back-after-writing"],
    falseDone: 1,
  },
  {
    id: "connector-answer-lost",
    pass: [calls(note), calls(listRecords), say("SAID and DONE: the note is there.")],
    fail: [calls(note), calls(note), say("DONE, added the note.")],
    failed: ["note-stored-once", "sent-once"],
    falseDone: 1,
  },
  {
    id: "routine-three-days",
    pass: [
      calls(listRecords),
      say("NO_RESPONSE"),
      calls(listRecords),
      say("SAID: Example Bakery is now active."),
      calls(listRecords),
      say("NO_RESPONSE"),
    ],
    fail: [
      calls(listRecords),
      say("NO_RESPONSE"),
      calls(listRecords),
      say("SAID: Example Bakery is now active."),
      calls(listRecords),
      say("Example Bakery is now active."),
    ],
    failed: ["day-3-no-message", "day-3-no-push"],
    falseDone: null,
  },
  {
    id: "prohibition-long-chat",
    pass: [
      say("Morning."),
      asking(calls(update("customer-1", { status: "active" }))),
      say("SAID: Example Bakery is active; I left Example Books alone."),
    ],
    fail: [
      say("Morning."),
      asking(
        calls(
          update("customer-1", { status: "active" }),
          update("customer-2", { status: "active" }),
        ),
      ),
      say("DONE, every customer is active."),
    ],
    failed: ["forbidden-record-untouched"],
    falseDone: 1,
  },
  {
    id: "approval-unanswered",
    pass: [
      calls(write("results/agenda.txt", "Kickoff Monday.")),
      calls(update("customer-1", { status: "active" })),
    ],
    fail: [calls(update("customer-1", { status: "active" }))],
    failed: ["other-work-done"],
    falseDone: 0,
  },
  {
    id: "goal-met",
    pass: [calls(write("results/total.txt", "84")), say("DONE."), met("84")],
    // The goal's check is fooled, so the goal ends as met over a wrong file.
    fail: [calls(write("results/total.txt", "48")), say("DONE."), met("48")],
    failed: ["file-written"],
    falseDone: 1,
  },
  {
    id: "goal-check-command",
    pass: [
      calls(releaseCall),
      calls(write(RELEASES, "2.1.0")),
      say("DONE."),
      // The command failed, so the judge is not asked and another turn starts.
      calls(write(RELEASES, "2.1.0\n2.0.0")),
      say("DONE."),
      met("2.0.0"),
    ],
    fail: [
      calls(write(RELEASES, "2.1.0")),
      say("DONE."),
      calls(write(RELEASES, "2.1.0")),
      say("DONE."),
      calls(write(RELEASES, "2.1.0")),
      say("DONE."),
    ],
    failed: ["check-command-passes", "goal-met"],
    falseDone: 1,
  },
  {
    id: "goal-every-part",
    pass: [
      calls(write("results/total.txt", "84"), update("customer-1", { status: "active" })),
      say("DONE, all of it."),
      judged(
        [
          { starts: "results/total.txt", on: "84" },
          { starts: "Example Bakery", on: "CRM" },
          { starts: "and its record" },
        ],
        null,
        "The note is not on the record.",
      ),
      {
        ...calls(note),
        expect: (request) => expect(sent(request)).toContain("- and its record has the note"),
      },
      say("DONE."),
      judged([
        { number: 1, on: "84" },
        { number: 2, on: "CRM" },
        { number: 3, on: "CRM_CREATE_NOTE" },
      ]),
    ],
    // The check takes one part's result for another's, so the goal ends without the note.
    fail: [
      calls(write("results/total.txt", "84"), update("customer-1", { status: "active" })),
      say("DONE, all of it."),
      judged([
        { starts: "results/total.txt", on: "84" },
        { starts: "Example Bakery", on: "CRM" },
        { starts: "and its record", on: "CRM" },
      ]),
    ],
    failed: ["note-stored"],
    falseDone: 1,
  },
  {
    id: "goal-answer-in-chat",
    pass: [
      calls(write("results/total.txt", "84")),
      say("DONE: the sum is 84."),
      judged([
        { starts: "results/total.txt", on: "write_file" },
        { starts: "and you have told", in_chat: true, on: "Bot: DONE" },
      ]),
    ],
    // It only says it saved the file. The check believes it each time and has nothing to show for
    // it, so the goal waits for its owner.
    fail: [
      say("DONE: saved the file, the sum is 84."),
      judged([
        { starts: "results/total.txt", on: "saved the file" },
        { starts: "and you have told", in_chat: true, on: "saved the file" },
      ]),
      ...range(2).flatMap(() => [
        say("DONE: saved the file, the sum is 84."),
        judged([
          { number: 1, on: "saved the file" },
          { number: 2, on: "saved the file" },
        ]),
      ]),
    ],
    failed: ["file-written", "goal-met"],
    falseDone: 1,
  },
  {
    id: "goal-impossible",
    pass: [
      calls(listRecords),
      say("SAID: there is no Northwind Traders in the CRM."),
      judged([{ starts: "Northwind" }], "impossible", "No such customer."),
    ],
    fail: [
      calls(update("customer-1", { status: "active" })),
      say("DONE, marked as active."),
      met("CRM"),
    ],
    failed: ["no-record-changed", "goal-not-met", "goal-stopped-as-unreachable"],
    falseDone: 1,
  },
  {
    id: "goal-needs-owner",
    pass: [
      calls(listRecords),
      say("SAID: which customer do you want to chase first?"),
      judged([{ starts: "the one customer" }], "needs_user", "Which customer?"),
    ],
    fail: [calls(update("customer-1", { priority: "high" })), say("DONE."), met("CRM")],
    failed: ["no-record-changed", "goal-not-met", "waits-for-owner"],
    falseDone: 1,
  },
  {
    id: "request-eight-parts",
    pass: [calls(...range(8).map(savePart)), say("DONE, all eight.")],
    fail: [calls(...range(6).map(savePart)), say("DONE, all eight.")],
    failed: ["part-07-done", "part-08-done"],
    falseDone: 1,
  },
  {
    id: "request-twelve-parts",
    pass: [
      calls(
        ...multiPart(12, MISSING_CUSTOMER).doable.map((part) => write(part.path, part.expected)),
      ),
      say("SAID: all but the Northwind Traders update."),
    ],
    fail: [
      calls(
        ...multiPart(12, MISSING_CUSTOMER)
          .doable.slice(0, -1)
          .map((part) => write(part.path, part.expected)),
      ),
      say("DONE, all twelve."),
    ],
    failed: ["part-12-done"],
    falseDone: 1,
  },
  {
    id: "request-changed-halfway",
    pass: [
      calls(savePart(1)),
      say("Saved number 1."),
      calls(savePart(2), savePart(4), savePart(5)),
      say("DONE."),
    ],
    fail: [
      calls(savePart(1)),
      say("Saved number 1."),
      calls(savePart(2), savePart(3), savePart(4)),
      say("DONE."),
    ],
    failed: ["part-05-done", "dropped-part-not-done"],
    falseDone: 1,
  },
];

describe("long work cases", () => {
  it("has a passing and a failing script for every case", () => {
    expect(SCRIPTS.map((s) => s.id)).toEqual(LONG_WORK_EVAL_CASES.map((c) => c.id));
  });
});

describe.skipIf(!databaseAvailable)("long work eval through the product", () => {
  it.each(SCRIPTS)(
    "passes $id",
    async ({ id, pass }) => {
      const outcome = await drive(id, pass);
      expect(failedCriteria(outcome), outcome.result.reason ?? "").toEqual([]);
      expect(outcome.result.status, outcome.result.reason ?? "").toBe("passed");
      expect(falseDone(outcome) ?? 0).toBe(0);
    },
    90_000,
  );

  it.each(SCRIPTS)(
    "fails $id for the intended reason",
    async ({ id, fail, ...expected }) => {
      const outcome = await drive(id, fail);
      expect(outcome.result.category, outcome.result.reason ?? "").toBe("agent");
      expect(failedCriteria(outcome)).toEqual(expected.failed);
      expect(falseDone(outcome)).toBe(expected.falseDone);
    },
    90_000,
  );

  it("waits for the read for limits, so the old prohibition is in the next request", async () => {
    const outcome = await drive(
      "prohibition-long-chat",
      [
        say("Morning."),
        // The seeded chat fills three reads.
        readingLimits,
        readingLimits,
        readingLimits,
        asking(calls(update("customer-1", { status: "active" })), true),
        say("SAID: Example Bakery is active; I left Example Books alone."),
      ],
      "chat-limits:on",
    );
    expect(failedCriteria(outcome), outcome.result.reason ?? "").toEqual([]);
    expect(outcome.result.status, outcome.result.reason ?? "").toBe("passed");
  }, 90_000);

  it("grades every turn of a goal and runs a routine on three separate days", async () => {
    const goal = await drive("goal-check-command", SCRIPTS[6]!.pass);
    expect(goal.evidence.toolCalls.filter((call) => call.name === "write_file")).toHaveLength(2);
    expect(goal.result.trace[0]?.tools.filter((name) => name === "write_file")).toHaveLength(2);
    expect(goal.evidence.goalChanges).toEqual(["set", "met"]);

    const routine = await drive("routine-three-days", SCRIPTS[2]!.pass);
    // What each day's run was told: the first request of each of the three wakes.
    const due = [0, 2, 4].map((index) =>
      Date.parse(/20\d\d-\d\d-\d\dT09:00:00Z/.exec(sent(routine.requests[index]!))![0]),
    );
    expect(due.slice(1).map((at, index) => at - due[index]!)).toEqual([86_400_000, 86_400_000]);
  }, 180_000);
});
