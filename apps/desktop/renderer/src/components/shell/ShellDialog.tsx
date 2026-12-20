import { useLayoutEffect, useRef, type ReactNode } from "react";
import { copy } from "../../i18n/index.js";
import { XIcon } from "../Icons.js";
import type { Overlay } from "./WorkspaceBar.js";

export function ShellDialog({ kind, onClose, children }: {
  kind: Overlay;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const t = copy.shell;
  const title = { commands: t.palette, packs: t.packCenter, help: t.help }[kind];
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const previous = document.activeElement;
    node.showModal();
    node.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
    return () => {
      node.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog ref={dialog} aria-label={title} className={`nc-dialog nc-dialog-${kind}`}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="nc-dialog-body">
        {kind !== "commands" && (
          <header className="nc-dialog-header">
            <h2>{title}</h2>
            <button type="button" className="icon-btn" title={t.close} aria-label={t.close} onClick={onClose}>
              <XIcon />
            </button>
          </header>
        )}
        {kind === "commands" ? children : <div className="nc-dialog-scroll">{children}</div>}
      </div>
    </dialog>
  );
}
