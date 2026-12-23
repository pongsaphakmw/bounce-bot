import { Trans } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useId } from "react";

/** A request is a sentence: it wraps instead of losing its end, and describes its buttons. */
export function RequestRow({
  children,
  onRespond,
}: {
  children: ReactNode;
  onRespond: (accept: boolean) => void;
}) {
  const id = useId();
  return (
    <li className="flex items-center justify-between gap-3 text-body text-foreground/75">
      <span id={id} className="min-w-0 break-words">
        {children}
      </span>
      <span className="flex shrink-0 gap-2">
        <Button size="sm" aria-describedby={id} onClick={() => onRespond(true)}>
          <Trans>Allow</Trans>
        </Button>
        <Button
          size="sm"
          variant="secondary"
          aria-describedby={id}
          onClick={() => onRespond(false)}
        >
          <Trans>Decline</Trans>
        </Button>
      </span>
    </li>
  );
}
