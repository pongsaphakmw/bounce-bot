import { z } from "zod";

const errorSchema = z.object({ error: z.object({ code: z.string() }) });

/**
 * Whether Brave's answer rejects the key. It uses HTTP 422 for that as well as for a query it
 * cannot read, so only the code in the body tells the two apart.
 */
export function braveRefusesKey(status: number, body: string): boolean {
  if (status !== 422) return false;
  try {
    const answer = errorSchema.safeParse(JSON.parse(body));
    return answer.data?.error.code === "SUBSCRIPTION_TOKEN_INVALID";
  } catch {
    return false;
  }
}
