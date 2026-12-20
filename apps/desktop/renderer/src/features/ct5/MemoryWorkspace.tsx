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
import { ct5Api, ct5ErrorMessage } from "./api.js";
import { memoryText as mt, memoryTabLabels, ui } from "./strings.js";
import {
  AUTOMATION_POLICY_NOTE,
  MEMORY_TAKEOVER_MATRIX,
  TAKEOVER_FOOTER_NOTE,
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

  // 归档 / 删除确认
  const [forgetMode, setForgetMode] = useState<"archive" | "delete" | null>(null);
  const [forgetReason, setForgetReason] = useState("");
  const [forgetError, setForgetError] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);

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
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (creating) return;
    setCreateErrors([]);
    const built = buildEntryCreateBody(scopeId, {
      type: createType,
      title: createTitle,
      summary: createSummary,
      body_md: createBody,
      tags: createTags,
      change_reason: "界面新建",
    });
    if (!built.ok) {
      setCreateErrors(built.errors);
      return;
    }
    setCreating(true);
    try {
      const result = await ct5Api.createEntry(scopeId, built.body);
      onNotify("success", `已新建条目「${result.entry.title}」`);
      setShowCreate(false);
      resetCreateForm();
      setSearchNonce((n) => n + 1);
      setSelectedId(result.entry.id);
      setSelected({ entry: result.entry, revisions: [] });
      setSelectedError(null);
    } catch (cause) {
      setCreateErrors([ct5ErrorMessage(cause)]);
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
    setSavingEdit(true);
    try {
      const result = await ct5Api.patchEntry(scopeId, selected.entry.id, built.body);
      onNotify("success", `已保存条目「${result.entry.title}」（修订 r${result.revision}）`);
      setEditing(false);
      setSearchNonce((n) => n + 1);
      try {
        const detail = await ct5Api.getEntry(scopeId, result.entry.id);
        setSelected(detail);
      } catch {
        setSelected((previous) =>
          previous !== null ? { entry: result.entry, revisions: previous.revisions } : previous,
        );
      }
    } catch (cause) {
      setEditErrors([ct5ErrorMessage(cause)]);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleForget = async (): Promise<void> => {
    if (selected === null || forgetMode === null || forgetting) return;
    const reason = forgetReason.trim();
    if (reason.length === 0) {
      setForgetError("请填写归档/删除原因");
      return;
    }
    setForgetting(true);
    setForgetError(null);
    try {
      await ct5Api.forgetEntry(scopeId, selected.entry.id, { reason, mode: forgetMode });
      onNotify("success", forgetMode === "delete" ? "已删除条目（写入遗忘墓碑）" : "已归档条目");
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
              setShowCreate((open) => !open); setCreateErrors([]);
            }}>{showCreate ? mt.collapse : mt.newEntry}</button>
          </div>
          {appliedQuery.length > 0 && <p className="ct5-muted ct5-small">{mt.currentSearch}{appliedQuery}</p>}
        </div>

      {showCreate && (
        <form className="ct5-card ct5-form" onSubmit={(event) => void handleCreate(event)}>
          <div className="ct5-card-head">
            <h3 className="ct5-card-title">新建条目</h3>
            <span className="ct5-muted ct5-small">写入后自动进入当前作用域与索引</span>
          </div>
          <div className="ct5-form-grid">
            <div className="ct5-field">
              <label className="field-label" htmlFor="ct5-entry-create-type">
                类型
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
                标题
              </label>
              <input
                id="ct5-entry-create-title"
                className="text-input"
                value={createTitle}
                maxLength={200}
                placeholder="简短标题"
                onChange={(event) => setCreateTitle(event.target.value)}
              />
            </div>
            <div className="ct5-field ct5-field-full">
              <label className="field-label" htmlFor="ct5-entry-create-summary">
                摘要（可选，≤600 字）
              </label>
              <input
                id="ct5-entry-create-summary"
                className="text-input"
                value={createSummary}
                placeholder="一句话摘要"
                onChange={(event) => setCreateSummary(event.target.value)}
              />
            </div>
            <div className="ct5-field ct5-field-full">
              <label className="field-label" htmlFor="ct5-entry-create-body">
                正文（Markdown）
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
                标签（逗号分隔）
              </label>
              <input
                id="ct5-entry-create-tags"
                className="text-input"
                value={createTags}
                placeholder="例如：偏好, 工作流"
                onChange={(event) => setCreateTags(event.target.value)}
              />
            </div>
          </div>
          {createErrors.length > 0 && (
            <div className="ct5-error-block" role="alert">
              {createErrors.map((message, index) => (
                <p key={`${index}-${message}`}>{message}</p>
              ))}
            </div>
          )}
          <div className="ct5-form-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={creating}>
              {creating ? "保存中…" : "保存条目"}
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
              取消
            </button>
          </div>
        </form>
      )}

      <div className="ct5-entries-grid">
        <section className="ct5-card ct5-entries-list">
          <div className="ct5-card-head">
            <h3 className="ct5-card-title">条目列表</h3>
            <span className="ct5-muted ct5-small">
              共 {total} 条（显示 {items.length} 条）
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={searching}
              onClick={() => setSearchNonce((n) => n + 1)}
            >
              刷新
            </button>
          </div>
          {searchError !== null && <ErrorBlock message={searchError} />}
          {searching && items.length === 0 ? (
            <p className="ct5-muted">搜索中…</p>
          ) : items.length === 0 ? (
            <p className="ct5-muted">暂无条目。</p>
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
            <p className="ct5-muted">正在加载条目详情…</p>
          ) : selectedError !== null ? (
            <div className="ct5-error-block" role="alert">
              <p>{selectedError}</p>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void refreshSelected()}
              >
                重试
              </button>
            </div>
          ) : selected === null ? (
            <p className="ct5-muted">点击左侧条目查看正文、标签、来源引用与修订记录。</p>
          ) : (
            <>
              <div className="ct5-card-head">
                <div className="ct5-title-row">
                  <h3 className="ct5-entry-detail-title">{selected.entry.title}</h3>
                  <span className="ct5-tag">{memoryEntryTypeLabel(selected.entry.type)}</span>
                  <span className="ct5-tag">{memoryEntryStatusLabel(selected.entry.status)}</span>
                  <span className="ct5-tag">r{selected.entry.revision}</span>
                </div>
                <div className="ct5-actions">
                  {!editing && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => beginEdit(selected.entry)}
                    >
                      编辑
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={selectedLoading}
                    onClick={() => void refreshSelected()}
                  >
                    刷新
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
                    归档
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
                    删除
                  </button>
                </div>
              </div>
              <p className="ct5-muted ct5-small">
                更新：{formatTime(selected.entry.updated_at)} · 创建：
                {formatTime(selected.entry.created_at)} · 验证：
                {formatTime(selected.entry.verified_at)}
              </p>
              {actionError !== null && <ErrorBlock message={actionError} />}

              {editing ? (
                <form className="ct5-form" onSubmit={(event) => void handleSaveEdit(event)}>
                  <div className="ct5-form-grid">
                    <div className="ct5-field">
                      <label className="field-label" htmlFor="ct5-entry-edit-type">
                        类型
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
                        标题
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
                        摘要（≤600 字）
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
                        正文（Markdown）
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
                        标签（逗号分隔）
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
                      {savingEdit ? "保存中…" : "保存修改"}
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
                      取消
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  {selected.entry.summary.length > 0 && (
                    <p className="ct5-note">摘要：{selected.entry.summary}</p>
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
                      ? "删除会写入遗忘墓碑（防止复活），且不可恢复。"
                      : "归档后条目将不再出现在默认搜索与索引中（可通过导出查看）。"}
                  </p>
                  <div className="ct5-forget-row">
                    <input
                      className="text-input text-input-sm ct5-grow"
                      placeholder="请填写归档/删除原因（必填）"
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
                        ? "处理中…"
                        : forgetMode === "delete"
                          ? "确认删除"
                          : "确认归档"}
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
                      取消
                    </button>
                  </div>
                  {forgetError !== null && <ErrorBlock message={forgetError} />}
                </div>
              )}

              <div className="ct5-detail-section">
                <h4 className="ct5-subtitle">标签</h4>
                {selected.entry.tags.length > 0 ? (
                  <div className="ct5-tag-row">
                    {selected.entry.tags.map((tag) => (
                      <span key={tag} className="ct5-tag">
                        {tag}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="ct5-muted ct5-small">无标签</p>
                )}
              </div>
              <div className="ct5-detail-section">
                <h4 className="ct5-subtitle">来源引用</h4>
                {selected.entry.source_refs.length > 0 ? (
                  <ul className="ct5-bullet-list">
                    {selected.entry.source_refs.map((ref) => (
                      <li key={ref} className="ct5-mono ct5-small">
                        {ref}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="ct5-muted ct5-small">无来源引用</p>
                )}
              </div>
              <div className="ct5-detail-section">
                <h4 className="ct5-subtitle">修订记录（{selected.revisions.length}）</h4>
                {selected.revisions.length === 0 ? (
                  <p className="ct5-muted ct5-small">暂无修订记录。</p>
                ) : (
                  <ul className="ct5-bullet-list">
                    {selected.revisions.map((revision) => (
                      <li key={revision.id} className="ct5-small">
              <span>r{revision.revision}</span> {revision.change_reason || mt.noReason} · {revision.changed_by} · {formatTime(revision.created_at)}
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
          <h3 className="ct5-card-title">作用域索引（MEMORY.md 风格）</h3>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => setNonce((n) => n + 1)}
          >
            刷新索引
          </button>
        </div>
        {error !== null ? (
          <ErrorBlock message={error} />
        ) : loading && index === null ? (
          <p className="ct5-muted">加载中…</p>
        ) : index === null ? (
          <p className="ct5-muted">暂无索引。</p>
        ) : (
          <>
            <div className="ct5-stat-grid">
              <div className="ct5-stat">
                <span>条目数</span>
                <strong>{index.entry_count}</strong>
              </div>
              <div className="ct5-stat">
                <span>估算 token</span>
                <strong>{formatTokenCount(index.token_estimate)}</strong>
              </div>
              <div className="ct5-stat">
                <span>是否截断</span>
                <strong>{index.truncated ? "是" : "否"}</strong>
              </div>
              <div className="ct5-stat">
                <span>生成时间</span>
                <strong className="ct5-small">{formatTime(index.generated_at)}</strong>
              </div>
            </div>
            <pre className="ct5-pre">{index.content.length > 0 ? index.content : "（索引为空）"}</pre>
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
  };

  useEffect(() => {
    let alive = true;
    setSettingsLoading(true);
    setSettingsError(null);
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
      setSettingsFormError("AutoDream 最小间隔必须是非负数（小时）");
      return;
    }
    if (!Number.isInteger(sessions) || sessions < 1) {
      setSettingsFormError("AutoDream 最少会话数必须是 ≥1 的整数");
      return;
    }
    setSavingSettings(true);
    try {
      const next = await ct5Api.patchAutomationSettings({
        extract_enabled: extractEnabled,
        dream_enabled: dreamEnabled,
        dream_min_interval_hours: hours,
        dream_min_sessions: sessions,
      });
      applyLoadedSettings(next);
      onNotify("success", "已保存记忆自动化设置");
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
      onNotify("success", `已提交手跑整理（${memoryDreamStatusLabel(run.status)}，运行 ${run.id}）`);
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
          ? window.confirm("确定回滚这次 AutoDream 整理吗？将恢复被合并/归档的条目。")
          : true;
      if (!confirmed) return;
    }
    setDreamBusy(`${action}:${run.id}`);
    setActionError(null);
    try {
      const updated =
        action === "cancel" ? await ct5Api.cancelDream(run.id) : await ct5Api.rollbackDream(run.id);
      setDreams((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      onNotify("success", action === "cancel" ? "已取消整理运行" : "已回滚整理运行");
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
      <p className="ct5-policy-note">{AUTOMATION_POLICY_NOTE}</p>

      <form className="ct5-card ct5-form" onSubmit={(event) => void handleSaveSettings(event)}>
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">自动化设置</h3>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={settingsLoading}
            onClick={() => setNonce((n) => n + 1)}
          >
            刷新
          </button>
        </div>
        {settingsError !== null ? (
          <ErrorBlock message={settingsError} />
        ) : settingsLoading && settings === null ? (
          <p className="ct5-muted">加载中…</p>
        ) : (
          <>
            <div className="ct5-check-row">
              <label className="ct5-check">
                <input
                  type="checkbox"
                  checked={extractEnabled}
                  onChange={(event) => setExtractEnabled(event.target.checked)}
                />
                启用回合后自动提取（extract_enabled）
              </label>
              <label className="ct5-check">
                <input
                  type="checkbox"
                  checked={dreamEnabled}
                  onChange={(event) => setDreamEnabled(event.target.checked)}
                />
                启用 AutoDream 周期整理（dream_enabled）
              </label>
            </div>
            <div className="ct5-form-grid">
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-dream-hours">
                  AutoDream 最小间隔（小时）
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
                  AutoDream 最少会话数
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
            {settings !== null && (
              <p className="ct5-muted ct5-small">
                预留估算：提取 {formatTokenCount(settings.extract_reserve_tokens)} token · 整理{" "}
                {formatTokenCount(settings.dream_reserve_tokens)} token
              </p>
            )}
            {settingsFormError !== null && <ErrorBlock message={settingsFormError} />}
            <div className="ct5-form-actions">
              <button type="submit" className="btn btn-primary btn-sm" disabled={savingSettings}>
                {savingSettings ? "保存中…" : "保存设置"}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={dreamBusy !== null}
                onClick={() => void handleRequestDream()}
              >
                {dreamBusy === "request" ? "提交中…" : "手跑整理"}
              </button>
            </div>
          </>
        )}
      </form>

      {actionError !== null && <ErrorBlock message={actionError} />}

      <section className="ct5-card">
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">AutoDream 运行记录</h3>
          <span className="ct5-muted ct5-small">{dreams.length} 条</span>
        </div>
        {dreamsError !== null ? (
          <ErrorBlock message={dreamsError} />
        ) : dreamsLoading && dreams.length === 0 ? (
          <p className="ct5-muted">加载中…</p>
        ) : dreams.length === 0 ? (
          <p className="ct5-muted">暂无整理运行。</p>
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
                      创建：{formatTime(run.created_at)}
                    </span>
                    {run.rolled_back_at !== null && (
                      <span className="ct5-tag ct5-tag-warn">
                        已回滚（{formatTime(run.rolled_back_at)}）
                      </span>
                    )}
                  </div>
                  <p className="ct5-text">
                    摘要：{run.report?.summary ?? "（暂无报告）"}
                  </p>
                  {run.report !== null && (
                    <div className="ct5-meta-row">
                      <span>新建 {run.report.created_entry_ids.length}</span>
                      <span>归档 {run.report.archived_entry_ids.length}</span>
                      <span>冲突 {run.report.conflicts.length}</span>
                      <span>跳过 {run.report.skipped.length}</span>
                      <span>
                        tokens：
                        {run.report.tokens === null ? "—" : formatTokenCount(run.report.tokens)}
                      </span>
                      <span>用量来源：{run.report.usage_source ?? "—"}</span>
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
                          {dreamBusy === `cancel:${run.id}` ? "取消中…" : "取消"}
                        </button>
                      )}
                      {canRollback && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={dreamBusy !== null}
                          onClick={() => void handleDreamAction(run, "rollback")}
                        >
                          {dreamBusy === `rollback:${run.id}` ? "回滚中…" : "回滚"}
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
          <h3 className="ct5-card-title">记忆后台任务（最近 20 条）</h3>
          <span className="ct5-muted ct5-small">{jobs.length} 条</span>
        </div>
        {jobsError !== null ? (
          <ErrorBlock message={jobsError} />
        ) : jobsLoading && jobs.length === 0 ? (
          <p className="ct5-muted">加载中…</p>
        ) : jobs.length === 0 ? (
          <p className="ct5-muted">暂无后台任务。</p>
        ) : (
          <ul className="ct5-list">
            {jobs.map((job) => (
              <li key={job.id} className="ct5-job-row">
                <span className="ct5-tag">{memoryJobKindLabel(job.kind)}</span>
                <span className="ct5-tag">{memoryJobStatusLabel(job.status)}</span>
                <span className="ct5-muted ct5-small">
                  尝试 {job.attempts}/{job.max_attempts}
                </span>
                <span className="ct5-muted ct5-small">{formatTime(job.created_at)}</span>
                <span className="ct5-event-data">
                  {job.error !== null && job.error.length > 0
                    ? `错误：${job.error}`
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
      onNotify("success", `已授权 ${principalKindLabel(grant.principal_kind)} ${grant.principal_id}`);
      setNonce((n) => n + 1);
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      setFormErrors([message]);
      onNotify("error", message);
    } finally {
      setSaving(false);
    }
  };

  const flag = (value: boolean): string => (value ? "是" : "否");

  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-grants">
      <section className="ct5-card">
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">作用域授权</h3>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => setNonce((n) => n + 1)}
          >
            刷新
          </button>
        </div>
        {error !== null ? (
          <ErrorBlock message={error} />
        ) : loading && grants.length === 0 ? (
          <p className="ct5-muted">加载中…</p>
        ) : grants.length === 0 ? (
          <p className="ct5-muted">暂无授权记录。</p>
        ) : (
          <ul className="ct5-list">
            {grants.map((grant) => (
              <li key={grant.id} className="ct5-grant-row">
                <span className="ct5-tag">{principalKindLabel(grant.principal_kind)}</span>
                <span className="ct5-mono">{grant.principal_id}</span>
                <span className="ct5-muted ct5-small">
                  读：{flag(grant.can_read)} · 写：{flag(grant.can_write)} · 遗忘：
                  {flag(grant.can_forget)}
                </span>
                <span className="ct5-muted ct5-small">{formatTime(grant.created_at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <form className="ct5-card ct5-form" onSubmit={(event) => void handleGrant(event)}>
        <h3 className="ct5-card-title">新增授权</h3>
        <div className="ct5-form-grid">
          <div className="ct5-field">
            <label className="field-label" htmlFor="ct5-grant-kind">
              主体种类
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
              主体 ID
            </label>
            <input
              id="ct5-grant-id"
              className="text-input"
              value={principalId}
              placeholder="例如：会话 / 智能体 / 团队 / 使命 ID"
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
            可读取（read）
          </label>
          <label className="ct5-check">
            <input
              type="checkbox"
              checked={canWrite}
              onChange={(event) => setCanWrite(event.target.checked)}
            />
            可写入（write）
          </label>
          <label className="ct5-check">
            <input
              type="checkbox"
              checked={canForget}
              onChange={(event) => setCanForget(event.target.checked)}
            />
            可遗忘（forget）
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
            {saving ? "授权中…" : "添加授权"}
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
      onNotify("success", `规则提案「${proposal.title}」已${ruleProposalStatusLabel(updated.status)}`);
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
          <h3 className="ct5-card-title">规则提案（仅人工审批）</h3>
          <span className="ct5-muted ct5-small">{proposals.length} 条</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => setNonce((n) => n + 1)}
          >
            刷新
          </button>
        </div>
        {actionError !== null && <ErrorBlock message={actionError} />}
        {error !== null ? (
          <ErrorBlock message={error} />
        ) : loading && proposals.length === 0 ? (
          <p className="ct5-muted">加载中…</p>
        ) : proposals.length === 0 ? (
          <p className="ct5-muted">暂无规则提案。</p>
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
                  <p className="ct5-note">理由：{proposal.rationale}</p>
                  <p className="ct5-text">拟定规则：{proposal.proposed_rule}</p>
                  {proposal.source_entry_ids.length > 0 && (
                    <p className="ct5-muted ct5-small">
                      来源条目：{proposal.source_entry_ids.join("、")}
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
                        批准
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={respondingId !== null}
                        onClick={() => void handleRespond(proposal, "reject")}
                      >
                        拒绝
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

  const handleScan = async (): Promise<void> => {
    if (scanning) return;
    setScanError(null);
    setImportError(null);
    setImportResult(null);
    const paths = parseLegacyPaths(pathsInput);
    if (paths.length === 0) {
      setScanError("请输入至少一个本机路径（每行一个，或用逗号分隔）");
      return;
    }
    if (paths.length > 20) {
      setScanError(`一次最多扫描 20 个路径（当前 ${paths.length} 个）`);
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
      setImportError("请先勾选要导入的候选（不会自动导入）");
      return;
    }
    if (chosen.length > 50) {
      setImportError(`单次最多导入 50 条（当前勾选 ${chosen.length} 条）`);
      return;
    }
    setImporting(true);
    setImportError(null);
    setImportResult(null);
    try {
      const items = chosen.map((candidate) => legacyCandidateToImportItem(candidate, scopeId));
      const result = await ct5Api.importLegacy(scopeId, items);
      setImportResult(result);
      onNotify("success", `旧记忆导入完成：新建 ${result.created} · 更新 ${result.updated}`);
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
        <h3 className="ct5-card-title">旧记忆只读扫描与逐项确认导入（D-041）</h3>
        <p className="ct5-policy-note">
          仅只读扫描本机路径（旧 harness 记忆 / AGENTS.md / CLAUDE.md 等规则文件），不自动导入、不删除、不改写源文件；
          勾选候选并点击「全部确认导入」后才写入当前作用域。
        </p>
        <div className="ct5-field">
          <label className="field-label" htmlFor="ct5-legacy-paths">
            本机路径（每行一个，或用逗号分隔；最多 20 个）
          </label>
          <textarea
            id="ct5-legacy-paths"
            className="ct5-textarea ct5-mono-box"
            rows={3}
            placeholder="例如：C:\Users\you\.claude\CLAUDE.md"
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
            {scanning ? "扫描中…" : "只读扫描"}
          </button>
          <span className="ct5-muted ct5-small">当前导入目标：{scopeId}</span>
        </div>
        {scanError !== null && <ErrorBlock message={scanError} />}
      </section>

      {scanResult !== null && (
        <section className="ct5-card">
          <div className="ct5-card-head">
            <h3 className="ct5-card-title">扫描候选</h3>
            <span className="ct5-muted ct5-small">
              扫描文件 {scanResult.scanned_files} 个 · 候选 {scanResult.candidates.length} 条 ·
              已勾选 {selectedIds.size} 条
            </span>
          </div>
          {scanResult.candidates.length === 0 ? (
            <p className="ct5-muted">未发现可导入的候选。</p>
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
                            建议作用域：{scopeKindLabel(candidate.suggested_scope_kind)}
                          </span>
                          <span className="ct5-muted ct5-small">
                            置信度 {Math.round(candidate.confidence * 100)}%
                          </span>
                        </span>
                        <span className="ct5-text">{candidate.excerpt}</span>
                        <span className="ct5-mono ct5-small ct5-muted">
                          来源：{candidate.source_path}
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
              <h4 className="ct5-subtitle">已跳过（{scanResult.skipped.length}）</h4>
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
              {importing ? "导入中…" : `全部确认导入（已勾选 ${selectedIds.size} 条）`}
            </button>
            <span className="ct5-muted ct5-small">
              导入到当前作用域 {scopeId}；不会自动勾选或自动导入
            </span>
          </div>
          {importError !== null && <ErrorBlock message={importError} />}
          {importResult !== null && (
            <p className="ct5-success-text">
              导入完成：新建 {importResult.created} 条 · 更新 {importResult.updated} 条（条目列表已刷新）
            </p>
          )}
        </section>
      )}
    </div>
  );
}

// ===========================================================================
// 7. 接管状态（静态诚实展示）
// ===========================================================================

function TakeoverTab() {
  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-takeover">
      <section className="ct5-card">
        <h3 className="ct5-card-title">Harness 接管状态矩阵（诚实标注）</h3>
        <div className="ct5-table-wrap">
          <table className="ct5-table">
            <thead>
              <tr>
                <th>Harness / 通道</th>
                <th>接入机制</th>
                <th>当前状态</th>
              </tr>
            </thead>
            <tbody>
              {MEMORY_TAKEOVER_MATRIX.map((row) => (
                <tr key={row.harness}>
                  <td className="ct5-mono">{row.harness}</td>
                  <td>{row.mechanism}</td>
                  <td>
                    <span className={`ct5-badge ct5-badge-${row.tone}`}>{row.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="ct5-policy-note">{TAKEOVER_FOOTER_NOTE}</p>
      </section>
    </div>
  );
}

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
      setScopeFormErrors(["作用域名称不能为空"]);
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
      notify("success", `已创建作用域「${created.name}」`);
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
      notify("success", `已导出 ${exportJson.entries.length} 条记忆（${download.filename}）`);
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
        `记忆导入完成：新建 ${result.created} · 更新 ${result.updated} · 跳过 ${result.skipped}`,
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
            aria-label="关闭提示"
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
              重试
            </button>
          </div>
        )}
        {scopesLoading && scopes.length === 0 && scopesError === null && (
          <p className="ct5-muted">正在加载作用域…</p>
        )}
        {!scopesLoading && scopes.length === 0 && scopesError === null && <p className="ct5-muted">{mt.emptyScopes}</p>}

        {showNewScope && (
          <form className="ct5-form ct5-new-scope-form" onSubmit={(event) => void handleCreateScope(event)}>
            <div className="ct5-form-grid">
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-scope-kind">
                  作用域种类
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
                  名称
                </label>
                <input
                  id="ct5-scope-name"
                  className="text-input"
                  value={newScopeName}
                  maxLength={120}
                  placeholder="例如：项目 Alpha 记忆"
                  onChange={(event) => setNewScopeName(event.target.value)}
                />
              </div>
            </div>
            <p className="ct5-hint">
              新作用域所有者固定为 owner，访问策略固定为「按授权访问（granted）」。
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
                取消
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
                    已生成 {exportResult.filename}（若未自动下载，可复制下方文本）
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void handleCopyExport()}
                  >
                    {copied ? "已复制" : "复制 JSON"}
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
                aria-label="导出 JSON 文本框（可手动复制）"
                onFocus={(event) => event.currentTarget.select()}
              />
            )}

            <div className="ct5-field">
              <label className="field-label" htmlFor="ct5-import-json">
                导入 JSON（粘贴导出包或 {"{ entries: [...] }"}；导入到当前作用域）
              </label>
              <textarea
                id="ct5-import-json"
                className="ct5-textarea ct5-mono-box"
                rows={4}
                value={importText}
                placeholder='{"entries":[{"type":"user","title":"标题","body_md":"正文"}]}'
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
                清空
              </button>
              {importResult !== null && (
                <span className="ct5-success-text">
                  导入完成：新建 {importResult.created} · 更新 {importResult.updated} · 跳过{" "}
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
            {tab === "takeover" && <TakeoverTab key={`takeover-${selectedScope.id}`} />}
          </div>
        </div>
        )}
      </div>
    </div>
  );
}

