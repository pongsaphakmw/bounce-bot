import { RetryJobLaterError } from "@rakazo/adapter-kit";
import { parseRetryAfter } from "@rakazo/core";

/** A meeting reservation the provider cannot take right now is tried again, not dropped. */
export function checkReservationRetry(response: Response) {
  if (response.status === 401 || response.status === 403) throw new RetryJobLaterError(60_000);
  if (response.status === 429 || response.status === 507) {
    throw new RetryJobLaterError(parseRetryAfter(response.headers.get("retry-after")) ?? 30_000);
  }
}
