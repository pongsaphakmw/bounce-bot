import { AsyncLocalStorage } from "node:async_hooks";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";

/** Without a database-backed signal, such as on an embedded database, a watch looks this often. */
const UNSIGNALLED_LOOK_MS = 1_000;

/**
 * Looks whenever the database signals a change on `topic`, and once right after listening so a
 * change made before then is not missed. One look runs at a time.
 */
export function watchTopic(
  realtime: RealtimeFanout | undefined,
  topic: string,
  name: string,
  look: () => Promise<void>,
) {
  let stopped = false;
  let looking = false;
  let again = false;
  // A signal arrives in the listener's async context. Bound, a look still reads as the caller's
  // tenant, whose rows row-level security would otherwise hide.
  const check = AsyncLocalStorage.bind(() => {
    if (stopped) return;
    if (looking) {
      again = true;
      return;
    }
    looking = true;
    void bestEffort(`check ${name}`, look()).finally(() => {
      looking = false;
      if (again) {
        again = false;
        check();
      }
    });
  });
  const subscribed = realtime
    ? bestEffort(
        `watch ${name}`,
        realtime.subscribe(topic, check).then((unsubscribe) => {
          check();
          return unsubscribe;
        }),
      )
    : Promise.resolve(undefined);
  const backup = realtime?.describe().capabilities.distributed
    ? undefined
    : setInterval(check, UNSIGNALLED_LOOK_MS);
  backup?.unref?.();
  return {
    async stop() {
      stopped = true;
      clearInterval(backup);
      await (await subscribed)?.();
    },
  };
}
