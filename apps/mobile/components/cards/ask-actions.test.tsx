// @vitest-environment jsdom

import type { MenuComponentProps } from "@expo/ui/community/menu";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Pressable: ({
    children,
    accessibilityLabel,
    accessibilityState,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
    onPress?: () => void;
  }) =>
    createElement(
      "button",
      {
        type: "button",
        "aria-label": accessibilityLabel,
        "aria-pressed": accessibilityState?.selected ? "true" : "false",
        onClick: onPress,
      },
      children,
    ),
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  TextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
    onSubmitEditing,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (text: string) => void;
    onSubmitEditing?: () => void;
  }) =>
    createElement("input", {
      "aria-label": accessibilityLabel,
      value: value ?? "",
      onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value),
      onKeyDown: (event: { key: string }) => {
        if (event.key === "Enter") onSubmitEditing?.();
      },
    }),
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({ actions, onPressAction }: MenuComponentProps) =>
    actions.map(({ id, title }) =>
      createElement(
        "button",
        {
          key: id,
          type: "button",
          onClick: () => onPressAction?.({ nativeEvent: { event: id! } }),
        },
        title,
      ),
    ),
}));
vi.mock("../../lib/api/api", () => ({ selectedSpaceId: () => undefined }));
vi.mock("../../lib/query/query", () => ({ queryClient: {}, rpcQuery: vi.fn() }));
vi.mock("../../lib/native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../native/native-action-button", () => ({
  NativeActionButton: ({ label }: { label: string }) =>
    createElement("button", { type: "button" }, label),
}));

import { AskActions } from "./AskActions";
import { AskTitle } from "./AskTitle";
import { formatApprovalAnswer, SettledApprovalRow } from "./SettledApprovalRow";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("offers Always allow only when the approval card does", async () => {
  const actions = [
    { id: "allow", label: "Allow once" },
    { id: "always", label: "Always allow this tool" },
    { id: "deny", label: "Deny" },
  ];
  const show = (shown: typeof actions) =>
    act(async () =>
      root.render(<AskActions actions={shown} approval onAnswer={async () => undefined} />),
    );
  const labels = () => [...container.querySelectorAll("button")].map((item) => item.textContent);
  await show(actions);
  expect(labels()).toEqual(["Allow once", "Always allow this tool", "Deny"]);
  await show(actions.filter((action) => action.id !== "always"));
  expect(labels()).toEqual(["Allow once", "Deny"]);
});

it("puts the wider Always allow in the title's menu when the card also offers this task", async () => {
  const block = {
    kind: "ask" as const,
    approvalEffectId: "effect-1",
    text: "Allow Notes add page?",
    status: "pending" as const,
    forTask: "offered" as const,
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow this tool" },
      { id: "deny", label: "Deny" },
    ],
  };
  const onAnswer = vi.fn(async () => undefined);
  await act(async () =>
    root.render(
      <>
        <AskTitle block={block} muted={false} textProps={{}} onAnswer={onAnswer} />
        <AskActions actions={block.actions} approval forTask="offered" onAnswer={onAnswer} />
      </>,
    ),
  );
  const buttons = [...container.querySelectorAll("button")];
  expect(buttons.map((item) => item.textContent)).toEqual([
    "Always allow this tool",
    "Approval settings…",
    "Allow once",
    "Allow for this task",
    "Deny",
  ]);
  await act(async () => buttons[0]!.click());
  expect(onAnswer).toHaveBeenCalledWith("always");
  expect(formatApprovalAnswer("allow", block.actions, true, "allowed")).toBe(
    "Allowed for this task",
  );
});

it("titles an approval by what it does, before and after its answer", async () => {
  const block = {
    kind: "ask" as const,
    approvalEffectId: "effect-1",
    text: "Allow Notes add page?",
    outcome: {
      action: { kind: "create_note" as const, title: "Packing" },
      tool: "Notes add page",
    },
    status: "pending" as const,
  };
  const words = () =>
    [...container.querySelectorAll("span")].map((item) =>
      item.textContent?.replace(/[\u2068\u2069]/g, ""),
    );
  await act(async () => root.render(<AskTitle block={block} muted={false} textProps={{}} />));
  expect(words()).toEqual(["Create the note “Packing”?", "Notes add page"]);

  await act(async () =>
    root.render(
      <SettledApprovalRow
        messageId="message-1"
        askBlock={{ ...block, status: "answered", answer: "allow" }}
        statusLabel="Allowed once"
        tokens={{} as never}
        actionProps={{} as never}
      />,
    ),
  );
  expect(words()).toEqual(["Create the note “Packing”", "Allowed once"]);
});

it("lists a question's options as rows and marks the chosen one", async () => {
  const onAnswer = vi.fn(async () => undefined);
  const actions = [
    { id: "research", label: "Research markets" },
    { id: "draft", label: "Draft emails" },
  ];
  await act(async () =>
    root.render(<AskActions actions={actions} approval={false} onAnswer={onAnswer} />),
  );
  const rows = () => [...container.querySelectorAll("button")];
  expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual([
    "Research markets",
    "Draft emails",
    "Something else",
  ]);
  await act(async () => rows()[1]?.click());
  expect(onAnswer).toHaveBeenCalledWith("draft");

  await act(async () =>
    root.render(
      <AskActions
        actions={actions}
        approval={false}
        disabled
        selectedAnswer="draft"
        onAnswer={onAnswer}
      />,
    ),
  );
  expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual(["Draft emails"]);
  expect(rows().map((row) => row.getAttribute("aria-pressed"))).toEqual(["true"]);

  await act(async () =>
    root.render(
      <AskActions
        actions={actions}
        approval={false}
        disabled
        selectedAnswer="something typed in the chat"
        answerIsSeparate
        onAnswer={onAnswer}
      />,
    ),
  );
  expect(rows().map((row) => row.getAttribute("aria-pressed"))).toEqual(["false", "false"]);
});

it("lets the user type a custom answer via Something else", async () => {
  const onAnswer = vi.fn(async () => undefined);
  const actions = [
    { id: "research", label: "Research markets" },
    { id: "draft", label: "Draft emails" },
  ];
  await act(async () =>
    root.render(<AskActions actions={actions} approval={false} onAnswer={onAnswer} />),
  );

  const other = container.querySelector<HTMLButtonElement>('button[aria-label="Something else"]');
  expect(other).not.toBeNull();
  await act(async () => other!.click());

  const input = container.querySelector<HTMLInputElement>('input[aria-label="Something else"]');
  expect(input).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "Track weekly metrics");
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
  expect(send).not.toBeNull();
  await act(async () => send!.click());

  expect(onAnswer).toHaveBeenCalledWith("Track weekly metrics");
});
