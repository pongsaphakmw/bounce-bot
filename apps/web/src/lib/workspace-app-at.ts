import type { WorkspaceAppDescriptor } from "@rakazo/contracts";
import { matchPath } from "react-router-dom";

/** The workspace app whose page, or a page under it, has this address. */
export function workspaceAppAt(
  apps: readonly WorkspaceAppDescriptor[],
  pathname: string,
): WorkspaceAppDescriptor | undefined {
  return apps.find((app) =>
    [app.webPath, ...(app.otherWebPaths ?? [])].some((path) =>
      matchPath({ path, end: false }, pathname),
    ),
  );
}
