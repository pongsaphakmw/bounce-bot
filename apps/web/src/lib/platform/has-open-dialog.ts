// A dialog, popover or menu keeps its role while it animates out, when it covers nothing any more.
const DIALOGS = [
  '[role="dialog"]:not([data-closed])',
  '[role="alertdialog"]:not([data-closed])',
  "dialog[open]",
].join(", ");

export function hasOpenDialog(
  doc: Pick<Document, "querySelector"> = document,
  includeMenus = false,
): boolean {
  return (
    doc.querySelector(includeMenus ? `${DIALOGS}, [role="menu"]:not([data-closed])` : DIALOGS) !==
    null
  );
}
