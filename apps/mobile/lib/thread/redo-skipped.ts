import { createContext } from "react";

/** The open chat and the signed-in person, for cards that act in that person's name. */
export const RedoSkippedContext = createContext<{
  userId: string;
  target: { botId: string; sideThreadId?: string } | { groupId: string };
} | null>(null);
