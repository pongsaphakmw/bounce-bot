import { Trans, useLingui } from "@lingui/react/macro";
import type { NextStep } from "@rakazo/contracts";
import { NEXT_STEP_TEXT_MAX_LENGTH } from "@rakazo/contracts";
import { Button, cn, Textarea } from "@rakazo/ui-web";
import { Check, ListChecks, Pencil, X } from "lucide-react";
import { useId, useState } from "react";
import { useSave } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { ChatCard, ChatCardHeader } from "./ChatCard";

type StartStep = (step: { index: number; text: string }, rpc: RpcClient) => Promise<unknown>;

/** Follow-ups from a meeting. Starting one sends its text, as shown, as the person's message. */
export function NextStepsCard({
  steps,
  onStart,
}: {
  steps: readonly NextStep[];
  onStart: StartStep;
}) {
  const { t } = useLingui();
  return (
    <ChatCard data-testid="next-steps-card">
      <ChatCardHeader
        icon={<ListChecks aria-hidden="true" className="size-4 shrink-0" />}
        label={t`Next steps`}
      />
      <ul className="mt-2 -mb-1 divide-y divide-border">
        {steps.map((step, index) => (
          <StepRow
            // A step keeps its place on the card for good.
            key={index}
            step={step}
            onStart={(text, rpc) => onStart({ index, text }, rpc)}
          />
        ))}
      </ul>
    </ChatCard>
  );
}

function StepRow({
  step,
  onStart,
}: {
  step: NextStep;
  onStart: (text: string, rpc: RpcClient) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const textId = useId();
  const [draft, setDraft] = useState<string>();
  const start = useSave({
    save: onStart,
    failed: t`Something went wrong. Try again.`,
    // The thread brings the started step back.
    closesScreen: true,
  });
  const editing = draft !== undefined && !step.started;
  const text = (draft ?? step.text).trim();
  return (
    <li className="flex flex-wrap items-start justify-end gap-x-2 py-2">
      {editing ? (
        <Textarea
          autoFocus
          id={textId}
          aria-label={t`Edit`}
          rows={1}
          maxLength={NEXT_STEP_TEXT_MAX_LENGTH}
          className="field-sizing-content min-h-8 min-w-0 grow basis-52 resize-none py-1"
          value={draft}
          disabled={start.pending}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setDraft(undefined);
          }}
        />
      ) : (
        <p
          id={textId}
          dir="auto"
          className={cn(
            "min-w-0 grow basis-52 whitespace-pre-wrap wrap-anywhere py-1.5 text-body",
            step.started && "text-muted-foreground",
          )}
        >
          {step.text}
        </p>
      )}
      {step.started ? (
        <span className="flex h-8 items-center gap-1.5 text-body-sm text-muted-foreground">
          <Check aria-hidden="true" className="size-4" />
          <Trans>Started</Trans>
        </span>
      ) : (
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={editing ? t`Cancel` : t`Edit`}
            aria-describedby={textId}
            className="text-muted-foreground"
            disabled={start.pending}
            onClick={() => setDraft(editing ? undefined : step.text)}
          >
            {editing ? <X aria-hidden="true" /> : <Pencil aria-hidden="true" />}
          </Button>
          <Button
            type="button"
            variant="secondary"
            aria-describedby={textId}
            disabled={start.pending || !text}
            onClick={() => start.run(text)}
          >
            <Trans>Start</Trans>
          </Button>
        </div>
      )}
    </li>
  );
}
