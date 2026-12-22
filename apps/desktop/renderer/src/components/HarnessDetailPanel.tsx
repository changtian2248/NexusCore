import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { HarnessDescriptor } from "@nexuscore/contracts";
import { copy } from "../i18n/index.js";
import { authStateLabel, versionLabel } from "../lib/capabilities.js";
import {
  capabilityClaimTags,
  honestStateOf,
  installAxisLabel,
  verificationAxisLabel,
} from "../lib/honestState.js";
import { availabilityLabel, harnessTone } from "../lib/format.js";
import { AlertCircleIcon, RefreshIcon, ServerIcon, XIcon } from "./Icons.js";
import { commonText } from "../i18n/common.js";

export interface HarnessDetailPanelProps {
  readonly harnesses: readonly HarnessDescriptor[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRefresh: () => void;
  readonly onClose: () => void;
}

function DetailPair({
  term,
  children,
  wide = false,
  tone,
}: {
  readonly term: string;
  readonly children: string;
  readonly wide?: boolean | undefined;
  readonly tone?: "muted" | "warning" | undefined;
}) {
  const valueClass =
    tone === "muted"
      ? "detail-value detail-value-muted"
      : tone === "warning"
        ? "detail-value detail-value-warning"
        : "detail-value";
  return (
    <div className={`detail-pair${wide ? " detail-pair-wide" : ""}`}>
      <dt className="detail-term">{term}</dt>
      <dd className={valueClass}>{children}</dd>
    </div>
  );
}

function ValueChips({ values }: { readonly values: readonly string[] }) {
  if (values.length === 0) {
    return <span className="detail-empty">{copy.harnessDetail.listEmpty}</span>;
  }
  return (
    <div className="detail-chips">
      {values.map((value) => (
        <code key={value} className="detail-chip">
          {value}
        </code>
      ))}
    </div>
  );
}

function HarnessDetailCard({ harness }: { readonly harness: HarnessDescriptor }) {
  const tags = capabilityClaimTags(harness);
  const honest = honestStateOf(harness);
  return (
    <li className="harness-card" data-harness-id={harness.id}>
      <div className="harness-card-head">
        <span className={`tone-dot tone-${harnessTone(harness.id)}`} aria-hidden="true" />
        <span className="harness-card-name">{harness.name}</span>
        <code className="harness-card-id">{harness.id}</code>
        <span className={`harness-state state-${harness.availability}`}>
          {availabilityLabel(harness.availability)}
        </span>
        {honest.recommended && (
          <span className="harness-state state-ready">{copy.harnessDetail.recommendedBadge}</span>
        )}
      </div>

      <dl className="detail-grid">
        <DetailPair term={copy.harnessDetail.authStateLabel}>
          {authStateLabel(harness.auth_state)}
        </DetailPair>
        <DetailPair term={copy.harnessDetail.installAxisLabel}>
          {installAxisLabel(harness)}
        </DetailPair>
        <DetailPair
          term={copy.harnessDetail.verificationAxisLabel}
          tone={honest.verification.level === "e2e_verified" ? undefined : "warning"}
        >
          {verificationAxisLabel(harness)}
        </DetailPair>
        {honest.verification.evidence !== null && (
          <DetailPair term={copy.harnessDetail.evidenceLabel} wide>
            {honest.verification.evidence}
          </DetailPair>
        )}
        {honest.verification.historical_note !== null && (
          <DetailPair term={copy.harnessDetail.historicalLabel} wide tone="muted">
            {honest.verification.historical_note}
          </DetailPair>
        )}
        {honest.run_warning !== null && (
          <DetailPair term={copy.harnessDetail.runWarningLabel} wide tone="warning">
            {honest.run_warning}
          </DetailPair>
        )}
        <DetailPair
          term={copy.harnessDetail.versionLabel}
          wide
          tone={harness.version === null ? "muted" : undefined}
        >
          {versionLabel(harness.version)}
        </DetailPair>
        <DetailPair term={copy.harnessDetail.descriptionLabel} wide>
          {harness.description}
        </DetailPair>
        {harness.unavailable_reason !== null && (
          <DetailPair term={copy.harnessDetail.unavailableReasonLabel} wide tone="warning">
            {harness.unavailable_reason}
          </DetailPair>
        )}
      </dl>

      <div className="detail-section">
        <span className="detail-section-label">{copy.harnessDetail.capabilitiesLabel}</span>
        <div className="cap-tags" role="list">
          {tags.map((tag) => (
            <span
              key={tag.key}
              role="listitem"
              className={`cap-tag ${tag.verified ? "is-on" : "is-off"}`}
              data-cap={tag.key}
              data-level={tag.level}
              title={tag.reason === null ? `${tag.key}${commonText.colon}${tag.levelLabel}` : `${tag.key}${commonText.colon}${tag.levelLabel}${commonText.openParen}${tag.reason}${commonText.closeParen}`}
            >
              <span className="cap-tag-mark" aria-hidden="true">
                {tag.verified ? "✓" : tag.present ? "?" : "–"}
              </span>
              {tag.label} · {tag.levelLabel}
              {tag.reason !== null && <span className="sr-only">{commonText.openParen}{tag.reason}{commonText.closeParen}</span>}
            </span>
          ))}
        </div>
      </div>

      <div className="detail-section-grid">
        <div className="detail-section">
          <span className="detail-section-label">{copy.harnessDetail.effortsLabel}</span>
          <ValueChips values={harness.capabilities.efforts} />
        </div>
        <div className="detail-section">
          <span className="detail-section-label">{copy.harnessDetail.permissionModesLabel}</span>
          <ValueChips values={harness.capabilities.permission_modes} />
        </div>
      </div>

      <div className="detail-section">
        <span className="detail-section-label">{copy.harnessDetail.modelsLabel}</span>
        {harness.models.length === 0 ? (
          <span className="detail-empty">{copy.harnessDetail.modelsEmpty}</span>
        ) : (
          <ul className="detail-model-list">
            {harness.models.map((model) => (
              <li key={model.id} className="detail-model-row">
                <span className="detail-model-label">{model.label}</span>
                <code className="detail-model-id">{model.id}</code>
                {model.is_default === true && (
                  <span className="detail-model-default">{copy.harnessDetail.defaultModel}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

/**
 * 执行器详情弹层：
 *  - 逐个展示 harness：名称 + id、可用性徽章、auth_state、installed、version（null 显示未探测说明）、
 *    description、unavailable_reason、六项能力标签、efforts / permission_modes、models；
 *  - 支持刷新；具备加载 / 空 / 失败态；键盘可达（Tab 焦点环、Esc 关闭、点击遮罩关闭）。
 */
export function HarnessDetailPanel({
  harnesses,
  loading,
  error,
  onRefresh,
  onClose,
}: HarnessDetailPanelProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || !(active instanceof Node) || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const showInitialLoading = loading && harnesses.length === 0;
  const showErrorOnly = !loading && error !== null && harnesses.length === 0;
  const showEmpty = !loading && error === null && harnesses.length === 0;
  const showList = harnesses.length > 0;

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="modal harness-detail-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onKeyDown={handleDialogKeyDown}
        data-testid="harness-detail-panel"
      >
        <div className="modal-head">
          <div>
            <h2 className="modal-title" id={titleId}>
              {copy.harnessDetail.title}
            </h2>
            <p className="modal-subtitle">{copy.harnessDetail.subtitle}</p>
          </div>
          <div className="modal-head-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onRefresh}
              disabled={loading}
              data-testid="harness-detail-refresh"
            >
              <RefreshIcon size={13} className={loading ? "spin" : undefined} />
              {loading ? copy.harnessDetail.refreshing : copy.harnessDetail.refresh}
            </button>
            <button
              type="button"
              ref={closeRef}
              className="icon-btn"
              onClick={onClose}
              aria-label={copy.harnessDetail.close}
              title={copy.harnessDetail.close}
              data-testid="harness-detail-close"
            >
              <XIcon size={16} />
            </button>
          </div>
        </div>

        {showInitialLoading && (
          <div className="detail-state" role="status">
            <span className="spinner" aria-hidden="true" />
            <p className="detail-state-text">{copy.harnessDetail.loading}</p>
          </div>
        )}

        {showErrorOnly && (
          <div className="detail-state detail-state-error" role="alert">
            <AlertCircleIcon size={22} />
            <p className="detail-state-title">{copy.harnessDetail.errorTitle}</p>
            <p className="detail-state-text">{error}</p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onRefresh} disabled={loading}>
              {copy.harnessDetail.retry}
            </button>
          </div>
        )}

        {showEmpty && (
          <div className="detail-state" role="status">
            <ServerIcon size={24} />
            <p className="detail-state-title">{copy.harnessDetail.emptyTitle}</p>
            <p className="detail-state-text">{copy.harnessDetail.emptyHint}</p>
          </div>
        )}

        {showList && (
          <>
            {error !== null && (
              <div className="detail-error-banner" role="alert">
                <AlertCircleIcon size={15} />
                <span>
                  {copy.harnessDetail.errorTitle}{commonText.colon}{error}
                </span>
                <button type="button" className="text-btn" onClick={onRefresh} disabled={loading}>
                  {copy.harnessDetail.retry}
                </button>
              </div>
            )}
            <ul className="harness-card-list">
              {harnesses.map((harness) => (
                <HarnessDetailCard key={harness.id} harness={harness} />
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
