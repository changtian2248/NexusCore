import { useEffect, useRef } from "react";
import { useInterfaceSound } from "../lib/interfaceSounds.js";
import { copy } from "../i18n/index.js";
import type { ToastItem } from "../lib/useNexus.js";
import { AlertCircleIcon, AlertTriangleIcon, CheckIcon, InfoIcon, XIcon } from "./Icons.js";

const TOAST_DURATION_MS: Record<ToastItem["kind"], number> = {
  error: 10000,
  warning: 8000,
  success: 4500,
  info: 5000,
};

function ToastKindIcon({ kind }: { readonly kind: ToastItem["kind"] }) {
  switch (kind) {
    case "error":
      return <AlertCircleIcon size={16} />;
    case "warning":
      return <AlertTriangleIcon size={16} />;
    case "success":
      return <CheckIcon size={16} />;
    default:
      return <InfoIcon size={16} />;
  }
}

function ToastCard({
  toast,
  onDismiss,
}: {
  readonly toast: ToastItem;
  readonly onDismiss: (id: number) => void;
}) {
  const play = useInterfaceSound();
  const playRef = useRef(play);
  playRef.current = play;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  useEffect(() => {
    playRef.current(toast.kind === "error" || toast.kind === "success" ? toast.kind : "notify");
  }, [toast.id, toast.kind]);
  useEffect(() => {
    const timer = setTimeout(() => onDismissRef.current(toast.id), TOAST_DURATION_MS[toast.kind]);
    return () => clearTimeout(timer);
  }, [toast.id, toast.kind]);

  return (
    <div className={`toast toast-${toast.kind}`} role={toast.kind === "error" ? "alert" : "status"} key={toast.id}>
      <span className="toast-icon" aria-hidden="true">
        <ToastKindIcon kind={toast.kind} />
      </span>
      <div className="toast-body">
        {toast.title !== null && toast.title.length > 0 && (
          <p className="toast-title">{toast.title}</p>
        )}
        <p className="toast-message">{toast.message}</p>
        {toast.hint !== null && toast.hint.length > 0 && (
          <p className="toast-hint">{toast.hint}</p>
        )}
        {toast.code !== null && toast.code.length > 0 && (
          <code className="error-code">{toast.code}</code>
        )}
      </div>
      <button
        type="button"
        className="toast-close"
        onClick={() => onDismiss(toast.id)}
        aria-label={copy.toasts.dismiss}
        title={copy.toasts.dismiss}
      >
        <XIcon size={14} />
      </button>
    </div>
  );
}

export interface ToastsProps {
  readonly toasts: readonly ToastItem[];
  readonly onDismiss: (id: number) => void;
}

export function Toasts({ toasts, onDismiss }: ToastsProps) {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-region" role="region" aria-label={copy.toasts.regionLabel}>
      <div className="toast-stack" role="presentation">
      {toasts.map((toast) => (
        <div key={toast.id} className="toast-item">
          <ToastCard toast={toast} onDismiss={onDismiss} />
        </div>
      ))}
      </div>
    </div>
  );
}
