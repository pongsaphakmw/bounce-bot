import { isPrivateBot } from "./member-threads.js";

/**
 * A private bot shows each member their own chat: its thread, unread state and runs come from
 * that chat alone, never the shared one or another member's.
 */
export function withViewerThread<
  Thread extends { id: string },
  T extends {
    conversationMode: string;
    thread: Thread | null;
    memberThreads: Thread[];
    runs: Array<{ threadId: string }>;
  },
>(bot: T): Omit<T, "memberThreads"> {
  const { memberThreads, ...rest } = bot;
  if (!isPrivateBot(bot)) return rest;
  const thread = memberThreads[0] ?? null;
  return { ...rest, thread, runs: bot.runs.filter((run) => run.threadId === thread?.id) };
}
