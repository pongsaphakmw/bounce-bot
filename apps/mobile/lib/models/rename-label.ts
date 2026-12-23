import { MAX_MODEL_CONNECTION_LABEL, sliceGraphemes } from "@rakazo/contracts";

export function renameLabel(value: string | undefined) {
  return value ? sliceGraphemes(value.trim(), MAX_MODEL_CONNECTION_LABEL) : undefined;
}
