import type { MessageBlock } from "@rakazo/contracts";

type Ask = Extract<MessageBlock, { kind: "ask" }>;

/** Approval cards that can be answered for the rest of the task, and one that was. */
export const taskApprovals: Ask[] = [
  {
    kind: "ask",
    approvalEffectId: "effect-2",
    text: "Fetch example.test?",
    detail: "https://example.test/reports?year=2026",
    site: "example.test",
    anySite: true,
    forTask: "offered",
    status: "pending",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow example.test" },
      { id: "deny", label: "Deny" },
    ],
  },
  {
    kind: "ask",
    approvalEffectId: "outcome",
    text: "Allow Gmail send email?",
    detail: "Recipient email: anna@example.test\nCc: bo@example.test\nSubject: Friday",
    outcome: {
      action: { kind: "send_email", to: ["anna@example.test", "bo@example.test"], count: 1 },
      tool: "Gmail send email",
    },
    forTask: "offered",
    status: "pending",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow this tool" },
      { id: "deny", label: "Deny" },
    ],
  },
  {
    kind: "ask",
    approvalEffectId: "scoped-batch",
    text: "Allow Notes rename note, Notes archive note?",
    detail:
      "Notes Personal\ntools.notes.renameNote\ntools.notes.archiveNote\nNotes rename note\nTitle: Trip notes",
    forTask: "offered",
    status: "pending",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow these tools" },
      { id: "deny", label: "Deny" },
    ],
  },
  {
    kind: "ask",
    approvalEffectId: "task-allowed",
    text: "Allow Notes rename note?",
    forTask: "allowed",
    status: "answered",
    answer: "allow",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow this tool" },
      { id: "deny", label: "Deny" },
    ],
  },
];
