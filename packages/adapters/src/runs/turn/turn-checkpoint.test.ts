import type { Api, Message, Model } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { locationSecrets } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { createRuntimeContextPolicy } from "../../runtime/context/runtime-context.js";
import {
  shortenToolResultPage,
  ToolResultRecovery,
} from "../../runtime/context/tool-result-recovery.js";
import { toolResultRecoveryNotice } from "../../runtime/context/tool-result-recovery.prompt.js";
import { resumeActions } from "./run-turn-pause.js";
import {
  restoreTurnCheckpoint,
  resumingTurnCheckpointCalls,
  serializeTurnCheckpoint,
} from "./turn-checkpoint.js";

const assistant = {
  role: "assistant",
  content: [
    { type: "thinking", thinking: "synthetic thought", thinkingSignature: "fixture-signature" },
    { type: "toolCall", id: "pending", name: "write_file", arguments: {} },
  ],
  api: "openai-completions",
  provider: "fixture",
  model: "first",
  stopReason: "toolUse",
  timestamp: 0,
} as Message;
const checkpoint = {
  version: 1 as const,
  provider: "fixture",
  model: "first",
  systemPrompt: "Stable system",
  pendingToolCallId: "pending",
  messages: [{ role: "user", content: "Fixture request", timestamp: 0 } as Message, assistant],
};

