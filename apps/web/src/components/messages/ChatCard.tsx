import type { ThreadMessage } from "@rakazo/contracts";
import { isApprovalAskBlock } from "@rakazo/core";
import { cn } from "@rakazo/ui-web";
import type { ComponentProps, ReactNode } from "react";
import { BuiCard } from "../ai/primitives";

export const cardMaxWidth = {
  md: "max-w-md",
  lg: "max-w-lg",
  xl: "max-w-xl",
} as const;

/** How wide a question is drawn: a short decision needs less room than a form or a long text. */
export function askCardSize(
  block: Extract<ThreadMessage["blocks"][number], { kind: "ask" }>,
): keyof typeof cardMaxWidth {
  if (block.outgoingDraft) return block.outgoingDraft.values.kind === "email" ? "lg" : "xl";
  if (block.routineUpdate) return "md";
  return isApprovalAskBlock(block) && !block.instructionUpdate ? "lg" : "xl";
}

/**
 * Shared borderless container for interactive chat cards (approvals, tool questions, drafts):
 * one padding rhythm and width tier so every card in the transcript feels like one family.
 */
export function ChatCard({
  size = "xl",
  className,
  ...props
}: ComponentProps<typeof BuiCard> & { size?: keyof typeof cardMaxWidth }) {
  return (
    <BuiCard className={cn("w-full min-w-0 px-5 py-4", cardMaxWidth[size], className)} {...props} />
  );
}

/** Quiet metadata header inside a `ChatCard` (optional leading icon, label, trailing action). */
export function ChatCardHeader({
  icon,
  label,
  action,
  className,
}: {
  icon?: ReactNode;
  label: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 text-body-sm font-medium text-muted-foreground",
        className,
      )}
    >
      {icon}
      <span>{label}</span>
      {action ? <div className="ms-auto flex shrink-0 items-center">{action}</div> : null}
    </div>
  );
}

/**
 * Canonical left-aligned action row for interactive chat cards: primary `default` button first,
 * secondary `outline` button beside it at default (32px) height.
 */
export function ChatCardActions({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("mt-3.5 flex flex-wrap items-center gap-2", className)}>{children}</div>
  );
}
