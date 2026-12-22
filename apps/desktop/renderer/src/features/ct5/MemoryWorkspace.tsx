import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  MEMORY_ENTRY_TYPES,
  MEMORY_SCOPE_KINDS,
  MEMORY_SCOPE_PRINCIPAL_KINDS,
} from "@nexuscore/contracts";
import type {
  LegacyCandidate,
  LegacyImportResult,
  LegacyScanResult,
  MemoryAutomationSettings,
  MemoryDreamRun,
  MemoryEntryType,
  MemoryIndex,
  MemoryJob,
  MemoryReadResult,
  MemoryRuleProposal,
  MemoryScope,
  MemoryScopeGrant,
  MemoryScopeKind,
  NxmEntry,
} from "@nexuscore/contracts";
import { copyText } from "../../lib/clipboard.js";
import { Markdown } from "../../components/Markdown.js";
import { ShellSearchIcon } from "../../components/Icons.js";
import { ct5Api, ct5ErrorMessage, type AutomationModels } from "./api.js";
import { api as coreApi, ApiError } from "../../lib/api.js";
import { TakeoverTab } from "./TakeoverTab.js";
import { MemoryEconomyTab } from "./MemoryEconomyTab.js";
import { memoryEconomyText as met } from "./MemoryEconomy.strings.js";
import { memoryText as mt, memoryTabLabels, ui } from "./strings.js";
import {
  automationPolicyNote,
  buildEntryCreateBody,
  buildEntryPatchBody,
  buildExportDownload,
  buildGrantBody,
  formatTime,
  formatTokenCount,
  legacyCandidateDisplayTitle,
  legacyCandidateToImportItem,
  memoryDreamStatusLabel,
  memoryEntryStatusLabel,
  memoryEntryTypeLabel,
  memoryJobKindLabel,
  memoryJobStatusLabel,
  parseImportJson,
  principalKindLabel,
  ruleProposalStatusLabel,
  scopeAccessPolicyLabel,
  scopeDisplayName,
  scopeKindLabel,
  summarizeJson,
} from "./logic.js";
import { memoryWorkspaceText } from "./MemoryWorkspace.strings.js";
import { commonText } from "../../i18n/common.js";

/**
 * CT5 统一记忆管理工作空间：
 * 顶部作用域选择 + 新建作用域 + 导出/导入；分区：条目 / 索引 / 自动提取·AutoDream / 权限 / 规则提案 / 旧记忆扫描导入 / 接管状态。
 * 所有子面板在切换作用域时按 key 重建，异步响应用 alive 标记防陈旧写回。
 */

type ToastKind = "success" | "error" | "info" | "warning";
type NotifyFn = (kind: ToastKind, message: string) => void;

type MemoryTab = keyof typeof memoryTabLabels;
const TABS = Object.keys(memoryTabLabels) as MemoryTab[];

interface NoticeState {
  readonly kind: ToastKind;
  readonly message: string;
}

/** 触发浏览器下载（Blob + a[download]）；失败时调用方可回退到文本框手动复制。 */
function triggerBrowserDownload(filename: string, text: string): void {
  const blob = new Blob([text], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* 忽略 */
    }
  }, 1000);
}

function ErrorBlock({ message }: { readonly message: string }) {
  return (
    <p className="ct5-error" role="alert">
      {message}
    </p>
  );
}

// ===========================================================================
// 1. 条目
// ===========================================================================

function DraftPreview({ source }: { source: string }) {
  const [visible, setVisible] = useState(false);
  return <details className="ct5-preview" onToggle={(event) => setVisible(event.currentTarget.open)}>
    <summary>{mt.preview}</summary>
    {visible && <div className="ct5-markdown-body"><Markdown source={source} /></div>}
  </details>;
}

function EntryMarks({ entry }: { readonly entry: NxmEntry }) {
  const trust = { user: met.trustUser, model: met.trustModel, external: met.trustExternal, import: met.trustImport }[entry.source_trust];
  return (
    <>
      <span className="ct5-tag">{trust}</span>
      {entry.flags.includes("suspicious") && <span className="ct5-badge ct5-badge-bad">{met.flagSuspicious}</span>}
      {entry.flags.includes("conflict") && <span className="ct5-badge ct5-badge-warn">{met.flagConflict}</span>}
      {entry.flags.includes("needs_verification") && <span className="ct5-badge ct5-badge-warn">{met.flagStale}</span>}
    </>
  );
}

interface EntriesTabProps {
  readonly scopeId: string;
  readonly refreshNonce: number;
  readonly onNotify: NotifyFn;
}