describe("turn checkpoint", () => {
  it("removes one-time positions from choice labels saved for resume", () => {
    const actions = [
      { id: "choice-1", label: "Near 45,5N" },
      { id: "choice-2", label: "Home" },
    ];
    expect(resumeActions(actions, locationSecrets("45.500"))).toEqual([
      { id: "choice-1", label: "Near [redacted]" },
      actions[1],
    ]);
    expect(resumeActions(actions)).toEqual(actions);
  });

  it.each(["ask_user", "use_tool"])("keeps a redacted %s waiting for its answer", (name) => {
    const turn = structuredClone(checkpoint);
    const message = turn.messages[1]!;
    if (message.role !== "assistant") throw new Error("expected assistant");
    const ask = { question: "Near 45.500?" };
    message.content = [
      {
        type: "toolCall",
        name,
        id: "pending",
        arguments: name === "ask_user" ? ask : { name: "ask_user", arguments: ask },
      },
    ];
    const blob = serializeTurnCheckpoint(turn, locationSecrets("45.500"));
    expect(blob).not.toContain("45.500");
    expect(
      resumingTurnCheckpointCalls(
        restoreTurnCheckpoint(blob, { provider: "fixture", id: "first" }),
      ),
    ).toMatchObject([{ id: "pending", name }]);
  });

  it("keeps reply metadata when the shared latitude rounds to one degree", () => {
    const reply = {
      version: 1,
      keptResultChars: 1,
      assembled: "Near 1.000",
      messageSegments: [{ latitude: 1 }, { kind: "steps", steps: [{ label: "Search", count: 1 }] }],
    };
    const blob = serializeTurnCheckpoint({ ...checkpoint, reply }, locationSecrets("1.000"));
    expect(JSON.parse(blob).reply).toEqual({
      version: 1,
      keptResultChars: 1,
      assembled: "Near [redacted]",
      messageSegments: [
        { latitude: "[redacted]" },
        { kind: "steps", steps: [{ label: "Search", count: 1 }] },
      ],
    });
  });

  it("round trips deterministically and preserves its original prefix", () => {
    const blob = serializeTurnCheckpoint(checkpoint);
    const first = restoreTurnCheckpoint(blob, { provider: "fixture", id: "first" });
    expect(first).toEqual(checkpoint);
    expect(JSON.stringify(first)).toBe(
      JSON.stringify(restoreTurnCheckpoint(blob, { provider: "fixture", id: "first" })),
    );
  });
  it("drops the aborted assistant tail while retaining the pending call", () => {
    const tail = { ...assistant, content: [], stopReason: "aborted" } as Message;
    expect(
      restoreTurnCheckpoint(
        serializeTurnCheckpoint({ ...checkpoint, messages: [...checkpoint.messages, tail] }),
        { provider: "fixture", id: "first" },
      ).messages,
    ).toEqual(checkpoint.messages);
  });
  it("drops signed reasoning on the same model after location redaction", () => {
    const turn = structuredClone(checkpoint);
    const message = turn.messages[1]!;
    if (message.role !== "assistant") throw new Error("expected an assistant message");
    message.content.unshift(
      { type: "thinking", thinking: "Near 45.5", thinkingSignature: "signed-position" },
      { type: "thinking", thinking: "Near 45.5", thinkingSignature: "reasoning_content" },
    );
    const blob = serializeTurnCheckpoint(turn, locationSecrets("45.500"));
    const restored = restoreTurnCheckpoint(blob, { provider: "fixture", id: "first" });
    expect(restored.messages[1]).toMatchObject({
      content: [
        { type: "thinking", thinking: "Near [redacted]", thinkingSignature: "reasoning_content" },
        { type: "toolCall", id: "pending" },
      ],
    });
  });
  it("strips thinking when the model changes", () => {
    const restored = restoreTurnCheckpoint(serializeTurnCheckpoint(checkpoint), {
      provider: "fixture",
      id: "second",
    });
    expect(JSON.stringify(restored.messages)).not.toContain("synthetic thought");
    expect(JSON.stringify(restored.messages)).toContain("pending");
  });
  it("replaces an expired recovery reference while keeping the connector preview", () => {
    const result: Message = {
      role: "toolResult",
      toolCallId: "comment-read",
      toolName: "get_comments",
      content: [
        { type: "text", text: `${toolResultRecoveryNotice("fixture-id")}\nComment preview` },
      ],
      timestamp: 0,
      isError: false,
    };
    const turn = { ...checkpoint, messages: [checkpoint.messages[0]!, result, assistant] };
    const { messages } = restoreTurnCheckpoint(JSON.stringify(turn), {
      provider: "fixture",
      id: "first",
    });
    expect(messages[1]).toMatchObject({
      content: [
        { type: "text", text: expect.stringContaining("now unavailable.]\nComment preview") },
      ],
    });
    expect(JSON.stringify(messages[1])).not.toContain("fixture-id");
  });
  it("omits meeting transcript evidence from new and previously saved checkpoints", () => {
    const transcript: Message = {
      role: "toolResult",
      toolCallId: "transcript-read",
      toolName: "read_meeting_transcript",
      content: [{ type: "text", text: "Fixture recorded speech" }],
      details: { transcript: "Fixture duplicate text" },
      timestamp: 0,
      isError: false,
    };
    const turn = { ...checkpoint, messages: [checkpoint.messages[0]!, transcript, assistant] };
    const serialized = serializeTurnCheckpoint(turn);
    expect(serialized).not.toContain("Fixture recorded speech");
    expect(serialized).not.toContain("Fixture duplicate text");
    const legacy = restoreTurnCheckpoint(JSON.stringify(turn), {
      provider: "fixture",
      id: "first",
    });
    expect(legacy.messages[1]).toMatchObject({
      role: "toolResult",
      toolCallId: "transcript-read",
      toolName: "read_meeting_transcript",
      content: [{ type: "text", text: expect.stringContaining("Read it again") }],
    });
    expect(JSON.stringify(legacy)).toBe(serialized);
    expect(transcript.content).toEqual([{ type: "text", text: "Fixture recorded speech" }]);
  });
  it.each(["retrieval", "current"] as const)(
    "restored results use the same newest-first budget and remain shortened on rebuild (%s)",
    (strategy) => {
      const messages: Message[] = [checkpoint.messages[0]!];
      for (let index = 0; index < 14; index++) {
        messages.push(
          {
            ...assistant,
            content: [
              {
                type: "toolCall",
                id: `page-${index}`,
                name: "connectors_execute_tool",
                arguments: {},
              },
            ],
          } as Message,
          {
            role: "toolResult",
            toolCallId: `page-${index}`,
            toolName: "connectors_execute_tool",
            content: [{ type: "text", text: `Page ${index} ${"0".repeat(9500)}` }],
            timestamp: index,
            isError: false,
          },
        );
      }
      messages.push(assistant, {
        role: "toolResult",
        toolCallId: "pending",
        toolName: "write_file",
        content: [{ type: "text", text: "done" }],
        timestamp: 0,
        isError: false,
      });
      const restored = restoreTurnCheckpoint(serializeTurnCheckpoint({ ...checkpoint, messages }), {
        provider: "fixture",
        id: "first",
      });
      const request = {
        runId: "fixture-run",
        botId: "fixture-bot",
        threadId: "fixture-thread",
        instructions: restored.systemPrompt,
        prompt: "Fixture request",
        tools: [],
        history: [],
        contextStrategy: strategy,
        turnCheckpoint: serializeTurnCheckpoint({ ...checkpoint, messages }),
        model: { provider: "fixture", id: "first" },
      } as AgentRunRequest;
      const policy = createRuntimeContextPolicy(request);
      const model = {
        provider: "fixture",
        id: "first",
        contextWindow: 80_000,
        maxTokens: 4096,
      } as Model<Api>;
      const prepared = policy.prepareContext(
        { systemPrompt: restored.systemPrompt, messages: restored.messages, tools: [] },
        model,
      );
      const results = prepared.messages.filter(
        (message) =>
          message.role === "toolResult" && message.toolName === "connectors_execute_tool",
      );
      expect(results).toHaveLength(14);
      const whole = results.map((message) => JSON.stringify(message.content).length > 9000);
      expect(whole.indexOf(true)).toBeGreaterThan(0);
      expect(whole).toEqual(whole.map((_, index) => index >= whole.indexOf(true)));
      expect(policy.getDecision()!.estimatedInputTokens).toBeLessThanOrEqual(80_000 - 4096);
      const rebuilt = policy.prepareContext(
        { systemPrompt: "Changed system", messages: restored.messages, tools: [] },
        { ...model, contextWindow: 200_000 },
      );
      for (const result of results) {
        if (result.role !== "toolResult" || JSON.stringify(result.content).length >= 9000) continue;
        expect(
          rebuilt.messages.find(
            (message) => message.role === "toolResult" && message.toolCallId === result.toolCallId,
          ),
        ).toEqual(result);
      }
    },
  );
  it("prunes restored stale screenshots through the existing context policy", () => {
    const messages: Message[] = [checkpoint.messages[0]!];
    for (let index = 0; index < 3; index++) {
      messages.push(
        {
          ...assistant,
          content: [
            { type: "toolCall", id: `shot-${index}`, name: "computer_observe", arguments: {} },
          ],
        } as Message,
        {
          role: "toolResult",
          toolCallId: `shot-${index}`,
          toolName: "computer_observe",
          details: { frameId: `frame-${index}` },
          content: [{ type: "image", data: "fixture-image", mimeType: "image/png" }],
          timestamp: index,
          isError: false,
        },
      );
    }
    const blob = serializeTurnCheckpoint({ ...checkpoint, messages });
    const restored = restoreTurnCheckpoint(blob, { provider: "fixture", id: "first" });
    const request = {
      runId: "fixture-run",
      botId: "fixture-bot",
      threadId: "fixture-thread",
      instructions: restored.systemPrompt,
      prompt: "Fixture request",
      tools: [],
      history: [],
      turnCheckpoint: blob,
      model: { provider: "fixture", id: "first", maxImagesPerPrompt: 1 },
    } as AgentRunRequest;
    const prepared = createRuntimeContextPolicy(request).prepareContext(
      { systemPrompt: restored.systemPrompt, messages: restored.messages, tools: [] },
      { provider: "fixture", id: "first", contextWindow: 80_000, maxTokens: 4096 } as Model<Api>,
    );
    const screenshots = prepared.messages.filter(
      (message) =>
        message.role === "toolResult" && message.content.some((part) => part.type === "image"),
    );
    expect(screenshots).toHaveLength(1);
    expect(screenshots[0]).toMatchObject({ toolCallId: "shot-2" });
  });
});

