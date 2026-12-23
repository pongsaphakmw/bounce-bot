import { Notice } from "../../../components/Notice";
import { providerLabel } from "../../../lib/integrations/messaging";

export function AppLabel({
  provider,
  detail,
  problem,
}: {
  provider: string;
  detail?: string;
  problem?: string | undefined;
}) {
  return (
    <>
      <p>{providerLabel(provider)}</p>
      {detail ? <p className="mt-0.5 text-body-sm text-muted-foreground">{detail}</p> : null}
      {problem ? (
        <Notice tone="error" className="mt-2">
          {problem}
        </Notice>
      ) : null}
    </>
  );
}
