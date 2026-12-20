import type { M5ToastKind } from "./strings.js";
import { inline } from "../../i18n/inline.js";

/** 面板内联提示条（成功/错误/警告/信息）。 */
export interface UiNotice {
  readonly kind: M5ToastKind;
  readonly message: string;
}

export function Notice({
  notice,
  onDismiss,
}: {
  readonly notice: UiNotice | null;
  readonly onDismiss?: () => void;
}) {
  if (notice === null) return null;
  const role = notice.kind === "error" ? "alert" : "status";
  return (
    <div className={`m5-notice m5-notice-${notice.kind}`} role={role}>
      <span className="m5-notice-text">{notice.message}</span>
      {onDismiss !== undefined && (
        <button type="button" className="m5-notice-close" onClick={onDismiss} aria-label={inline.misc.dismissNotice}>
          ×
        </button>
      )}
    </div>
  );
}

export function ErrorLine({ message }: { readonly message: string | null }) {
  if (message === null || message.length === 0) return null;
  return (
    <p className="m5-error" role="alert">
      {message}
    </p>
  );
}

/** 逐项错误列表（表单校验用）。 */
export function ErrorList({ errors }: { readonly errors: readonly string[] }) {
  if (errors.length === 0) return null;
  return (
    <ul className="m5-error-list" role="alert">
      {errors.map((error) => (
        <li key={error}>{error}</li>
      ))}
    </ul>
  );
}

export function EmptyHint({ text }: { readonly text: string }) {
  return <p className="m5-empty">{text}</p>;
}
