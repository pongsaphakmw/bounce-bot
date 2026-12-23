import { sliceGraphemes } from "@rakazo/contracts";
import { displayName } from "@rakazo/core";

export function duplicateBotName(name: string) {
  const label = displayName(name, "");
  return label ? `${sliceGraphemes(label, 75)} copy` : "";
}
