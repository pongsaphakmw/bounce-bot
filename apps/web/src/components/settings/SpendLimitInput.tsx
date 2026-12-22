import { Trans } from "@lingui/react/macro";
import { parseSpendLimit, spendLimitText } from "@rakazo/contracts";
import { FieldError, InputGroup, InputGroupAddon, InputGroupInput } from "@rakazo/ui-web";
import { useState } from "react";

/** A spending limit in dollars. It is handed on when the field is left; blank means none here. */
export function SpendLimitInput({
  id,
  cents,
  placeholder,
  disabled,
  className,
  onChange,
}: {
  id: string;
  cents: number | null | undefined;
  /** What applies while the field is blank. */
  placeholder: string;
  disabled?: boolean;
  className?: string;
  onChange: (cents: number | null) => void | Promise<void>;
}) {
  // Null shows the saved limit; a typed one stays in view until its save has ended.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? spendLimitText(cents);
  const next = parseSpendLimit(text);
  async function commit() {
    if (next === undefined) return;
    if (next !== (cents ?? null)) await onChange(next);
    setDraft(null);
  }
  return (
    <div className={className}>
      <InputGroup>
        <InputGroupAddon>$</InputGroupAddon>
        <InputGroupInput
          id={id}
          inputMode="decimal"
          value={text}
          placeholder={placeholder}
          disabled={disabled}
          aria-invalid={next === undefined}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      </InputGroup>
      {next === undefined ? (
        <FieldError className="mt-1.5">
          <Trans>Enter a USD amount with up to two decimal places.</Trans>
        </FieldError>
      ) : null}
    </div>
  );
}