function EntriesTab({ scopeId, refreshNonce, onNotify }: EntriesTabProps) {
  const [queryInput, setQueryInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [searchNonce, setSearchNonce] = useState(0);
  const [items, setItems] = useState<readonly NxmEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [searching, setSearching] = useState(true);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [selected, setSelected] = useState<MemoryReadResult | null>(null);
  const [selectedLoading, setSelectedLoading] = useState(false);
  const [selectedError, setSelectedError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // 新建表单
  const [showCreate, setShowCreate] = useState(false);
  const [createType, setCreateType] = useState<MemoryEntryType>("user");
  const [createTitle, setCreateTitle] = useState("");
  const [createSummary, setCreateSummary] = useState("");
  const [createBody, setCreateBody] = useState("");
  const [createTags, setCreateTags] = useState("");
  const [createErrors, setCreateErrors] = useState<readonly string[]>([]);
  const [creating, setCreating] = useState(false);

  // 编辑表单
  const [editing, setEditing] = useState(false);
  const [editType, setEditType] = useState<MemoryEntryType>("user");
  const [editTitle, setEditTitle] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editBody, setEditBody] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editErrors, setEditErrors] = useState<readonly string[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);

  // 归档 / 删除确认
  const [forgetMode, setForgetMode] = useState<"archive" | "delete" | null>(null);
  const [forgetReason, setForgetReason] = useState("");
  const [forgetError, setForgetError] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const [tombstoneBlocked, setTombstoneBlocked] = useState(false);
  const [forgetNotice, setForgetNotice] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setSearching(true);
    setSearchError(null);
    void ct5Api
      .searchEntries(scopeId, appliedQuery, 20)
      .then((result) => {
        if (!alive) return;
        setItems(result.items);
        setTotal(result.total);
        setSearching(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setSearchError(ct5ErrorMessage(cause));
        setSearching(false);
      });
    return () => {
      alive = false;
    };
  }, [scopeId, appliedQuery, searchNonce, refreshNonce]);

  const selectEntry = async (entryId: string): Promise<void> => {
    setSelectedId(entryId);
    setSelected(null);
    setSelectedLoading(true);
    setSelectedError(null);
    setActionError(null);
    setEditing(false);
    setEditErrors([]);
    setForgetMode(null);
    setForgetReason("");
    setForgetError(null);
    try {
      const detail = await ct5Api.getEntry(scopeId, entryId);
      if (selectedIdRef.current !== entryId) return;
      setSelected(detail);
      setSelectedLoading(false);
    } catch (cause) {
      if (selectedIdRef.current !== entryId) return;
      setSelectedError(ct5ErrorMessage(cause));
      setSelectedLoading(false);
    }
  };

  const refreshSelected = async (): Promise<void> => {
    const entryId = selectedId;
    if (entryId === null) return;
    setSelectedLoading(true);
    setSelectedError(null);
    try {
      const detail = await ct5Api.getEntry(scopeId, entryId);
      if (selectedIdRef.current !== entryId) return;
      setSelected(detail);
      setSelectedLoading(false);
    } catch (cause) {
      if (selectedIdRef.current !== entryId) return;
      setSelectedError(ct5ErrorMessage(cause));
      setSelectedLoading(false);
    }
  };

  const resetCreateForm = (): void => {
    setCreateType("user");
    setCreateTitle("");
    setCreateSummary("");
    setCreateBody("");
    setCreateTags("");
    setCreateErrors([]);
    setTombstoneBlocked(false);
  };

  const handleCreate = async (event?: FormEvent<HTMLFormElement>, confirmForgotten = false): Promise<void> => {
    event?.preventDefault();
    if (creating) return;
    setCreateErrors([]);
    const built = buildEntryCreateBody(scopeId, {
      type: createType,
      title: createTitle,
      summary: createSummary,
      body_md: createBody,
      tags: createTags,
      change_reason: memoryWorkspaceText.createdInTheUi,
    });
    if (!built.ok) {
      setCreateErrors(built.errors);
      return;
    }
    setCreating(true);
    try {
      const result = await ct5Api.createEntry(scopeId, confirmForgotten ? { ...built.body, confirm_previously_forgotten: true } : built.body);
      setTombstoneBlocked(false);
      onNotify("success", memoryWorkspaceText.createdEntry(result.entry.title));
      setShowCreate(false);
      resetCreateForm();
      setSearchNonce((n) => n + 1);
      setSelectedId(result.entry.id);
      setSelected({ entry: result.entry, revisions: [] });
      setSelectedError(null);
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      // 墓碑挡下不是普通错误：给用户本人一个显式确认入口，后台永远没这条路。
      if (cause instanceof ApiError && cause.details["tombstoned"] === true) {
        setTombstoneBlocked(true);
        setCreateErrors([]);
      } else setCreateErrors([message]);
    } finally {
      setCreating(false);
    }
  };

  const beginEdit = (entry: NxmEntry): void => {
    setEditing(true);
    setEditType(entry.type);
    setEditTitle(entry.title);
    setEditSummary(entry.summary);
    setEditBody(entry.body_md);
    setEditTags(entry.tags.join(", "));
    setEditErrors([]);
    setForgetMode(null);
    setForgetError(null);
    setActionError(null);
  };

  const handleSaveEdit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (selected === null || savingEdit) return;
    setEditErrors([]);
    const built = buildEntryPatchBody(selected.entry, {
      type: editType,
      title: editTitle,
      summary: editSummary,
      body_md: editBody,
      tags: editTags,
    });
    if (!built.ok) {
      setEditErrors(built.errors);
      return;
    }
    const targetId = selected.entry.id;
    setSavingEdit(true);
    try {
      const result = await ct5Api.patchEntry(scopeId, targetId, built.body);
      onNotify("success", memoryWorkspaceText.savedEntryRevisionR(result.entry.title, result.revision));
      setSearchNonce((n) => n + 1);
      if (selectedIdRef.current !== targetId) return;
      setEditing(false);
      try {
        const detail = await ct5Api.getEntry(scopeId, result.entry.id);
        if (selectedIdRef.current === targetId) setSelected(detail);
      } catch {
        if (selectedIdRef.current === targetId) {
          setSelected((previous) =>
            previous !== null && previous.entry.id === targetId
              ? { entry: result.entry, revisions: previous.revisions }
              : previous,
          );
        }
      }
    } catch (cause) {
      if (selectedIdRef.current === targetId) setEditErrors([ct5ErrorMessage(cause)]);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleRollback = async (revision: number): Promise<void> => {
    if (selected === null || rollingBack) return;
    const targetId = selected.entry.id;
    setRollingBack(true);
    setActionError(null);
    try {
      await ct5Api.rollbackEntry(scopeId, targetId, revision, selected.entry.revision);
      onNotify("success", met.rolledBack);
      setSearchNonce((n) => n + 1);
      if (selectedIdRef.current === targetId) await refreshSelected();
    } catch (cause) {
      if (selectedIdRef.current === targetId) setActionError(ct5ErrorMessage(cause));
    } finally {
      setRollingBack(false);
    }
  };

  const handleForget = async (): Promise<void> => {
    if (selected === null || forgetMode === null || forgetting) return;
    const reason = forgetReason.trim();
    if (reason.length === 0) {
      setForgetError(memoryWorkspaceText.giveAReasonForArchiving);
      return;
    }
    setForgetting(true);
    setForgetError(null);
    try {
      const forgotten = await ct5Api.forgetEntry(scopeId, selected.entry.id, { reason, mode: forgetMode });
      setForgetNotice(forgotten.cleanup
        ? `${met.cleanupSummary(forgotten.cleanup.jobs_scrubbed, forgotten.cleanup.dream_snapshots_scrubbed, forgotten.cleanup.revisions_deleted, forgotten.cleanup.views_removed)} ${met.forgottenBoundary(forgotten.cleanup.boundary_note)}`
        : null);
      onNotify("success", forgetMode === "delete" ? memoryWorkspaceText.entryDeletedForgettingTombstoneWritten : memoryWorkspaceText.entryArchived);
      setForgetMode(null);
      setForgetReason("");
      setEditing(false);
      setSelected(null);
      setSelectedId(null);
      setSearchNonce((n) => n + 1);
    } catch (cause) {
      setForgetError(ct5ErrorMessage(cause));
    } finally {
      setForgetting(false);
    }
  };

  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-entries">
        <div className="ct5-card ct5-entries-toolbar">
          <div className="ct5-search-row">
            <ShellSearchIcon size={15} />
            <input
              className="text-input"
              type="search"
              aria-label={mt.search}
              placeholder={mt.search}
              value={queryInput}
              onChange={(event) => setQueryInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  setAppliedQuery(queryInput.trim());
                  setSearchNonce((n) => n + 1);
                }
              }}
            />
            <button type="button" className="btn btn-primary btn-sm" disabled={searching}
              onClick={() => { setAppliedQuery(queryInput.trim()); setSearchNonce((n) => n + 1); }}>{ui.search}</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
              setQueryInput(""); setAppliedQuery(""); setSearchNonce((n) => n + 1);
            }}>{ui.reset}</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
              setShowCreate((open) => !open); setCreateErrors([]); setTombstoneBlocked(false);
            }}>{showCreate ? mt.collapse : mt.newEntry}</button>
          </div>
          {appliedQuery.length > 0 && <p className="ct5-muted ct5-small">{mt.currentSearch}{appliedQuery}</p>}
        </div>

      {forgetNotice !== null && <p className="ct5-policy-note" role="status">{forgetNotice}</p>}
      {showCreate && (
        <form className="ct5-card ct5-form" onSubmit={(event) => void handleCreate(event)}>
          <div className="ct5-card-head">
            <h3 className="ct5-card-title">{memoryWorkspaceText.newEntry}</h3>
            <span className="ct5-muted ct5-small">{memoryWorkspaceText.itJoinsTheCurrentScope}</span>
          </div>
          <div className="ct5-form-grid">
            <div className="ct5-field">
              <label className="field-label" htmlFor="ct5-entry-create-type">
                {memoryWorkspaceText.type}
              </label>
              <select
                id="ct5-entry-create-type"
                className="select"
                value={createType}
                onChange={(event) => setCreateType(event.target.value as MemoryEntryType)}
              >
                {MEMORY_ENTRY_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {memoryEntryTypeLabel(type)}
                  </option>
                ))}
              </select>
            </div>
            <div className="ct5-field">
              <label className="field-label" htmlFor="ct5-entry-create-title">
                {memoryWorkspaceText.title}
              </label>
              <input
                id="ct5-entry-create-title"
                className="text-input"
                value={createTitle}
                maxLength={200}
                placeholder={memoryWorkspaceText.shortTitle}
                onChange={(event) => setCreateTitle(event.target.value)}
              />
            </div>
            <div className="ct5-field ct5-field-full">
              <label className="field-label" htmlFor="ct5-entry-create-summary">
                {memoryWorkspaceText.summaryOptionalUpTo600}
              </label>
              <input
                id="ct5-entry-create-summary"
                className="text-input"
                value={createSummary}
                placeholder={memoryWorkspaceText.oneLineSummary}
                onChange={(event) => setCreateSummary(event.target.value)}
              />
            </div>
            <div className="ct5-field ct5-field-full">
              <label className="field-label" htmlFor="ct5-entry-create-body">
                {memoryWorkspaceText.bodyMarkdown}
              </label>
              <textarea
                id="ct5-entry-create-body"
                className="ct5-textarea"
                rows={4}
                value={createBody}
                placeholder={mt.bodyHint}
                onChange={(event) => setCreateBody(event.target.value)}
              />
              <DraftPreview source={createBody} />
            </div>
            <div className="ct5-field ct5-field-full">
              <label className="field-label" htmlFor="ct5-entry-create-tags">
                {memoryWorkspaceText.tagsCommaSeparated}
              </label>
              <input
                id="ct5-entry-create-tags"
                className="text-input"
                value={createTags}
                placeholder={memoryWorkspaceText.forExamplePreferencesWorkflow}
                onChange={(event) => setCreateTags(event.target.value)}
              />
            </div>
          </div>
          {tombstoneBlocked && (
            <div className="ct5-confirm-box" role="alert">
              <p className="ct5-warn-text">{met.confirmForgotten}</p>
              <button type="button" className="btn btn-primary btn-sm" disabled={creating}
                onClick={() => void handleCreate(undefined, true)}>{met.confirmForgottenButton}</button>
            </div>
          )}
          {createErrors.length > 0 && (
            <div className="ct5-error-block" role="alert">
              {createErrors.map((message, index) => (
                <p key={`${index}-${message}`}>{message}</p>
              ))}
            </div>
          )}
          <div className="ct5-form-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={creating}>
              {creating ? memoryWorkspaceText.saving : memoryWorkspaceText.saveEntry}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={creating}
              onClick={() => {
                setShowCreate(false);
                resetCreateForm();
              }}
            >
              {memoryWorkspaceText.cancel}
            </button>
          </div>
        </form>
      )}

      <div className="ct5-entries-grid">
        <section className="ct5-card ct5-entries-list">
          <div className="ct5-card-head">
            <h3 className="ct5-card-title">{memoryWorkspaceText.entries}</h3>
            <span className="ct5-muted ct5-small">
              {memoryWorkspaceText.total}{total}{memoryWorkspaceText.itemsShowing}{items.length}{memoryWorkspaceText.text}
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={searching}
              onClick={() => setSearchNonce((n) => n + 1)}
            >
              {memoryWorkspaceText.refresh}
            </button>
          </div>
          {searchError !== null && <ErrorBlock message={searchError} />}
          {searching && items.length === 0 ? (
            <p className="ct5-muted">{memoryWorkspaceText.searching}</p>
          ) : items.length === 0 ? (
            <p className="ct5-muted">{memoryWorkspaceText.noEntriesYet}</p>
          ) : (
            <ul className="ct5-list">
              {items.map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    className={`ct5-entry-item${selectedId === entry.id ? " is-active" : ""}`}
                    onClick={() => void selectEntry(entry.id)}
                  >
                    <span className="ct5-entry-title">{entry.title}</span>
                    <span className="ct5-meta-row">
                      <span className="ct5-tag">{memoryEntryTypeLabel(entry.type)}</span>
                      <span className="ct5-tag">{memoryEntryStatusLabel(entry.status)}</span>
                      <span className="ct5-muted ct5-small">r{entry.revision}</span>
                      <span className="ct5-muted ct5-small">
                        {formatTime(entry.updated_at)}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="ct5-card ct5-entry-detail">
          {selectedLoading ? (
            <p className="ct5-muted">{memoryWorkspaceText.loadingEntryDetails}</p>
          ) : selectedError !== null ? (
            <div className="ct5-error-block" role="alert">
              <p>{selectedError}</p>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void refreshSelected()}
              >
                {memoryWorkspaceText.retry}
              </button>
            </div>
          ) : selected === null ? (
            <p className="ct5-muted">{memoryWorkspaceText.pickAnEntryOnThe}</p>
          ) : (
            <>
              <div className="ct5-card-head">
                <div className="ct5-title-row">
                  <h3 className="ct5-entry-detail-title">{selected.entry.title}</h3>
                  <span className="ct5-tag">{memoryEntryTypeLabel(selected.entry.type)}</span>
                  <span className="ct5-tag">{memoryEntryStatusLabel(selected.entry.status)}</span>
                  <span className="ct5-tag">r{selected.entry.revision}</span>
                  <EntryMarks entry={selected.entry} />
                </div>
                <div className="ct5-actions">
                  {!editing && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => beginEdit(selected.entry)}
                    >
                      {memoryWorkspaceText.edit}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={selectedLoading}
                    onClick={() => void refreshSelected()}
                  >
                    {memoryWorkspaceText.refresh}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setForgetMode(forgetMode === "archive" ? null : "archive");
                      setForgetError(null);
                      setForgetReason("");
                    }}
                  >
                    {memoryWorkspaceText.archive}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm ct5-btn-danger"
                    onClick={() => {
                      setForgetMode(forgetMode === "delete" ? null : "delete");
                      setForgetError(null);
                      setForgetReason("");
                    }}
                  >
                    {memoryWorkspaceText.delete}
                  </button>
                </div>
              </div>
              <p className="ct5-muted ct5-small">
                {memoryWorkspaceText.updated}{formatTime(selected.entry.updated_at)}{memoryWorkspaceText.created}
                {formatTime(selected.entry.created_at)}{memoryWorkspaceText.verified}
                {formatTime(selected.entry.verified_at)}
              </p>
              {selected.entry.conflict_with.length > 0 && (
                <p className="ct5-warn-text">{met.conflictWith(selected.entry.conflict_with.join(", "))}</p>
              )}
              {actionError !== null && <ErrorBlock message={actionError} />}

              {editing ? (
                <form className="ct5-form" onSubmit={(event) => void handleSaveEdit(event)}>
                  <div className="ct5-form-grid">
                    <div className="ct5-field">
                      <label className="field-label" htmlFor="ct5-entry-edit-type">
                        {memoryWorkspaceText.type}
                      </label>
                      <select
                        id="ct5-entry-edit-type"
                        className="select"
                        value={editType}
                        onChange={(event) =>
                          setEditType(event.target.value as MemoryEntryType)
                        }
                      >
                        {MEMORY_ENTRY_TYPES.map((type) => (
                          <option key={type} value={type}>
                            {memoryEntryTypeLabel(type)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="ct5-field">
                      <label className="field-label" htmlFor="ct5-entry-edit-title">
                        {memoryWorkspaceText.title}
                      </label>
                      <input
                        id="ct5-entry-edit-title"
                        className="text-input"
                        value={editTitle}
                        maxLength={200}
                        onChange={(event) => setEditTitle(event.target.value)}
                      />
                    </div>
                    <div className="ct5-field ct5-field-full">
                      <label className="field-label" htmlFor="ct5-entry-edit-summary">
                        {memoryWorkspaceText.summaryUpTo600Characters}
                      </label>
                      <input
                        id="ct5-entry-edit-summary"
                        className="text-input"
                        value={editSummary}
                        onChange={(event) => setEditSummary(event.target.value)}
                      />
                    </div>
                    <div className="ct5-field ct5-field-full">
                      <label className="field-label" htmlFor="ct5-entry-edit-body">
                        {memoryWorkspaceText.bodyMarkdown}
                      </label>
                      <textarea
                        id="ct5-entry-edit-body"
                        className="ct5-textarea"
                        rows={6}
                        value={editBody}
                        onChange={(event) => setEditBody(event.target.value)}
                      />
                      <DraftPreview source={editBody} />
                    </div>
                    <div className="ct5-field ct5-field-full">
                      <label className="field-label" htmlFor="ct5-entry-edit-tags">
                        {memoryWorkspaceText.tagsCommaSeparated}
                      </label>
                      <input
                        id="ct5-entry-edit-tags"
                        className="text-input"
                        value={editTags}
                        onChange={(event) => setEditTags(event.target.value)}
                      />
                    </div>
                  </div>
                  {editErrors.length > 0 && (
                    <div className="ct5-error-block" role="alert">
                      {editErrors.map((message, index) => (
                        <p key={`${index}-${message}`}>{message}</p>
                      ))}
                    </div>
                  )}
                  <div className="ct5-form-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={savingEdit}>
                      {savingEdit ? memoryWorkspaceText.saving : memoryWorkspaceText.saveChanges}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={savingEdit}
                      onClick={() => {
                        setEditing(false);
                        setEditErrors([]);
                      }}
                    >
                      {memoryWorkspaceText.cancel}
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  {selected.entry.summary.length > 0 && (
                    <p className="ct5-note">{memoryWorkspaceText.summary}{selected.entry.summary}</p>
                  )}
                  <div className="ct5-markdown-body">
                    <Markdown source={selected.entry.body_md} />
                  </div>
                </>
              )}

              {forgetMode !== null && (
                <div className="ct5-confirm-box">
                  <p className="ct5-warn-text">
                    {forgetMode === "delete"
                      ? memoryWorkspaceText.deletingWritesAForgettingTombstone
                      : memoryWorkspaceText.archivedEntriesNoLongerShow}
                  </p>
                  <div className="ct5-forget-row">
                    <input
                      className="text-input text-input-sm ct5-grow"
                      placeholder={memoryWorkspaceText.giveAReasonForArchivingOrDeleting}
                      value={forgetReason}
                      onChange={(event) => setForgetReason(event.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-primary btn-sm ct5-btn-danger"
                      disabled={forgetting}
                      onClick={() => void handleForget()}
                    >
                      {forgetting
                        ? memoryWorkspaceText.working
                        : forgetMode === "delete"
                          ? memoryWorkspaceText.confirmDelete
                          : memoryWorkspaceText.confirmArchive}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={forgetting}
                      onClick={() => {
                        setForgetMode(null);
                        setForgetError(null);
                      }}
                    >
                      {memoryWorkspaceText.cancel}
                    </button>
                  </div>
                  {forgetError !== null && <ErrorBlock message={forgetError} />}
                </div>
              )}

              <div className="ct5-detail-section">
                <h4 className="ct5-subtitle">{memoryWorkspaceText.tags}</h4>
                {selected.entry.tags.length > 0 ? (
                  <div className="ct5-tag-row">
                    {selected.entry.tags.map((tag) => (
                      <span key={tag} className="ct5-tag">
                        {tag}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="ct5-muted ct5-small">{memoryWorkspaceText.noTags}</p>
                )}
              </div>
              <div className="ct5-detail-section">
                <h4 className="ct5-subtitle">{memoryWorkspaceText.sourceReferences}</h4>
                {selected.entry.source_refs.length > 0 ? (
                  <ul className="ct5-bullet-list">
                    {selected.entry.source_refs.map((ref) => (
                      <li key={ref} className="ct5-mono ct5-small">
                        {ref}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="ct5-muted ct5-small">{memoryWorkspaceText.noSourceReferences}</p>
                )}
              </div>
              <div className="ct5-detail-section">
                <h4 className="ct5-subtitle">{memoryWorkspaceText.revisions}{selected.revisions.length}{commonText.closeParen}</h4>
                {selected.revisions.length === 0 ? (
                  <p className="ct5-muted ct5-small">{memoryWorkspaceText.noRevisionsYet}</p>
                ) : (
                  <ul className="ct5-bullet-list">
                    {selected.revisions.map((revision) => (
                      <li key={revision.id} className="ct5-small">
              <span>r{revision.revision}</span> {revision.change_reason || mt.noReason} · {revision.changed_by} · {formatTime(revision.created_at)}
                        {revision.revision < selected.entry.revision && (revision.has_snapshot ? (
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleRollback(revision.revision)}>{met.rollback}</button>
                        ) : <span className="ct5-muted"> · {met.noSnapshot}</span>)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

// ===========================================================================
// 2. 索引
// ===========================================================================

function IndexTab({ scopeId }: { readonly scopeId: string }) {
  const [index, setIndex] = useState<MemoryIndex | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    void ct5Api
      .scopeIndex(scopeId)
      .then((next) => {
        if (!alive) return;
        setIndex(next);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setError(ct5ErrorMessage(cause));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [scopeId, nonce]);

  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-index">
      <section className="ct5-card">
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">{memoryWorkspaceText.scopeIndexMEMORYMdStyle}</h3>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => setNonce((n) => n + 1)}
          >
            {memoryWorkspaceText.refreshIndex}
          </button>
        </div>
        {error !== null ? (
          <ErrorBlock message={error} />
        ) : loading && index === null ? (
          <p className="ct5-muted">{memoryWorkspaceText.loading}</p>
        ) : index === null ? (
          <p className="ct5-muted">{memoryWorkspaceText.noIndexYet}</p>
        ) : (
          <>
            <div className="ct5-stat-grid">
              <div className="ct5-stat">
                <span>{memoryWorkspaceText.entries2}</span>
                <strong>{index.entry_count}</strong>
              </div>
              <div className="ct5-stat">
                <span>{memoryWorkspaceText.estimatedTokens}</span>
                <strong>{formatTokenCount(index.token_estimate)}</strong>
              </div>
              <div className="ct5-stat">
                <span>{memoryWorkspaceText.truncated}</span>
                <strong>{index.truncated ? memoryWorkspaceText.yes : memoryWorkspaceText.no}</strong>
              </div>
              <div className="ct5-stat">
                <span>{memoryWorkspaceText.generatedAt}</span>
                <strong className="ct5-small">{formatTime(index.generated_at)}</strong>
              </div>
            </div>
            <pre className="ct5-pre">{index.content.length > 0 ? index.content : memoryWorkspaceText.theIndexIsEmpty}</pre>
          </>
        )}
      </section>
    </div>
  );
}

// ===========================================================================
// 3. 自动提取 / AutoDream
// ===========================================================================

interface AutomationTabProps {
  readonly scopeId: string;
  readonly onNotify: NotifyFn;
}

function AutomationTab({ scopeId, onNotify }: AutomationTabProps) {
  const [settings, setSettings] = useState<MemoryAutomationSettings | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [extractEnabled, setExtractEnabled] = useState(true);
  const [dreamEnabled, setDreamEnabled] = useState(true);
  const [intervalHours, setIntervalHours] = useState("24");
  const [minSessions, setMinSessions] = useState("5");
  const [extractMinChars, setExtractMinChars] = useState("4000");
  const [rawRetention, setRawRetention] = useState("0");
  const [extractHarness, setExtractHarness] = useState("");
  const [dreamHarness, setDreamHarness] = useState("");
  const [extractModel, setExtractModel] = useState("");
  const [dreamModel, setDreamModel] = useState("");
  const [models, setModels] = useState<AutomationModels | null>(null);
  const [harnessIds, setHarnessIds] = useState<readonly string[]>([]);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsFormError, setSettingsFormError] = useState<string | null>(null);

  const [dreams, setDreams] = useState<readonly MemoryDreamRun[]>([]);
  const [dreamsLoading, setDreamsLoading] = useState(true);
  const [dreamsError, setDreamsError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<readonly MemoryJob[]>([]);
  const [jobsLoading, setJobsLoading] = useState(true);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [dreamBusy, setDreamBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const applyLoadedSettings = (next: MemoryAutomationSettings): void => {
    setSettings(next);
    setExtractEnabled(next.extract_enabled);
    setDreamEnabled(next.dream_enabled);
    setIntervalHours(String(next.dream_min_interval_hours));
    setMinSessions(String(next.dream_min_sessions));
    setExtractMinChars(String(next.extract_min_chars));
    setRawRetention(String(next.extract_raw_retention_hours));
    setExtractHarness(next.extract_harness ?? "");
    setDreamHarness(next.dream_harness ?? "");
    setExtractModel(next.extract_model ?? "");
    setDreamModel(next.dream_model ?? "");
  };

  useEffect(() => {
    let alive = true;
    setSettingsLoading(true);
    setSettingsError(null);
    void ct5Api.getAutomationModels().then((m) => { if (alive) setModels(m); }).catch(() => undefined);
    void coreApi.listHarnesses().then((list) => { if (alive) setHarnessIds(list.map((h) => h.id)); }).catch(() => undefined);
    void ct5Api
      .getAutomationSettings()
      .then((next) => {
        if (!alive) return;
        applyLoadedSettings(next);
        setSettingsLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setSettingsError(ct5ErrorMessage(cause));
        setSettingsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [nonce]);

  useEffect(() => {
    let alive = true;
    setDreamsLoading(true);
    setDreamsError(null);
    void ct5Api
      .listDreams(scopeId, 20)
      .then((list) => {
        if (!alive) return;
        setDreams(list);
        setDreamsLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setDreamsError(ct5ErrorMessage(cause));
        setDreamsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [scopeId, nonce]);

  useEffect(() => {
    let alive = true;
    setJobsLoading(true);
    setJobsError(null);
    void ct5Api
      .listAutomationJobs({ scope_id: scopeId, limit: 20 })
      .then((list) => {
        if (!alive) return;
        setJobs(list);
        setJobsLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setJobsError(ct5ErrorMessage(cause));
        setJobsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [scopeId, nonce]);

  const handleSaveSettings = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (savingSettings) return;
    setSettingsFormError(null);
    const hours = Number(intervalHours);
    const sessions = Number(minSessions);
    if (!Number.isFinite(hours) || hours < 0) {
      setSettingsFormError(memoryWorkspaceText.theAutoDreamMinimumIntervalMust);
      return;
    }
    if (!Number.isInteger(sessions) || sessions < 1) {
      setSettingsFormError(memoryWorkspaceText.theAutoDreamMinimumSessionCount);
      return;
    }
    setSavingSettings(true);
    try {
      const next = await ct5Api.patchAutomationSettings({
        extract_enabled: extractEnabled,
        dream_enabled: dreamEnabled,
        dream_min_interval_hours: hours,
        dream_min_sessions: sessions,
        extract_min_chars: Math.max(80, Number(extractMinChars) || 4000),
        extract_raw_retention_hours: Math.max(0, Number(rawRetention) || 0),
        extract_harness: extractHarness === "" ? null : extractHarness,
        dream_harness: dreamHarness === "" ? null : dreamHarness,
        extract_model: extractModel.trim() === "" ? null : extractModel.trim(),
        dream_model: dreamModel.trim() === "" ? null : dreamModel.trim(),
      });
      setModels(await ct5Api.getAutomationModels().catch(() => null));
      applyLoadedSettings(next);
      onNotify("success", memoryWorkspaceText.memoryAutomationSettingsSaved);
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      setSettingsFormError(message);
      onNotify("error", message);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleRequestDream = async (): Promise<void> => {
    if (dreamBusy !== null) return;
    setDreamBusy("request");
    setActionError(null);
    try {
      const run = await ct5Api.requestDream(scopeId);
      onNotify("success", memoryWorkspaceText.manualConsolidationSubmittedRun(memoryDreamStatusLabel(run.status), run.id));
      setNonce((n) => n + 1);
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      setActionError(message);
      onNotify("error", message);
    } finally {
      setDreamBusy(null);
    }
  };

  const handleDreamAction = async (
    run: MemoryDreamRun,
    action: "cancel" | "rollback",
  ): Promise<void> => {
    if (dreamBusy !== null) return;
    if (action === "rollback") {
      const confirmed =
        typeof window !== "undefined" && typeof window.confirm === "function"
          ? window.confirm(memoryWorkspaceText.rollBackThisAutoDreamConsolidation)
          : true;
      if (!confirmed) return;
    }
    setDreamBusy(`${action}:${run.id}`);
    setActionError(null);
    try {
      const updated =
        action === "cancel" ? await ct5Api.cancelDream(run.id) : await ct5Api.rollbackDream(run.id);
      setDreams((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      onNotify("success", action === "cancel" ? memoryWorkspaceText.consolidationRunCanceled : memoryWorkspaceText.consolidationRunRolledBack);
      setNonce((n) => n + 1);
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      setActionError(message);
      onNotify("error", message);
    } finally {
      setDreamBusy(null);
    }
  };

  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-automation">
      <p className="ct5-policy-note">{automationPolicyNote()}</p>

      <form className="ct5-card ct5-form" onSubmit={(event) => void handleSaveSettings(event)}>
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">{memoryWorkspaceText.automationSettings}</h3>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={settingsLoading}
            onClick={() => setNonce((n) => n + 1)}
          >
            {memoryWorkspaceText.refresh}
          </button>
        </div>
        {settingsError !== null ? (
          <ErrorBlock message={settingsError} />
        ) : settingsLoading && settings === null ? (
          <p className="ct5-muted">{memoryWorkspaceText.loading}</p>
        ) : (
          <>
            <div className="ct5-check-row">
              <label className="ct5-check">
                <input
                  type="checkbox"
                  checked={extractEnabled}
                  onChange={(event) => setExtractEnabled(event.target.checked)}
                />
                {memoryWorkspaceText.extractMemoryAutomaticallyAfterEach}
              </label>
              <label className="ct5-check">
                <input
                  type="checkbox"
                  checked={dreamEnabled}
                  onChange={(event) => setDreamEnabled(event.target.checked)}
                />
                {memoryWorkspaceText.runAutoDreamConsolidationOnA}
              </label>
            </div>
            <div className="ct5-form-grid">
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-dream-hours">
                  {memoryWorkspaceText.autoDreamMinimumIntervalHours}
                </label>
                <input
                  id="ct5-dream-hours"
                  className="text-input"
                  inputMode="decimal"
                  value={intervalHours}
                  onChange={(event) => setIntervalHours(event.target.value)}
                />
              </div>
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-dream-sessions">
                  {memoryWorkspaceText.autoDreamMinimumSessions}
                </label>
                <input
                  id="ct5-dream-sessions"
                  className="text-input"
                  inputMode="numeric"
                  value={minSessions}
                  onChange={(event) => setMinSessions(event.target.value)}
                />
              </div>
            </div>
            {models !== null && (["extract", "dream"] as const).map((kind) => (
              <p key={kind} className={models[kind].configured ? "ct5-muted ct5-small" : "ct5-warn-text"}>
                {models[kind].configured
                  ? met.modelConfigured(kind === "extract" ? met.extract : met.dream, models[kind].harness, models[kind].model)
                  : met.modelNotConfigured(kind === "extract" ? met.extract : met.dream)}
              </p>
            ))}
            <div className="ct5-form-grid">
              {([
                ["extract-harness", met.extractHarness, extractHarness, setExtractHarness],
                ["dream-harness", met.dreamHarness, dreamHarness, setDreamHarness],
              ] as const).map(([id, label, value, setter]) => (
                <div className="ct5-field" key={id}>
                  <label className="field-label" htmlFor={`ct5-${id}`}>{label}</label>
                  <select id={`ct5-${id}`} className="select" value={value} onChange={(e) => setter(e.target.value)}>
                    <option value="">{met.notConfiguredOption}</option>
                    {[...new Set([...harnessIds, ...(value ? [value] : [])])].map((h) => <option key={h} value={h}>{h}</option>)}
                  </select>
                </div>
              ))}
              {([
                ["extract-model", extractModel, setExtractModel],
                ["dream-model", dreamModel, setDreamModel],
              ] as const).map(([id, value, setter]) => (
                <div className="ct5-field" key={id}>
                  <label className="field-label" htmlFor={`ct5-${id}`}>{met.backgroundModel}</label>
                  <input id={`ct5-${id}`} className="text-input" value={value} onChange={(e) => setter(e.target.value)} />
                </div>
              ))}
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-extract-min-chars">{met.extractMinChars}</label>
                <input id="ct5-extract-min-chars" className="text-input" inputMode="numeric" value={extractMinChars} onChange={(e) => setExtractMinChars(e.target.value)} />
              </div>
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-extract-retention">{met.extractRawRetention}</label>
                <input id="ct5-extract-retention" className="text-input" inputMode="numeric" value={rawRetention} onChange={(e) => setRawRetention(e.target.value)} />
              </div>
            </div>
            {settings !== null && (
              <p className="ct5-muted ct5-small">
                {memoryWorkspaceText.reserveEstimatesExtraction}{formatTokenCount(settings.extract_reserve_tokens)}{memoryWorkspaceText.tokensConsolidation}{" "}
                {formatTokenCount(settings.dream_reserve_tokens)} token
              </p>
            )}
            {settingsFormError !== null && <ErrorBlock message={settingsFormError} />}
            <div className="ct5-form-actions">
              <button type="submit" className="btn btn-primary btn-sm" disabled={savingSettings}>
                {savingSettings ? memoryWorkspaceText.saving : memoryWorkspaceText.saveSettings}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={dreamBusy !== null}
                onClick={() => void handleRequestDream()}
              >
                {dreamBusy === "request" ? memoryWorkspaceText.submitting : memoryWorkspaceText.runConsolidationNow}
              </button>
            </div>
          </>
        )}
      </form>

      {actionError !== null && <ErrorBlock message={actionError} />}

      <section className="ct5-card">
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">{memoryWorkspaceText.autoDreamRuns}</h3>
          <span className="ct5-muted ct5-small">{dreams.length}{memoryWorkspaceText.items}</span>
        </div>
        {dreamsError !== null ? (
          <ErrorBlock message={dreamsError} />
        ) : dreamsLoading && dreams.length === 0 ? (
          <p className="ct5-muted">{memoryWorkspaceText.loading}</p>
        ) : dreams.length === 0 ? (
          <p className="ct5-muted">{memoryWorkspaceText.noConsolidationRunsYet}</p>
        ) : (
          <ul className="ct5-list">
            {dreams.map((run) => {
              const canCancel = run.status === "pending" || run.status === "running";
              const canRollback = run.status === "completed" && run.rolled_back_at === null;
              return (
                <li key={run.id} className="ct5-subcard">
                  <div className="ct5-title-row">
                    <span className="ct5-badge ct5-badge-muted">
                      {memoryDreamStatusLabel(run.status)}
                    </span>
                    <span className="ct5-mono ct5-small">{run.id}</span>
                    <span className="ct5-muted ct5-small">
                      {memoryWorkspaceText.created2}{formatTime(run.created_at)}
                    </span>
                    {run.rolled_back_at !== null && (
                      <span className="ct5-tag ct5-tag-warn">
                        {memoryWorkspaceText.rolledBack}{formatTime(run.rolled_back_at)}{commonText.closeParen}
                      </span>
                    )}
                  </div>
                  <p className="ct5-text">
                    {memoryWorkspaceText.summary}{run.report?.summary ?? memoryWorkspaceText.noReportYet}
                  </p>
                  {run.report !== null && (
                    <div className="ct5-meta-row">
                      <span>{memoryWorkspaceText.created3}{run.report.created_entry_ids.length}</span>
                      <span>{memoryWorkspaceText.archived}{run.report.archived_entry_ids.length}</span>
                      <span>{memoryWorkspaceText.conflicts}{run.report.conflicts.length}</span>
                      <span>{memoryWorkspaceText.skipped}{run.report.skipped.length}</span>
                      <span>
                        {`tokens${commonText.colon}`}
                        {run.report.tokens === null ? "—" : formatTokenCount(run.report.tokens)}
                      </span>
                      <span>{memoryWorkspaceText.usageSource}{run.report.usage_source ?? "—"}</span>
                    </div>
                  )}
                  {(canCancel || canRollback) && (
                    <div className="ct5-actions">
                      {canCancel && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={dreamBusy !== null}
                          onClick={() => void handleDreamAction(run, "cancel")}
                        >
                          {dreamBusy === `cancel:${run.id}` ? memoryWorkspaceText.canceling : memoryWorkspaceText.cancel}
                        </button>
                      )}
                      {canRollback && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={dreamBusy !== null}
                          onClick={() => void handleDreamAction(run, "rollback")}
                        >
                          {dreamBusy === `rollback:${run.id}` ? memoryWorkspaceText.rollingBack : memoryWorkspaceText.rollBack}
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="ct5-card">
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">{memoryWorkspaceText.backgroundMemoryJobsLatest20}</h3>
          <span className="ct5-muted ct5-small">{jobs.length}{memoryWorkspaceText.items}</span>
        </div>
        {jobsError !== null ? (
          <ErrorBlock message={jobsError} />
        ) : jobsLoading && jobs.length === 0 ? (
          <p className="ct5-muted">{memoryWorkspaceText.loading}</p>
        ) : jobs.length === 0 ? (
          <p className="ct5-muted">{memoryWorkspaceText.noBackgroundJobsYet}</p>
        ) : (
          <ul className="ct5-list">
            {jobs.map((job) => (
              <li key={job.id} className="ct5-job-row">
                <span className="ct5-tag">{memoryJobKindLabel(job.kind)}</span>
                <span className="ct5-tag">{memoryJobStatusLabel(job.status)}</span>
                <span className="ct5-muted ct5-small">
                  {memoryWorkspaceText.attempts}{job.attempts}/{job.max_attempts}
                </span>
                <span className="ct5-muted ct5-small">{formatTime(job.created_at)}</span>
                <span className="ct5-event-data">
                  {job.error !== null && job.error.length > 0
                    ? memoryWorkspaceText.error(job.error)
                    : summarizeJson(job.result, 100)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// ===========================================================================
// 4. 权限（授权列表）
// ===========================================================================

interface GrantsTabProps {
  readonly scopeId: string;
  readonly onNotify: NotifyFn;
}

function GrantsTab({ scopeId, onNotify }: GrantsTabProps) {
  const [grants, setGrants] = useState<readonly MemoryScopeGrant[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  const [principalKind, setPrincipalKind] = useState<string>("session");
  const [principalId, setPrincipalId] = useState("");
  const [canRead, setCanRead] = useState(true);
  const [canWrite, setCanWrite] = useState(false);
  const [canForget, setCanForget] = useState(false);
  const [formErrors, setFormErrors] = useState<readonly string[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    void ct5Api
      .listGrants(scopeId)
      .then((list) => {
        if (!alive) return;
        setGrants(list);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setError(ct5ErrorMessage(cause));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [scopeId, nonce]);

  const handleGrant = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    setFormErrors([]);
    const built = buildGrantBody({
      principal_kind: principalKind,
      principal_id: principalId,
      can_read: canRead,
      can_write: canWrite,
      can_forget: canForget,
    });
    if (!built.ok) {
      setFormErrors(built.errors);
      return;
    }
    setSaving(true);
    try {
      const grant = await ct5Api.grantScope(scopeId, built.body);
      setGrants((previous) => [...previous, grant]);
      setPrincipalId("");
      onNotify("success", memoryWorkspaceText.granted(principalKindLabel(grant.principal_kind), grant.principal_id));
      setNonce((n) => n + 1);
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      setFormErrors([message]);
      onNotify("error", message);
    } finally {
      setSaving(false);
    }
  };

  const flag = (value: boolean): string => (value ? memoryWorkspaceText.yes : memoryWorkspaceText.no);

  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-grants">
      <section className="ct5-card">
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">{memoryWorkspaceText.scopeGrants}</h3>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => setNonce((n) => n + 1)}
          >
            {memoryWorkspaceText.refresh}
          </button>
        </div>
        {error !== null ? (
          <ErrorBlock message={error} />
        ) : loading && grants.length === 0 ? (
          <p className="ct5-muted">{memoryWorkspaceText.loading}</p>
        ) : grants.length === 0 ? (
          <p className="ct5-muted">{memoryWorkspaceText.noGrantsYet}</p>
        ) : (
          <ul className="ct5-list">
            {grants.map((grant) => (
              <li key={grant.id} className="ct5-grant-row">
                <span className="ct5-tag">{principalKindLabel(grant.principal_kind)}</span>
                <span className="ct5-mono">{grant.principal_id}</span>
                <span className="ct5-muted ct5-small">
                  {memoryWorkspaceText.read}{flag(grant.can_read)}{memoryWorkspaceText.write}{flag(grant.can_write)}{memoryWorkspaceText.forget}
                  {flag(grant.can_forget)}
                </span>
                <span className="ct5-muted ct5-small">{formatTime(grant.created_at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <form className="ct5-card ct5-form" onSubmit={(event) => void handleGrant(event)}>
        <h3 className="ct5-card-title">{memoryWorkspaceText.addAGrant}</h3>
        <div className="ct5-form-grid">
          <div className="ct5-field">
            <label className="field-label" htmlFor="ct5-grant-kind">
              {memoryWorkspaceText.principalKind}
            </label>
            <select
              id="ct5-grant-kind"
              className="select"
              value={principalKind}
              onChange={(event) => setPrincipalKind(event.target.value)}
            >
              {MEMORY_SCOPE_PRINCIPAL_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {principalKindLabel(kind)}
                </option>
              ))}
            </select>
          </div>
          <div className="ct5-field">
            <label className="field-label" htmlFor="ct5-grant-id">
              {memoryWorkspaceText.principalId}
            </label>
            <input
              id="ct5-grant-id"
              className="text-input"
              value={principalId}
              placeholder={memoryWorkspaceText.forExampleASessionAgent}
              onChange={(event) => setPrincipalId(event.target.value)}
            />
          </div>
        </div>
        <div className="ct5-check-row">
          <label className="ct5-check">
            <input
              type="checkbox"
              checked={canRead}
              onChange={(event) => setCanRead(event.target.checked)}
            />
            {memoryWorkspaceText.canReadRead}
          </label>
          <label className="ct5-check">
            <input
              type="checkbox"
              checked={canWrite}
              onChange={(event) => setCanWrite(event.target.checked)}
            />
            {memoryWorkspaceText.canWriteWrite}
          </label>
          <label className="ct5-check">
            <input
              type="checkbox"
              checked={canForget}
              onChange={(event) => setCanForget(event.target.checked)}
            />
            {memoryWorkspaceText.canForgetForget}
          </label>
        </div>
        {formErrors.length > 0 && (
          <div className="ct5-error-block" role="alert">
            {formErrors.map((message, index) => (
              <p key={`${index}-${message}`}>{message}</p>
            ))}
          </div>
        )}
        <div className="ct5-form-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
            {saving ? memoryWorkspaceText.granting : memoryWorkspaceText.addGrant}
          </button>
        </div>
      </form>
    </div>
  );
}

// ===========================================================================
// 5. 规则提案
// ===========================================================================

interface ProposalsTabProps {
  readonly scopeId: string;
  readonly onNotify: NotifyFn;
}

function ProposalsTab({ scopeId, onNotify }: ProposalsTabProps) {
  const [proposals, setProposals] = useState<readonly MemoryRuleProposal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    void ct5Api
      .listRuleProposals(scopeId)
      .then((list) => {
        if (!alive) return;
        setProposals(list);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setError(ct5ErrorMessage(cause));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [scopeId, nonce]);

  const handleRespond = async (
    proposal: MemoryRuleProposal,
    decision: "approve" | "reject",
  ): Promise<void> => {
    if (respondingId !== null) return;
    setRespondingId(proposal.id);
    setActionError(null);
    try {
      const updated = await ct5Api.respondRuleProposal(proposal.id, decision);
      setProposals((previous) =>
        previous.map((item) => (item.id === updated.id ? updated : item)),
      );
      onNotify("success", memoryWorkspaceText.ruleProposalIsNow(proposal.title, ruleProposalStatusLabel(updated.status)));
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      setActionError(message);
      onNotify("error", message);
    } finally {
      setRespondingId(null);
    }
  };

  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-proposals">
      <section className="ct5-card">
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">{memoryWorkspaceText.ruleProposalsHumanApprovalOnly}</h3>
          <span className="ct5-muted ct5-small">{proposals.length}{memoryWorkspaceText.items}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => setNonce((n) => n + 1)}
          >
            {memoryWorkspaceText.refresh}
          </button>
        </div>
        {actionError !== null && <ErrorBlock message={actionError} />}
        {error !== null ? (
          <ErrorBlock message={error} />
        ) : loading && proposals.length === 0 ? (
          <p className="ct5-muted">{memoryWorkspaceText.loading}</p>
        ) : proposals.length === 0 ? (
          <p className="ct5-muted">{memoryWorkspaceText.noRuleProposalsYet}</p>
        ) : (
          <ul className="ct5-list">
            {proposals.map((proposal) => {
              const pending = proposal.status === "pending_approval";
              return (
                <li key={proposal.id} className={`ct5-subcard${pending ? " is-pending" : ""}`}>
                  <div className="ct5-title-row">
                    <strong>{proposal.title}</strong>
                    <span
                      className={`ct5-badge ct5-badge-${pending ? "warn" : proposal.status === "approved" ? "ok" : "bad"}`}
                    >
                      {ruleProposalStatusLabel(proposal.status)}
                    </span>
                    <span className="ct5-muted ct5-small">{formatTime(proposal.created_at)}</span>
                  </div>
                  <p className="ct5-note">{memoryWorkspaceText.rationale}{proposal.rationale}</p>
                  <p className="ct5-text">{memoryWorkspaceText.proposedRule}{proposal.proposed_rule}</p>
                  {proposal.source_entry_ids.length > 0 && (
                    <p className="ct5-muted ct5-small">
                      {memoryWorkspaceText.sourceEntries}{proposal.source_entry_ids.join(commonText.listSep)}
                    </p>
                  )}
                  {pending && (
                    <div className="ct5-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={respondingId !== null}
                        onClick={() => void handleRespond(proposal, "approve")}
                      >
                        {memoryWorkspaceText.approve}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={respondingId !== null}
                        onClick={() => void handleRespond(proposal, "reject")}
                      >
                        {memoryWorkspaceText.reject}
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

// ===========================================================================
// 6. 旧记忆扫描导入（D-041）
// ===========================================================================

interface LegacyTabProps {
  readonly scopeId: string;
  readonly onNotify: NotifyFn;
  readonly onImported: () => void;
}

function parseLegacyPaths(input: string): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const part of input.split(/[\n,，]+/)) {
    const path = part.trim();
    if (path.length === 0 || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  return paths;
}

function LegacyTab({ scopeId, onNotify, onImported }: LegacyTabProps) {
  const [pathsInput, setPathsInput] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<LegacyScanResult | null>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<LegacyImportResult | null>(null);
  const [kindChoices, setKindChoices] = useState<Record<string, "rule" | "memory">>({});

  const handleScan = async (): Promise<void> => {
    if (scanning) return;
    setScanError(null);
    setImportError(null);
    setImportResult(null);
    const paths = parseLegacyPaths(pathsInput);
    if (paths.length === 0) {
      setScanError(memoryWorkspaceText.enterAtLeastOneLocal);
      return;
    }
    if (paths.length > 20) {
      setScanError(memoryWorkspaceText.atMost20PathsPer(paths.length));
      return;
    }
    setScanning(true);
    try {
      const result = await ct5Api.scanLegacy(paths);
      setScanResult(result);
      setSelectedIds(new Set());
    } catch (cause) {
      setScanError(ct5ErrorMessage(cause));
    } finally {
      setScanning(false);
    }
  };

  const toggleCandidate = (candidateId: string): void => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(candidateId)) next.delete(candidateId);
      else next.add(candidateId);
      return next;
    });
  };

  const handleImport = async (): Promise<void> => {
    if (importing || scanResult === null) return;
    const chosen = scanResult.candidates.filter((candidate) => selectedIds.has(candidate.candidate_id));
    if (chosen.length === 0) {
      setImportError(memoryWorkspaceText.selectTheCandidatesToImport);
      return;
    }
    if (chosen.length > 50) {
      setImportError(memoryWorkspaceText.atMost50ItemsPer(chosen.length));
      return;
    }
    setImporting(true);
    setImportError(null);
    setImportResult(null);
    try {
      // C15：拿不准的块必须用户定去向，不默默当记忆。
      if (chosen.some((c) => c.kind === "unsure" && kindChoices[c.candidate_id] === undefined)) {
        setImportError(met.legacyPickFirst);
        setImporting(false);
        return;
      }
      const items = chosen.map((candidate) => legacyCandidateToImportItem(candidate, scopeId,
        kindChoices[candidate.candidate_id] !== undefined ? { kind: kindChoices[candidate.candidate_id]! } : undefined));
      const result = await ct5Api.importLegacy(scopeId, items);
      setImportResult(result);
      onNotify("success", memoryWorkspaceText.legacyMemoryImportDoneCreated(result.created, result.updated));
      setSelectedIds(new Set());
      onImported();
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      setImportError(message);
      onNotify("error", message);
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-legacy">
      <section className="ct5-card">
        <h3 className="ct5-card-title">{memoryWorkspaceText.readOnlyLegacyMemoryScan}</h3>
        <p className="ct5-policy-note">
          {memoryWorkspaceText.thisOnlyScansLocalPaths}
        </p>
        <div className="ct5-field">
          <label className="field-label" htmlFor="ct5-legacy-paths">
            {memoryWorkspaceText.localPathsOnePerLine}
          </label>
          <textarea
            id="ct5-legacy-paths"
            className="ct5-textarea ct5-mono-box"
            rows={3}
            placeholder={memoryWorkspaceText.forExampleCUsersYou}
            value={pathsInput}
            onChange={(event) => setPathsInput(event.target.value)}
          />
        </div>
        <div className="ct5-form-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={scanning}
            onClick={() => void handleScan()}
          >
            {scanning ? memoryWorkspaceText.scanning : memoryWorkspaceText.scanReadOnly}
          </button>
          <span className="ct5-muted ct5-small">{memoryWorkspaceText.currentImportTarget}{scopeId}</span>
        </div>
        {scanError !== null && <ErrorBlock message={scanError} />}
      </section>

      {scanResult !== null && (
        <section className="ct5-card">
          <div className="ct5-card-head">
            <h3 className="ct5-card-title">{memoryWorkspaceText.scanCandidates}</h3>
            <span className="ct5-muted ct5-small">
              {memoryWorkspaceText.scanned}{scanResult.scanned_files}{memoryWorkspaceText.files}{scanResult.candidates.length}{memoryWorkspaceText.candidatesSelected}{selectedIds.size}{memoryWorkspaceText.items}
            </span>
          </div>
          <p className="ct5-policy-note">{met.legacyUnsureNote}</p>
          {scanResult.candidates.length === 0 ? (
            <p className="ct5-muted">{memoryWorkspaceText.noImportableCandidatesFound}</p>
          ) : (
            <ul className="ct5-list">
              {scanResult.candidates.map((candidate: LegacyCandidate) => {
                const checked = selectedIds.has(candidate.candidate_id);
                const title = legacyCandidateDisplayTitle(candidate);
                return (
                  <li key={candidate.candidate_id} className="ct5-subcard">
                    <label className="ct5-legacy-item">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleCandidate(candidate.candidate_id)}
                      />
                      <span className="ct5-legacy-main">
                        <span className="ct5-title-row">
                          <strong>{title}</strong>
                          <span className="ct5-tag">
                            {memoryEntryTypeLabel(candidate.suggested_type)}
                          </span>
                          <span className="ct5-tag">
                            {memoryWorkspaceText.suggestedScope}{scopeKindLabel(candidate.suggested_scope_kind)}
                          </span>
                          <span className="ct5-muted ct5-small">
                            {memoryWorkspaceText.confidence}{Math.round(candidate.confidence * 100)}%
                          </span>
                        </span>
                        <span className={`ct5-badge ${candidate.kind === "rule" ? "ct5-badge-warn" : candidate.kind === "unsure" ? "ct5-badge-bad" : "ct5-badge-muted"}`}>
                            {candidate.kind === "rule" ? met.legacyKindRule : candidate.kind === "unsure" ? met.legacyKindUnsure : met.legacyKindMemory}
                        </span>
                        <span className="ct5-muted ct5-small">{candidate.kind_reason}</span>
                        <span className="ct5-text">{candidate.excerpt}</span>
                        {checked && (
                          <span className="ct5-check-row" onClick={(e) => e.preventDefault()}>
                            {(["memory", "rule"] as const).map((kind) => (
                              <label key={kind} className="ct5-check">
                                <input type="radio" name={`legacy-kind-${candidate.candidate_id}`}
                                  checked={(kindChoices[candidate.candidate_id] ?? (candidate.kind === "unsure" ? undefined : candidate.kind)) === kind}
                                  onChange={() => setKindChoices((old) => ({ ...old, [candidate.candidate_id]: kind }))} />
                                {kind === "rule" ? met.legacyKindRule : met.legacyKindMemory}
                              </label>
                            ))}
                          </span>
                        )}
                        <span className="ct5-mono ct5-small ct5-muted">
                          {memoryWorkspaceText.source}{candidate.source_path}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}

          {scanResult.skipped.length > 0 && (
            <div className="ct5-detail-section">
              <h4 className="ct5-subtitle">{memoryWorkspaceText.skipped2}{scanResult.skipped.length}{commonText.closeParen}</h4>
              <ul className="ct5-bullet-list">
                {scanResult.skipped.map((item, index) => (
                  <li key={`${index}-${item}`} className="ct5-small ct5-muted">
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="ct5-form-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={importing || selectedIds.size === 0}
              onClick={() => void handleImport()}
            >
              {importing ? memoryWorkspaceText.importing : memoryWorkspaceText.confirmImportOfAllSelected(selectedIds.size)}
            </button>
            <span className="ct5-muted ct5-small">
              {memoryWorkspaceText.importsIntoTheCurrentScope}{scopeId}{memoryWorkspaceText.nothingIsSelectedOrImported}
            </span>
          </div>
          {importError !== null && <ErrorBlock message={importError} />}
          {importResult !== null && (
            <p className="ct5-success-text">
              {met.legacyImported(importResult.entries.length, importResult.rule_proposal_ids.length)}
            </p>
          )}
        </section>
      )}
    </div>
  );
}

// ===========================================================================
// 7. 接管状态（C10 活数据，见 TakeoverTab.tsx——静态矩阵已删）
// ===========================================================================

// ===========================================================================
// 主组件
// ===========================================================================

export function MemoryWorkspace() {
  const [scopes, setScopes] = useState<readonly MemoryScope[]>([]);
  const [scopesLoading, setScopesLoading] = useState(true);
  const [scopesError, setScopesError] = useState<string | null>(null);
  const [selectedScopeId, setSelectedScopeId] = useState<string | null>(null);
  const [scopeQuery, setScopeQuery] = useState("");

  const [showNewScope, setShowNewScope] = useState(false);
  const [newScopeKind, setNewScopeKind] = useState<MemoryScopeKind>("project");
  const [newScopeName, setNewScopeName] = useState("");
  const [scopeFormErrors, setScopeFormErrors] = useState<readonly string[]>([]);
  const [creatingScope, setCreatingScope] = useState(false);

  const [tab, setTab] = useState<MemoryTab>("entries");
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [entriesNonce, setEntriesNonce] = useState(0);

  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<{ readonly filename: string; readonly text: string } | null>(
    null,
  );
  const [copied, setCopied] = useState(false);

  const [importText, setImportText] = useState("");
  const [importing, setImporting] = useState(false);
  const [importErrors, setImportErrors] = useState<readonly string[]>([]);
  const [importResult, setImportResult] = useState<{
    readonly created: number;
    readonly updated: number;
    readonly skipped: number;
  } | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const notify = useCallback<NotifyFn>((kind, message) => {
    if (mountedRef.current) setNotice({ kind, message });
  }, []);

  const loadScopes = useCallback(async (preferId?: string): Promise<void> => {
    setScopesLoading(true);
    setScopesError(null);
    try {
      const list = await ct5Api.listScopes();
      if (!mountedRef.current) return;
      setScopes(list);
      setSelectedScopeId((previous) => {
        const want = preferId ?? previous;
        if (want !== null && list.some((scope) => scope.id === want)) return want;
        const userDefault = list.find((scope) => scope.id === "scope_user_default");
        return userDefault?.id ?? list[0]?.id ?? null;
      });
    } catch (cause) {
      if (mountedRef.current) setScopesError(ct5ErrorMessage(cause));
    } finally {
      if (mountedRef.current) setScopesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadScopes();
  }, [loadScopes]);

  const selectedScope = scopes.find((scope) => scope.id === selectedScopeId) ?? null;
  const needle = scopeQuery.trim().toLowerCase();
  const filteredScopes = scopes.filter((scope) =>
    `${scope.name} ${scope.kind} ${scopeKindLabel(scope.kind)} ${scope.id}`.toLowerCase().includes(needle),
  );
  const selectionVisible = filteredScopes.some((scope) => scope.id === selectedScopeId);
  const scopeBusy = scopesLoading || creatingScope || exporting || importing;

  const handleCreateScope = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (creatingScope) return;
    const name = newScopeName.trim();
    if (name.length === 0) {
      setScopeFormErrors([memoryWorkspaceText.theScopeNameCanT]);
      return;
    }
    setScopeFormErrors([]);
    setCreatingScope(true);
    try {
      const created = await ct5Api.createScope({
        kind: newScopeKind,
        owner: "owner",
        name,
        access_policy: "granted",
      });
      if (!mountedRef.current) return;
      notify("success", memoryWorkspaceText.createdScope(created.name));
      setShowNewScope(false);
      setNewScopeName("");
      await loadScopes(created.id);
      setExportResult(null);
      setExportError(null);
      setImportErrors([]);
      setImportResult(null);
    } catch (cause) {
      if (mountedRef.current) setScopeFormErrors([ct5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setCreatingScope(false);
    }
  };

  const handleSelectScope = (scopeId: string): void => {
    setSelectedScopeId(scopeId);
    setExportResult(null);
    setExportError(null);
    setCopied(false);
    setImportErrors([]);
    setImportResult(null);
  };

  const handleExport = async (): Promise<void> => {
    if (selectedScopeId === null || exporting) return;
    setExporting(true);
    setExportError(null);
    setCopied(false);
    try {
      const exportJson = await ct5Api.exportScope(selectedScopeId);
      if (!mountedRef.current) return;
      const download = buildExportDownload(exportJson);
      setExportResult(download);
      try {
        triggerBrowserDownload(download.filename, download.text);
      } catch {
        /* 浏览器下载失败时，仍可使用下方文本框手动复制 */
      }
      notify("success", memoryWorkspaceText.exportedMemories(exportJson.entries.length, download.filename));
    } catch (cause) {
      if (mountedRef.current) setExportError(ct5ErrorMessage(cause));
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  };

  const handleCopyExport = async (): Promise<void> => {
    if (exportResult === null) return;
    const ok = await copyText(exportResult.text);
    setCopied(ok);
  };

  const handleImport = async (): Promise<void> => {
    if (selectedScopeId === null || importing) return;
    setImportErrors([]);
    setImportResult(null);
    const parsed = parseImportJson(importText, selectedScopeId);
    if (!parsed.ok) {
      setImportErrors(parsed.errors);
      return;
    }
    setImporting(true);
    try {
      const result = await ct5Api.importEntries(parsed.body);
      if (!mountedRef.current) return;
      setImportResult({
        created: result.created,
        updated: result.updated,
        skipped: result.skipped,
      });
      notify(
        "success",
        memoryWorkspaceText.memoryImportDoneCreatedUpdated(result.created, result.updated, result.skipped),
      );
      setEntriesNonce((n) => n + 1);
    } catch (cause) {
      if (mountedRef.current) setImportErrors([ct5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setImporting(false);
    }
  };

  return (
    <div className="ct5-workspace ct5-memory-ws" data-testid="ct5-memory-workspace">
      <header className="ct5-ws-header">
        <div className="ct5-ws-header-main">
          <h1 className="ct5-ws-title">{mt.title}</h1>
          <p className="ct5-ws-subtitle">{mt.subtitle}</p>
        </div>
        <div className="ct5-ws-header-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={scopeBusy}
            onClick={() => void loadScopes()}
          >
            {mt.refreshScopes}
          </button>
        </div>
      </header>

      {notice !== null && (
        <div className={`ct5-notice ct5-notice-${notice.kind}`} role="status">
          <span>{notice.message}</span>
          <button
            type="button"
            className="ct5-notice-close"
            aria-label={memoryWorkspaceText.dismiss}
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      )}

      <div className="ct5-workspace-body ct5-memory-body">
        <section className="ct5-card">
          <div className="ct5-scope-row">
            <label className="field-label" htmlFor="ct5-scope-select">{mt.scope}</label>
            <div className="ct5-scope-control">
              <ShellSearchIcon size={15} />
              <input className="text-input" type="search" aria-label={mt.searchScope} placeholder={mt.searchScope} value={scopeQuery}
                onChange={(event) => setScopeQuery(event.target.value)} />
            </div>
            <select id="ct5-scope-select" className="select ct5-scope-select" value={selectedScopeId ?? ""}
              disabled={scopeBusy || filteredScopes.length === 0} onChange={(event) => handleSelectScope(event.target.value)}>
              {!selectedScope && <option value="">{mt.noScopes}</option>}
              {selectedScope && !selectionVisible && <option value={selectedScope.id}>{scopeDisplayName(selectedScope)}</option>}
              {filteredScopes.map((scope) => <option key={scope.id} value={scope.id}>{scopeDisplayName(scope)}</option>)}
            </select>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
              setShowNewScope((open) => !open);
              setScopeFormErrors([]);
            }}>{showNewScope ? mt.collapseScope : mt.newScope}</button>
          </div>

        {selectedScope !== null && (
          <p className="ct5-muted ct5-small">
            {mt.policy}{scopeAccessPolicyLabel(selectedScope.access_policy)} · {mt.owner}{selectedScope.owner} · {ui.updated}{formatTime(selectedScope.updated_at)}
          </p>
        )}

        {scopesError !== null && (
          <div className="ct5-error-block" role="alert">
            <p>{scopesError}</p>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void loadScopes()}
            >
              {memoryWorkspaceText.retry}
            </button>
          </div>
        )}
        {scopesLoading && scopes.length === 0 && scopesError === null && (
          <p className="ct5-muted">{memoryWorkspaceText.loadingScopes}</p>
        )}
        {!scopesLoading && scopes.length === 0 && scopesError === null && <p className="ct5-muted">{mt.emptyScopes}</p>}

        {showNewScope && (
          <form className="ct5-form ct5-new-scope-form" onSubmit={(event) => void handleCreateScope(event)}>
            <div className="ct5-form-grid">
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-scope-kind">
                  {memoryWorkspaceText.scopeKind}
                </label>
                <select
                  id="ct5-scope-kind"
                  className="select"
                  value={newScopeKind}
                  onChange={(event) => setNewScopeKind(event.target.value as MemoryScopeKind)}
                >
                  {MEMORY_SCOPE_KINDS.map((kind) => (
                    <option key={kind} value={kind}>
                      {scopeKindLabel(kind)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-scope-name">
                  {memoryWorkspaceText.name}
                </label>
                <input
                  id="ct5-scope-name"
                  className="text-input"
                  value={newScopeName}
                  maxLength={120}
                  placeholder={memoryWorkspaceText.forExampleProjectAlphaMemory}
                  onChange={(event) => setNewScopeName(event.target.value)}
                />
              </div>
            </div>
            <p className="ct5-hint">
              {memoryWorkspaceText.newScopesAlwaysBelongTo}
            </p>
            {scopeFormErrors.length > 0 && (
              <div className="ct5-error-block" role="alert">
                {scopeFormErrors.map((message, index) => (
                  <p key={`${index}-${message}`}>{message}</p>
                ))}
              </div>
            )}
            <div className="ct5-form-actions">
              <button type="submit" className="btn btn-primary btn-sm" disabled={scopeBusy}>
                {creatingScope ? ui.creating : mt.createScope}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={creatingScope}
                onClick={() => {
                  setShowNewScope(false);
                  setNewScopeName("");
                  setScopeFormErrors([]);
                }}
              >
                {memoryWorkspaceText.cancel}
              </button>
            </div>
          </form>
        )}
        </section>
        {selectedScope !== null && (
          <div className="ct5-memory-content">
            <details className="ct5-card ct5-io-card">
            <summary className="ct5-io-summary">
              <strong>{mt.io}</strong>
              <span className="ct5-muted ct5-small">{mt.target}{scopeDisplayName(selectedScope)}</span>
            </summary>
            <div className="ct5-form">
              <div className="ct5-io-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={scopeBusy}
                  onClick={() => void handleExport()}
                >
                {exporting ? mt.exporting : mt.export}
              </button>
              {exportResult !== null && (
                <>
                  <span className="ct5-muted ct5-small">
                    {memoryWorkspaceText.generated}{exportResult.filename}{memoryWorkspaceText.ifItDidnTDownload}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void handleCopyExport()}
                  >
                    {copied ? memoryWorkspaceText.copied : memoryWorkspaceText.copyJson}
                  </button>
                </>
              )}
            </div>
            {exportError !== null && <ErrorBlock message={exportError} />}
            {exportResult !== null && (
              <textarea
                className="ct5-textarea ct5-mono-box"
                rows={4}
                readOnly
                value={exportResult.text}
                aria-label={memoryWorkspaceText.exportJsonTextBoxYou}
                onFocus={(event) => event.currentTarget.select()}
              />
            )}

            <div className="ct5-field">
              <label className="field-label" htmlFor="ct5-import-json">
                {memoryWorkspaceText.importJsonPasteAnExport}{"{ entries: [...] }"}{memoryWorkspaceText.importsIntoTheCurrentScope2}
              </label>
              <textarea
                id="ct5-import-json"
                className="ct5-textarea ct5-mono-box"
                rows={4}
                value={importText}
                placeholder={memoryWorkspaceText.entriesTypeUserTitleTitle}
                onChange={(event) => setImportText(event.target.value)}
              />
            </div>
            <div className="ct5-form-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={scopeBusy || importText.trim().length === 0}
                onClick={() => void handleImport()}
              >
                {importing ? mt.importing : mt.importHere}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={importing}
                onClick={() => {
                  setImportText("");
                  setImportErrors([]);
                  setImportResult(null);
                }}
              >
                {memoryWorkspaceText.clear}
              </button>
              {importResult !== null && (
                <span className="ct5-success-text">
                  {memoryWorkspaceText.importDone}{importResult.created}{memoryWorkspaceText.updated2}{importResult.updated}{memoryWorkspaceText.skipped3}{" "}
                  {importResult.skipped}
                </span>
              )}
            </div>
            {importErrors.length > 0 && (
              <div className="ct5-error-block" role="alert">
                {importErrors.map((message, index) => (
                  <p key={`${index}-${message}`}>{message}</p>
                ))}
              </div>
            )}
            </div>
          </details>
          <nav className="ct5-tabs" role="tablist" aria-label={mt.tabs}>
            {TABS.map((key, index) => (
              <button key={key} type="button" role="tab" id={`ct5-tab-${key}`} aria-controls="ct5-memory-panel"
                aria-selected={tab === key} tabIndex={tab === key ? 0 : -1}
                className={`ct5-tab${tab === key ? " is-active" : ""}`} onClick={() => setTab(key)}
                onKeyDown={(event) => {
                  const next = event.key === "ArrowRight" ? (index + 1) % TABS.length
                    : event.key === "ArrowLeft" ? (index + TABS.length - 1) % TABS.length
                    : event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : -1;
                  const target = TABS[next];
                  if (!target) return;
                  event.preventDefault();
                  setTab(target);
                  document.getElementById(`ct5-tab-${target}`)?.focus();
                }}>
                {memoryTabLabels[key]}
              </button>
            ))}
          </nav>

          <div className="ct5-tab-panel" id="ct5-memory-panel" role="tabpanel" aria-labelledby={`ct5-tab-${tab}`}>
            {tab === "entries" && (
              <EntriesTab
                key={`entries-${selectedScope.id}`}
                scopeId={selectedScope.id}
                refreshNonce={entriesNonce}
                onNotify={notify}
              />
            )}
            {tab === "index" && <IndexTab key={`index-${selectedScope.id}`} scopeId={selectedScope.id} />}
            {tab === "automation" && (
              <AutomationTab key={`automation-${selectedScope.id}`} scopeId={selectedScope.id} onNotify={notify} />
            )}
            {tab === "grants" && (
              <GrantsTab key={`grants-${selectedScope.id}`} scopeId={selectedScope.id} onNotify={notify} />
            )}
            {tab === "proposals" && (
              <ProposalsTab key={`proposals-${selectedScope.id}`} scopeId={selectedScope.id} onNotify={notify} />
            )}
            {tab === "legacy" && (
              <LegacyTab
                key={`legacy-${selectedScope.id}`}
                scopeId={selectedScope.id}
                onNotify={notify}
                onImported={() => setEntriesNonce((n) => n + 1)}
              />
            )}
            {tab === "economy" && <MemoryEconomyTab key={`economy-${selectedScope.id}`} scopeId={selectedScope.id} onNotify={notify} />}
            {tab === "takeover" && <TakeoverTab key={`takeover-${selectedScope.id}`} />}
          </div>
        </div>
        )}
      </div>
    </div>
  );
}

