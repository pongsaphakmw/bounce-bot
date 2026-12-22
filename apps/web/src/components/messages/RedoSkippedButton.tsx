import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { useSave } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";

/** Does the step an expired approval skipped. It starts a new turn, which asks again. */
export function RedoSkippedButton({ onRedo }: { onRedo: (rpc: RpcClient) => Promise<unknown> }) {
  const { t } = useLingui();
  const redo = useSave({
    save: (_: null, rpc) => onRedo(rpc),
    failed: t`Something went wrong. Try again.`,
  });
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      disabled={redo.pending}
      onClick={() => redo.run(null)}
    >
      {t`Do it now`}
    </Button>
  );
}
