import { Trans } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";

/** What reading an approved app write back showed, beside the status of its row or card. */
export function WriteCheckWord({ check }: Pick<Extract<MessageBlock, { kind: "ask" }>, "check">) {
  if (!check) return null;
  return check === "found" ? (
    <span>
      <Trans comment="After an approved app action: the sent email or new event was looked up and is there">
        Checked
      </Trans>
    </span>
  ) : (
    <span className="text-warning">
      <Trans comment="After an approved app action: the sent email or new event was looked up and is missing">
        Not found there
      </Trans>
    </span>
  );
}
