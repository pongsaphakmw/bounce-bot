import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect } from "react";
import { useEventListener } from "../use-event-listener";
import { webPushOn, webPushOwner } from "./web-push";

/** While the app is open, its icon shows the inbox's own count in place of the last push's. */
export function useWebAppBadge(userId: string | undefined, count: number) {
  webPushOwner.use();
  const on = webPushOn(userId);
  const show = () => {
    if (on)
      void bestEffort("show the unread count on the app icon", navigator.setAppBadge?.(count));
  };
  useEffect(show, [on, count]);
  // A push may have changed the icon since this count was last shown.
  useEventListener(on ? document : null, "visibilitychange", show);
}