describe("pages of a kept result in a saved turn", () => {
  const coordinates = ["13.7563", "100.5018"];
  const model = { provider: "fixture", id: "first" };

  /** A run that shortened one long result and read two pages of it, one of them cut further. */
  function turn(filler: string) {
    const secret = "fixture-run-secret-value";
    const recovery = new ToolResultRecovery([secret]);
    const full = `${secret} ${filler} ${"Opening line. ".repeat(600)}`;
    recovery.offer("list", full);
    const id = /id "([^"]+)"/.exec(recovery.notice("list", full)!)![1]!;
    const first = recovery.read({ id });
    const second = shortenToolResultPage(
      recovery.read({ id, offset: JSON.parse(first).nextOffset }),
      512,
    )!;
    const pages = [first, second];
    const messages: Message[] = [
      checkpoint.messages[0]!,
      ...pages.map(
        (text, index): Message => ({
          role: "toolResult",
          toolCallId: `read-${index}`,
          toolName: "read_tool_result",
          content: [{ type: "text", text }],
          timestamp: 0,
          isError: false,
        }),
      ),
      assistant,
    ];
    return { saved: { ...checkpoint, messages, toolResults: recovery.kept }, pages, secret };
  }
  const texts = (blob: string) =>
    restoreTurnCheckpoint(blob, model).messages.flatMap((message) =>
      message.role === "toolResult" && message.content[0]?.type === "text"
        ? [message.content[0].text]
        : [],
    );
  const unavailable = "That tool result is unavailable in this attempt.";

  it("restores both pages byte for byte, over two restarts, and saves their text once", () => {
    const { saved, pages, secret } = turn("");
    const blob = serializeTurnCheckpoint(saved);
    expect(pages[0]).toContain("[redacted]");
    expect(blob).not.toContain(secret);
    expect(blob.match(/\[redacted\]/g)).toHaveLength(1);
    expect(texts(blob)).toEqual(pages);
    const again = serializeTurnCheckpoint(restoreTurnCheckpoint(blob, model));
    expect(again).toBe(blob);
    expect(texts(again)).toEqual(pages);
    expect(restoreTurnCheckpoint(blob, model).messages[1]).not.toHaveProperty("keptPage");
  });

  it("stays unavailable when the full text is gone", () => {
    const { saved } = turn("");
    const blob = JSON.parse(serializeTurnCheckpoint(saved));
    delete blob.toolResults;
    expect(texts(JSON.stringify(blob))).toEqual([unavailable, unavailable]);
  });

  // The executor saves what the runtime serialized once more, with the values it must redact.
  it("keeps a page dropped when the save redacts part of its result", () => {
    const { saved } = turn(`at ${coordinates.join(", ")}`);
    const first = serializeTurnCheckpoint(saved);
    for (const blob of [
      serializeTurnCheckpoint(saved, coordinates),
      serializeTurnCheckpoint(JSON.parse(first), coordinates),
    ]) {
      expect(blob).not.toContain(coordinates[0]);
      expect(texts(blob)).toEqual([unavailable, unavailable]);
    }
  });
});
