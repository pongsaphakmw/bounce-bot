import { Trans, useLingui } from "@lingui/react/macro";
import { majorityDirection } from "@rakazo/chat-ui/text-direction";
import type { HeldStep, RehearsalList } from "@rakazo/contracts";
import { approvalOutcomeLabel } from "@rakazo/i18n/approval-outcome";
import { Disclosure } from "@rakazo/ui-web";
import { ListX } from "lucide-react";
import { ChatCard, ChatCardHeader } from "./ChatCard";

/** What a rehearsal would have done, each step in the words its approval card uses. */
export function RehearsalCard({ rehearsal: { held, more: count } }: { rehearsal: RehearsalList }) {
  const { t } = useLingui();
  return (
    <ChatCard data-testid="rehearsal-card">
      <ChatCardHeader
        icon={<ListX aria-hidden="true" className="size-4 shrink-0" />}
        label={t`Rehearsal`}
      />
      <p className="mt-2 text-body">
        {held.length ? (
          <Trans>These steps were not carried out.</Trans>
        ) : (
          <Trans>Nothing would have changed.</Trans>
        )}
      </p>
      {held.length ? (
        <ul className="mt-1 -mb-1 divide-y divide-border text-body">
          {held.map((step, index) => (
            <li key={index} className="py-2">
              <HeldRow step={step} />
            </li>
          ))}
          {count ? <li className="py-2 text-muted-foreground">{t`${count} more`}</li> : null}
        </ul>
      ) : null}
    </ChatCard>
  );
}

function HeldRow({ step }: { step: HeldStep }) {
  const title = (
    <span dir="auto" className="min-w-0 wrap-anywhere">
      {approvalOutcomeLabel(step.outcome) ?? step.title}
    </span>
  );
  if (!step.detail) return title;
  return (
    <Disclosure
      summary={title}
      summaryClassName="max-w-full"
      contentClassName="text-body-sm text-muted-foreground"
    >
      <p
        dir={majorityDirection(step.detail)}
        className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap wrap-anywhere"
      >
        {step.detail}
      </p>
    </Disclosure>
  );
}
