import { createContext } from "react";

/** The open chat and the signed-in person, for the action on an expired approval card. */
export const RedoSkippedContext = createContext<{
  userId: string;
  target: { botId: string; sideThreadId?: string } | { groupId: string };
} | null>(null);
