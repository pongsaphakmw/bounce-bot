import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ConnectableSearchProviderId,
  SearchProviderChoiceId,
  SearchProviderConnection,
  SearchProviderSettingsView,
} from "@rakazo/contracts";
import { CONNECTABLE_SEARCH_PROVIDER_IDS, MAX_SEARCH_PROVIDER_FALLBACKS } from "@rakazo/contracts";
import {
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  Disclosure,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  FieldLabel,
  Input,
  OptionSelect,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SectionHeading,
  Spinner,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plus, X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

type SaveInput =
  | {
      kind: "connect";
      provider: ConnectableSearchProviderId;
      apiKey: string;
      baseUrl: string;
      engine: string;
    }
  | { kind: "disconnect"; provider: ConnectableSearchProviderId }
  | {
      kind: "setChoices";
      primary: SearchProviderChoiceId | null;
      fallbacks: SearchProviderChoiceId[];
    };

type ProviderMeta = {
  id: ConnectableSearchProviderId;
  name: string;
  keyPlaceholder: string;
  advancedField: "baseUrl" | "engine";
  advancedPlaceholder: string;
};

const PROVIDERS: readonly ProviderMeta[] = [
  {
    id: "brave",
    name: "Brave Search",
    keyPlaceholder: "BSA...",
    advancedField: "baseUrl",
    advancedPlaceholder: "https://api.search.brave.com/res/v1/web/search",
  },
  {
    id: "firecrawl",
    name: "Firecrawl",
    keyPlaceholder: "fc-...",
    advancedField: "baseUrl",
    advancedPlaceholder: "https://api.firecrawl.dev",
  },
  {
    id: "serpapi",
    name: "SerpAPI",
    keyPlaceholder: "Your SerpAPI key",
    advancedField: "engine",
    advancedPlaceholder: "google",
  },
];

const DEFAULT_VALUE = "__default__";

export function SearchProviderSettingsPanel({
  onBusyChange,
}: {
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const viewKey = queries.searchProviders.get.queryKey();
  const settingsQuery = useQuery(queries.searchProviders.get.queryOptions());
  const data = settingsQuery.data;

  const [editingProvider, setEditingProvider] = useState<ConnectableSearchProviderId | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [engine, setEngine] = useState("");
  const [confirmDisconnect, setConfirmDisconnect] = useState<ConnectableSearchProviderId | null>(
    null,
  );
  const [fallbackMenuOpen, setFallbackMenuOpen] = useState(false);

  const apiKeyInputId = useId();
  const advancedInputId = useId();

  const save = useSave<SaveInput, SearchProviderSettingsView>({
    save: async (input, rpc) => {
      if (input.kind === "connect") {
        return rpc.searchProviders.connect({
          provider: input.provider,
          ...(input.apiKey.trim() ? { apiKey: input.apiKey.trim() } : {}),
          ...(input.baseUrl.trim() ? { baseUrl: input.baseUrl.trim() } : {}),
          ...(input.engine.trim() ? { engine: input.engine.trim() } : {}),
        });
      }
      if (input.kind === "disconnect") {
        return rpc.searchProviders.disconnect({ provider: input.provider });
      }
      return rpc.searchProviders.setChoices({
        primary: input.primary,
        fallbacks: input.fallbacks,
      });
    },
    stale: [viewKey],
    onSaved: (next, input) => {
      queryClient.setQueryData(viewKey, next);
      if (input.kind === "connect" || input.kind === "disconnect") {
        setEditingProvider(null);
        setApiKey("");
        setBaseUrl("");
        setEngine("");
      }
    },
  });

  const busy = save.pending;

  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  const providerDescription = (id: ConnectableSearchProviderId) => {
    switch (id) {
      case "brave":
        return t`Web search via Brave Search API.`;
      case "firecrawl":
        return t`Web search and markdown scraping via Firecrawl.`;
      case "serpapi":
        return t`Search engine results via SerpAPI.`;
    }
  };

  const choiceLabel = (id: SearchProviderChoiceId | string): string => {
    if (id === "keyless-http") return t`Keyless HTTP (Built-in)`;
    const found = PROVIDERS.find((entry) => entry.id === id);
    return found ? found.name : id;
  };

  const formatDefaultChain = (raw: string): string =>
    raw
      .split(",")
      .map((part) => choiceLabel(part.trim()))
      .filter(Boolean)
      .join(" -> ");

  const connectionsByProvider = new Map<ConnectableSearchProviderId, SearchProviderConnection>(
    (data?.connections ?? []).map((conn) => [conn.provider, conn]),
  );

  const openProviderForm = (providerId: ConnectableSearchProviderId) => {
    const existing = connectionsByProvider.get(providerId);
    save.reset();
    setEditingProvider(providerId);
    setApiKey("");
    setBaseUrl(existing?.baseUrl ?? "");
    setEngine(existing?.engine ?? "");
  };

  const closeProviderForm = () => {
    save.reset();
    setEditingProvider(null);
    setApiKey("");
    setBaseUrl("");
    setEngine("");
  };

  const commitChoices = (ordered: SearchProviderChoiceId[]) => {
    const primary = ordered[0] ?? null;
    const fallbacks = ordered.slice(1, 1 + MAX_SEARCH_PROVIDER_FALLBACKS);
    save.run({ kind: "setChoices", primary, fallbacks });
  };

  if (settingsQuery.isError && !data) {
    return (
      <div role="alert" className="space-y-2 text-body-sm text-destructive">
        <p>{errorText(settingsQuery.error)}</p>
        <Button variant="ghost" size="sm" onClick={() => void settingsQuery.refetch()}>
          <Trans>Retry</Trans>
        </Button>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="grid place-items-center py-10">
        <Spinner
          className="size-5 text-muted-foreground"
          aria-label={t`Loading search settings…`}
        />
      </div>
    );
  }

  const primary = data.primary;
  const fallbacks = data.fallbacks;
  const rows: SearchProviderChoiceId[] = primary ? [primary, ...fallbacks] : [];
  const connectedIds = CONNECTABLE_SEARCH_PROVIDER_IDS.filter((id) =>
    connectionsByProvider.has(id),
  );
  const selectableIds: SearchProviderChoiceId[] = [...connectedIds, "keyless-http"];
  const remainingForFallback = selectableIds.filter((id) => !rows.includes(id));
  const canAddFallback =
    primary !== null &&
    fallbacks.length < MAX_SEARCH_PROVIDER_FALLBACKS &&
    remainingForFallback.length > 0;
  const ordered = rows.length > 1;
  const editingMeta = editingProvider
    ? (PROVIDERS.find((entry) => entry.id === editingProvider) ?? null)
    : null;
  const editingExisting = editingProvider ? connectionsByProvider.get(editingProvider) : undefined;

  const rankBadge = (index: number) => (
    <span className="grid size-5 shrink-0 place-items-center rounded-md bg-accent text-label text-muted-foreground">
      {index + 1}
    </span>
  );

  const primaryDropdownOptions = [
    {
      value: DEFAULT_VALUE,
      label: t`Server default (${formatDefaultChain(data.deploymentDefault)})`,
    },
    ...selectableIds.map((id) => ({ value: id, label: choiceLabel(id) })),
  ];

  const moveRow = (index: number, target: number) => {
    if (target < 0 || target >= rows.length || target === index) return;
    const next = [...rows];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    commitChoices(next);
  };

  const removeRow = (index: number) => {
    commitChoices(rows.filter((_, idx) => idx !== index));
  };

  const renderForm = () => {
    if (!editingMeta) return null;
    const isConnected = Boolean(editingExisting);
    const submitDisabled = busy || (!isConnected && !apiKey.trim());
    return (
      <form
        data-testid="search-provider-connection-form"
        className="mt-3 rounded-xl border border-border px-4 py-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (submitDisabled) return;
          save.run({
            kind: "connect",
            provider: editingMeta.id,
            apiKey,
            baseUrl: editingMeta.advancedField === "baseUrl" ? baseUrl : "",
            engine: editingMeta.advancedField === "engine" ? engine : "",
          });
        }}
      >
        <div className="mb-3 flex items-center justify-between gap-3">
          <h4 className="min-w-0 truncate text-body-lg font-medium text-foreground">
            {isConnected ? editingMeta.name : <Trans>Connect {editingMeta.name}</Trans>}
          </h4>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="-me-1.5 shrink-0 text-muted-foreground"
            aria-label={t`Close`}
            disabled={busy}
            onClick={closeProviderForm}
          >
            <X />
          </Button>
        </div>

        <Field>
          <FieldLabel htmlFor={apiKeyInputId}>
            <Trans>API key</Trans>
          </FieldLabel>
          <Input
            id={apiKeyInputId}
            data-testid="search-provider-api-key-input"
            type="password"
            size="lg"
            autoComplete="off"
            spellCheck={false}
            value={apiKey}
            disabled={busy}
            placeholder={
              isConnected ? t`Leave blank to keep saved key` : editingMeta.keyPlaceholder
            }
            onChange={(event) => {
              setApiKey(event.target.value);
              if (save.error) save.reset();
            }}
          />
        </Field>

        <Disclosure
          className="mt-4 text-body-sm text-muted-foreground"
          summary={<Trans>Advanced</Trans>}
          defaultOpen={Boolean(
            editingMeta.advancedField === "baseUrl"
              ? editingExisting?.baseUrl
              : editingExisting?.engine,
          )}
        >
          <div className="mt-3">
            <Field>
              <FieldLabel htmlFor={advancedInputId}>
                {editingMeta.advancedField === "baseUrl" ? (
                  <Trans>Endpoint URL (optional)</Trans>
                ) : (
                  <Trans>Search engine (optional)</Trans>
                )}
              </FieldLabel>
              <Input
                id={advancedInputId}
                size="lg"
                autoComplete="off"
                spellCheck={false}
                value={editingMeta.advancedField === "baseUrl" ? baseUrl : engine}
                disabled={busy}
                placeholder={editingMeta.advancedPlaceholder}
                onChange={(event) => {
                  const val = event.target.value;
                  if (editingMeta.advancedField === "baseUrl") setBaseUrl(val);
                  else setEngine(val);
                  if (save.error) save.reset();
                }}
              />
            </Field>
          </div>
        </Disclosure>

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            variant="secondary"
            size="sm"
            data-testid="search-provider-save-button"
            disabled={submitDisabled}
          >
            {busy && save.input?.kind === "connect" ? (
              <Trans>Saving…</Trans>
            ) : isConnected ? (
              <Trans>Save</Trans>
            ) : (
              <Trans>Connect</Trans>
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={closeProviderForm}
          >
            <Trans>Cancel</Trans>
          </Button>
        </div>

        {isConnected ? (
          <div className="mt-6 flex items-center justify-between border-t border-border pt-4">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-destructive"
              data-testid="search-provider-disconnect-button"
              disabled={busy}
              onClick={() => setConfirmDisconnect(editingMeta.id)}
            >
              {busy && save.input?.kind === "disconnect" ? (
                <Trans>Disconnecting…</Trans>
              ) : (
                <Trans>Disconnect</Trans>
              )}
            </Button>
          </div>
        ) : null}
      </form>
    );
  };

  return (
    <section data-testid="search-provider-settings" className="space-y-6">
      <SectionHeading variant="heading">
        <Trans>Search Provider</Trans>
      </SectionHeading>
      {save.error ? (
        <p role="alert" className="text-body-sm text-destructive">
          {errorText(save.error, t`Could not update search provider settings`)}
        </p>
      ) : null}

      <section data-testid="search-provider-role">
        <div className="mb-2.5 flex min-h-7 items-center justify-between gap-3">
          <SectionHeading as="h4">
            <Trans>Main search provider</Trans>
          </SectionHeading>
        </div>
        <ol className="divide-y divide-border rounded-xl border border-border">
          {primary === null ? (
            <li
              className="flex min-h-[52px] items-center gap-2.5 py-2 pe-2 ps-3"
              data-testid="search-provider-role-default"
            >
              <div className="min-w-0 flex-1">
                <OptionSelect
                  aria-label={t`Main search provider`}
                  data-testid="search-provider-primary-select"
                  value={DEFAULT_VALUE}
                  disabled={busy}
                  options={primaryDropdownOptions}
                  onValueChange={(next) => {
                    if (next === DEFAULT_VALUE) return;
                    commitChoices([next as SearchProviderChoiceId]);
                  }}
                />
              </div>
            </li>
          ) : (
            rows.map((choice, index) => {
              const isPrimary = index === 0;
              const isConnectable = choice !== "keyless-http";
              const rowOptions = isPrimary
                ? primaryDropdownOptions
                : selectableIds
                    .filter((id) => id === choice || !rows.includes(id))
                    .map((id) => ({ value: id, label: choiceLabel(id) }));

              return (
                <li
                  key={choice}
                  className="flex min-h-[52px] items-center gap-2.5 py-2 pe-2 ps-3"
                  data-testid={`search-provider-row-${index + 1}`}
                >
                  {ordered ? rankBadge(index) : null}
                  <div className="min-w-0 flex-1">
                    <OptionSelect
                      aria-label={isPrimary ? t`Main search provider` : t`Fallback search provider`}
                      data-testid={
                        isPrimary
                          ? "search-provider-primary-select"
                          : `search-provider-fallback-select-${index}`
                      }
                      value={choice}
                      disabled={busy}
                      options={rowOptions}
                      onValueChange={(next) => {
                        if (next === DEFAULT_VALUE) {
                          commitChoices([]);
                          return;
                        }
                        const picked = next as SearchProviderChoiceId;
                        if (picked === choice) return;
                        if (isPrimary) {
                          commitChoices([picked, ...fallbacks.filter((item) => item !== picked)]);
                        } else {
                          commitChoices(rows.map((item, idx) => (idx === index ? picked : item)));
                        }
                      }}
                    />
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon"
                          className="shrink-0 text-muted-foreground"
                          aria-label={t`${choiceLabel(choice)} options`}
                          disabled={busy}
                        />
                      }
                    >
                      <MoreHorizontal />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-[200px]">
                      {rows.length > 1 ? (
                        <>
                          <DropdownMenuItem
                            disabled={index === 0}
                            onClick={() => moveRow(index, index - 1)}
                          >
                            <Trans>Move up</Trans>
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={index >= rows.length - 1}
                            onClick={() => moveRow(index, index + 1)}
                          >
                            <Trans>Move down</Trans>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                        </>
                      ) : null}
                      {isConnectable ? (
                        <DropdownMenuItem
                          onClick={() => openProviderForm(choice as ConnectableSearchProviderId)}
                        >
                          <Trans>Manage provider</Trans>
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuItem variant="destructive" onClick={() => removeRow(index)}>
                        <Trans>Remove</Trans>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </li>
              );
            })
          )}

          {canAddFallback ? (
            <li>
              <Popover open={fallbackMenuOpen} onOpenChange={setFallbackMenuOpen}>
                <PopoverTrigger
                  disabled={busy}
                  render={
                    <button
                      type="button"
                      data-testid="search-provider-add-fallback"
                      className="flex w-full items-center gap-2 rounded-b-xl px-3 py-3 text-start text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
                    >
                      <Plus className="size-4" aria-hidden />
                      <Trans>Add fallback</Trans>
                    </button>
                  }
                />
                <PopoverContent
                  align="start"
                  sideOffset={6}
                  className="w-[min(360px,var(--available-width))] gap-0 overflow-hidden p-0 motion-reduce:animate-none"
                >
                  <Command label={t`Add fallback`} shouldFilter={false} loop>
                    <CommandList className="rk-scroll max-h-64">
                      <CommandEmpty>
                        <Trans>No available providers</Trans>
                      </CommandEmpty>
                      <CommandGroup>
                        {remainingForFallback.map((id) => (
                          <CommandItem
                            key={id}
                            value={id}
                            onSelect={() => {
                              setFallbackMenuOpen(false);
                              commitChoices([...rows, id]);
                            }}
                          >
                            <span className="min-w-0 truncate">{choiceLabel(id)}</span>
                          </CommandItem>
                        ))}
                      </CommandGroup>
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
            </li>
          ) : null}
        </ol>
        {primary !== null && connectedIds.length === 0 ? (
          <p className="mt-2 text-body-sm text-muted-foreground">
            <Trans>Connect a search provider below to choose it as primary or fallback.</Trans>
          </p>
        ) : null}
      </section>

      <section data-testid="search-providers-list">
        <SectionHeading as="h4" className="mb-2.5">
          <Trans>Providers</Trans>
        </SectionHeading>
        <ul className="divide-y divide-border rounded-xl border border-border">
          {PROVIDERS.map((meta) => {
            const connected = connectionsByProvider.has(meta.id);
            return (
              <li
                key={meta.id}
                data-testid={`search-provider-item-${meta.id}`}
                className="flex min-h-[52px] items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-body-lg text-foreground">{meta.name}</span>
                  </div>
                  <p className="mt-0.5 text-body-sm text-muted-foreground">
                    {providerDescription(meta.id)}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  {connected ? (
                    <span className="text-body-sm text-success">
                      <Trans>Connected</Trans>
                    </span>
                  ) : null}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid={`search-provider-action-${meta.id}`}
                    disabled={busy}
                    onClick={() => openProviderForm(meta.id)}
                  >
                    {connected ? <Trans>Edit</Trans> : <Trans>Connect</Trans>}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
        {renderForm()}
      </section>

      <ConfirmDialog
        open={confirmDisconnect !== null}
        onCancel={() => setConfirmDisconnect(null)}
        title={<Trans>Disconnect {confirmDisconnect ? choiceLabel(confirmDisconnect) : ""}?</Trans>}
        description={
          <Trans>
            This removes the saved API key and takes this provider out of your fallback chain.
          </Trans>
        }
        confirmDisabled={busy}
        onConfirm={() => {
          const target = confirmDisconnect;
          setConfirmDisconnect(null);
          if (!target) return;
          save.run({ kind: "disconnect", provider: target });
        }}
        confirmLabel={<Trans>Disconnect</Trans>}
      />
    </section>
  );
}
