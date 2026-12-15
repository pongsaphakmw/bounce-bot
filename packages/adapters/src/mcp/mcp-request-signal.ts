/**
 * Runs one MCP SDK request with a signal that follows `signal` only until the request settles.
 * The SDK never removes the listener it puts on a request's signal, so a signal that aborts
 * after the answer (a call's deadline, a run that ends) would still send the server a
 * `notifications/cancelled` for that request, and for `initialize` too, which a client must
 * never cancel. A session outlives the requests sent on it, so each one gets its own signal.
 */
export async function withRequestSignal<T>(
  signal: AbortSignal | undefined,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const scoped = new AbortController();
  const follow = () => scoped.abort(signal?.reason);
  if (signal?.aborted) follow();
  else signal?.addEventListener("abort", follow, { once: true });
  try {
    return await request(scoped.signal);
  } finally {
    signal?.removeEventListener("abort", follow);
  }
}
