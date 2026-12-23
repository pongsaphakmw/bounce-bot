import { Trans } from "@lingui/react/macro";
import type { ServerProblem } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Notice } from "../../components/Notice";

const DOCS = "https://rakazo.com/docs";
const linkClass = "underline underline-offset-2";

function docsLink(href: string, label: ReactNode) {
  return (
    <a className={linkClass} href={`${DOCS}/${href}`} target="_blank" rel="noreferrer">
      {label}
    </a>
  );
}

/** One row for each thing that does not work on this server, with where to fix it. */
export function ServerHealthNotices({ problems }: { problems: ServerProblem[] }) {
  if (!problems.length) return null;
  const rows: Record<ServerProblem, ReactNode> = {
    model: (
      <>
        <Trans>Bots cannot reply because no model is connected.</Trans>{" "}
        <Link className={linkClass} to="/admin/defaults">
          <Trans>Connect a model</Trans>
        </Link>
      </>
    ),
    computers: (
      <>
        <Trans>Bot computers cannot start.</Trans>{" "}
        {docsLink("self-host-sandbox-providers/", <Trans>Set up computers</Trans>)}
      </>
    ),
    jobs: (
      <>
        <Trans>Routines and other background work may not be running.</Trans>{" "}
        {docsLink(
          "troubleshooting/#bots-stopped-running-or-scheduled-routines-do-not-start",
          <Trans>Troubleshoot</Trans>,
        )}
      </>
    ),
    migrations: (
      <>
        <Trans>A database update did not finish.</Trans>{" "}
        {docsLink("self-host-upgrading/#upgrade", <Trans>How to upgrade</Trans>)}
      </>
    ),
  };
  return (
    <div className="mb-4 space-y-2">
      {problems.map((problem) => (
        <Notice key={problem} tone="warning">
          {rows[problem]}
        </Notice>
      ))}
    </div>
  );
}
