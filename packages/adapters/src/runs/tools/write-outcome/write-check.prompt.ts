import type { WriteCheck } from "./write-check.js";

/** Ends an app write's own result: what reading the item back showed. */
export const WRITE_CHECK_NOTES: Record<WriteCheck, string> = {
  found: "Checked at the destination: it is there.",
  not_found:
    "Checked at the destination: it is not there. Tell the user; do it again only if they ask.",
  not_checked: "Not checked at the destination.",
};

/** The result of a write whose answer never came, once exactly one such item was found. */
export const LOST_WRITE_FOUND =
  "The answer was lost, but checked at the destination: it is there. Do not do it again.";
