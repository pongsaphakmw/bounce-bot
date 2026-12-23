import type { WebPushMessage } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect } from "react";
import { syncWebPush, webPushSupport } from "../../lib/platform/web-push";
import type { RpcClient } from "../../lib/query/rpc";
import { useEventListener } from "../../lib/use-event-listener";
import type { PushPageMessage } from "../../pwa/push";

/** Keeps this browser's pushes going, and answers the service worker that shows them. */
export function useWebPush({
  rpc,
  meId,
  showsChat,
  openChat,
}: {
  rpc: Pick<RpcClient, "notifications">;
  meId: string | undefined;
  /** Whether this chat is the one on screen, in a window the person is using. */
  showsChat: (chat: WebPushMessage) => boolean;
  openChat: (chat: WebPushMessage) => void;
}) {
  useEffect(() => {
    if (!meId) return;
    const stopped = new AbortController();
    void bestEffort("renew browser push", syncWebPush(rpc, meId, stopped.signal));
    return () => stopped.abort();
  }, [rpc, meId]);
  useEventListener(
    webPushSupport() === "ready" ? navigator.serviceWorker : null,
    "message",
    (event) => {
      const { data, ports } = event as MessageEvent<PushPageMessage | undefined>;
      if (data?.type === "rakazo:shows-chat") ports[0]?.postMessage(showsChat(data.chat));
      else if (data?.type === "rakazo:opens-chats") ports[0]?.postMessage(true);
      else if (data?.type === "rakazo:open-chat") openChat(data.chat);
    },
  );
}
