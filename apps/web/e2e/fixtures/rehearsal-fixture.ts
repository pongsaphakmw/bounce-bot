import type { MessageBlock } from "@rakazo/contracts";
import { rehearsalBlock } from "@rakazo/core";

/** A rehearsed routine's reply and the list the server adds, as it stores them. */
export function rehearsalReply(): MessageBlock[] {
  return [
    {
      kind: "text",
      text: "Three invoices are overdue. I would remind each customer and note it in the ledger.",
    },
    rehearsalBlock({
      held: [
        {
          title: "Gmail send email",
          detail:
            "To: ana@example.test\nSubject: Invoice 1042\n\nHi Ana, invoice 1042 was due on Friday. Could you tell me when to expect it?",
          outcome: { action: { kind: "send_email", to: ["Ana", "Sam", "Riley"], count: 3 } },
        },
        { title: "Shell", detail: "python3 ledger.py --mark-reminded 1042 1043 1051" },
        { title: "Remember", detail: "Reminded Ana, Sam and Riley about their invoices" },
        { title: "Goal resume" },
      ],
      more: 2,
    }),
  ];
}
