// @vitest-environment jsdom

import type { SearchProviderSettingsView } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => `${text}${values[index - 1] ?? ""}${part}`),
    i18n: { locale: "en" },
  }),
}));

vi.mock("@rakazo/ui-web", () => ({
  Button: ({ children, ...props }: React.ComponentProps<"button">) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  Command: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CommandEmpty: () => null,
  CommandGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CommandItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  ),
  CommandList: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Disclosure: ({ summary, children }: { summary: ReactNode; children?: ReactNode }) => (
    <div>
      <span>{summary}</span>
      {children}
    </div>
  ),
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onClick,
    disabled,
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ render }: { render?: ReactNode }) => <>{render}</>,
  Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FieldLabel: ({ children, ...props }: React.ComponentProps<"label">) => (
    <label htmlFor={props.htmlFor} {...props}>
      {children}
    </label>
  ),
  Input: (props: React.ComponentProps<"input">) => <input {...props} />,
  OptionSelect: ({
    value,
    options,
    onValueChange,
    disabled,
    "data-testid": testId,
  }: {
    value: string | null;
    options: readonly { value: string; label: string }[];
    onValueChange: (value: string) => void;
    disabled?: boolean;
    "data-testid"?: string;
  }) => (
    <div data-testid={testId} data-value={value ?? ""}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          disabled={disabled}
          data-option-value={opt.value}
          onClick={() => onValueChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  ),
  Popover: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ render }: { render?: ReactNode }) => <>{render}</>,
  SectionHeading: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Spinner: () => <span data-testid="spinner" />,
}));

vi.mock("../../components/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
    confirmLabel,
  }: {
    open?: boolean;
    onConfirm: () => void;
    confirmLabel: ReactNode;
  }) =>
    open ? (
      <button type="button" data-testid="confirm-disconnect" onClick={onConfirm}>
        {confirmLabel}
      </button>
    ) : null,
}));

const { mockState, rpcMock } = vi.hoisted(() => {
  const initialView: SearchProviderSettingsView = {
    primary: null,
    fallbacks: [],
    deploymentDefault: "keyless-http",
    connections: [],
  };
  const mockState = { view: initialView };
  const rpcMock = {
    searchProviders: {
      get: vi.fn(async () => mockState.view),
      connect: vi.fn(async (input: { provider: "brave" | "firecrawl" | "serpapi" }) => {
        const next: SearchProviderSettingsView = {
          ...mockState.view,
          primary: mockState.view.primary ?? input.provider,
          connections: [
            ...mockState.view.connections.filter((c) => c.provider !== input.provider),
            {
              id: `conn-${input.provider}`,
              provider: input.provider,
              baseUrl: null,
              engine: null,
              updatedAt: "2026-11-28T00:00:00.000Z",
            },
          ],
        };
        mockState.view = next;
        return next;
      }),
      disconnect: vi.fn(async (input: { provider: "brave" | "firecrawl" | "serpapi" }) => {
        const remaining = [mockState.view.primary, ...mockState.view.fallbacks].filter(
          (p): p is NonNullable<typeof p> => Boolean(p) && p !== input.provider,
        );
        const next: SearchProviderSettingsView = {
          ...mockState.view,
          primary: remaining[0] ?? null,
          fallbacks: remaining.slice(1),
          connections: mockState.view.connections.filter((c) => c.provider !== input.provider),
        };
        mockState.view = next;
        return next;
      }),
      setChoices: vi.fn(
        async (input: {
          primary: SearchProviderSettingsView["primary"];
          fallbacks: SearchProviderSettingsView["fallbacks"];
        }) => {
          const next: SearchProviderSettingsView = {
            ...mockState.view,
            primary: input.primary,
            fallbacks: input.fallbacks,
          };
          mockState.view = next;
          return next;
        },
      ),
    },
  };
  return { mockState, rpcMock };
});

vi.mock("../../lib/query/rpc", () => ({
  rpc: rpcMock,
  createSpaceRpc: () => rpcMock,
  rpcForSpace: () => rpcMock,
  selectedSpaceId: () => "space-1",
}));

import { QueryUserProvider } from "../../lib/query/query";
import { SearchProviderSettingsPanel } from "./SearchProviderSettingsPanel";

beforeEach(() => {
  mockState.view = {
    primary: null,
    fallbacks: [],
    deploymentDefault: "keyless-http",
    connections: [],
  };
  vi.clearAllMocks();
});

it("lists Brave Search, Firecrawl, and SerpAPI and connects a provider with an API key", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(container);

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <QueryUserProvider value="user-1">
          <SearchProviderSettingsPanel />
        </QueryUserProvider>
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() =>
    expect(container.querySelector('[data-testid="search-provider-item-brave"]')).not.toBeNull(),
  );
  expect(container.querySelector('[data-testid="search-provider-item-firecrawl"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="search-provider-item-serpapi"]')).not.toBeNull();

  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('[data-testid="search-provider-action-brave"]')!
      .click();
  });

  const input = container.querySelector<HTMLInputElement>(
    '[data-testid="search-provider-api-key-input"]',
  )!;
  expect(input).not.toBeNull();

  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "brave-test-key");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await act(async () => {
    container
      .querySelector<HTMLFormElement>('[data-testid="search-provider-connection-form"]')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  expect(rpcMock.searchProviders.connect).toHaveBeenCalledWith({
    provider: "brave",
    apiKey: "brave-test-key",
  });

  await act(async () => {
    root.unmount();
  });
  container.remove();
});
