import { useEffect, useMemo, useRef, useState } from "react";
import type { SlotInfo } from "@nexuscore/contracts";
import { m5Api, m5ErrorMessage } from "../api.js";
import { SLOT_ISOLATION_NOTE, describeSlot, formatDateTime } from "../logic.js";
import type { M5ToastFn } from "../strings.js";
import { ErrorLine, Notice, type UiNotice } from "../ui.js";

export interface SlotsPanelProps {
  readonly refreshNonce?: number | undefined;
  readonly onToast?: M5ToastFn | undefined;
}

function slotKey(slot: SlotInfo): string {
  return `${slot.harness_id}/${slot.id}`;
}

/**
 * 槽位面板：
 * - harness 过滤下拉来自 installOverview 的 harness_id（或「全部」）；
 * - 后端 `/api/v1/slots` 强制要求 harness 查询参数，因此「全部」会对 overview 中每个 harness_id 分别拉取并合并；
 * - 列出 harness_id / id / version / label / status / size_bytes / installed_at / source；
 * - 「删除槽位」两次确认：先确认删除，再确认是否同时清除槽位文件（取消=仅移除登记 → purge:false）。
 */
export function SlotsPanel({ refreshNonce = 0, onToast }: SlotsPanelProps) {
  const [harnesses, setHarnesses] = useState<readonly string[]>([]);
  const [harnessesError, setHarnessesError] = useState<string | null>(null);
  const [filter, setFilter] = useState<string>("all");
  const [slots, setSlots] = useState<readonly SlotInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<UiNotice | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 读取 overview 以得到 harness_id 列表
  useEffect(() => {
    let alive = true;
    setHarnessesError(null);
    m5Api
      .installOverview()
      .then((overview) => {
        if (!alive) return;
        setHarnesses(overview.harnesses.map((item) => item.harness_id));
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setHarnessesError(m5ErrorMessage(cause));
        setHarnesses([]);
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, reloadNonce]);

  const harnessKey = useMemo(() => harnesses.join("|"), [harnesses]);

  // 按过滤条件加载槽位（全部 = 逐个 harness 拉取合并）
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    const targets = filter === "all" ? harnesses : [filter];
    if (targets.length === 0) {
      setSlots([]);
      setLoading(false);
      return () => {
        alive = false;
      };
    }
    void (async () => {
      try {
        const lists = await Promise.all(targets.map((harness) => m5Api.listSlots(harness)));
        if (!alive) return;
        setSlots(lists.flat());
        setLoading(false);
      } catch (cause) {
        if (!alive) return;
        setError(m5ErrorMessage(cause));
        setSlots([]);
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
    // harnessKey 代表 harnesses 内容，避免数组引用变化导致重复请求
  }, [filter, harnessKey, refreshNonce, reloadNonce]);

  const reload = (): void => {
    setReloadNonce((value) => value + 1);
  };

  const report = (kind: UiNotice["kind"], message: string): void => {
    setNotice({ kind, message });
    onToast?.(kind, message);
  };

  const handleDelete = async (slot: SlotInfo): Promise<void> => {
    const key = slotKey(slot);
    if (busyKey !== null) return;
    if (!window.confirm(`确认删除槽位 ${slot.harness_id}/${slot.id}？`)) return;
    const purge = window.confirm("同时清除槽位文件？取消=仅移除登记");
    setBusyKey(key);
    try {
      const result = await m5Api.deleteSlot(slot.harness_id, slot.id, { purge });
      if (!mountedRef.current) return;
      report(
        "success",
        `已删除槽位 ${slot.harness_id}/${slot.id}（${result.purged ? "已清除槽位文件" : "仅移除登记"}）`,
      );
      reload();
    } catch (cause) {
      if (!mountedRef.current) return;
      report("error", `删除槽位失败：${m5ErrorMessage(cause)}`);
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  return (
    <section className="m5-panel" aria-label="槽位管理">
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">槽位管理</h3>
          <p className="m5-policy-note">{SLOT_ISOLATION_NOTE}</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={reload} disabled={loading}>
          刷新
        </button>
      </div>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />

      <div className="m5-form-row">
        <label className="m5-field m5-field-inline">
          <span className="m5-field-label">执行器过滤</span>
          <select
            className="m5-select"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            aria-label="执行器过滤"
          >
            <option value="all">全部执行器</option>
            {harnesses.map((harnessId) => (
              <option key={harnessId} value={harnessId}>
                {harnessId}
              </option>
            ))}
          </select>
        </label>
        <span className="m5-muted">共 {slots.length} 个槽位</span>
      </div>

      {harnessesError !== null && (
        <ErrorLine message={`加载执行器列表失败（无法确定过滤项）：${harnessesError}`} />
      )}
      {error !== null && (
        <div className="m5-error-block" role="alert">
          <p>加载槽位失败：{error}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            重试
          </button>
        </div>
      )}

      {loading ? (
        <p className="m5-muted">正在加载槽位…</p>
      ) : slots.length === 0 ? (
        <p className="m5-empty">
          {error !== null ? "槽位加载失败，见上方错误。" : "当前范围内没有托管槽位。"}
        </p>
      ) : (
        <div className="m5-table-wrap">
          <table className="m5-table">
            <thead>
              <tr>
                <th>执行器</th>
                <th>槽位 ID</th>
                <th>版本</th>
                <th>标签</th>
                <th>状态</th>
                <th>大小</th>
                <th>安装时间</th>
                <th>来源</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {slots.map((slot) => {
                const desc = describeSlot(slot);
                const key = slotKey(slot);
                return (
                  <tr key={key}>
                    <td className="m5-mono">{slot.harness_id}</td>
                    <td className="m5-mono" title={slot.home ?? slot.root}>
                      {slot.id}
                    </td>
                    <td className="m5-mono">{slot.version ?? "—"}</td>
                    <td>{slot.label ?? "—"}</td>
                    <td>
                      <span className={`m5-badge m5-badge-${desc.statusTone}`}>{desc.statusLabel}</span>
                    </td>
                    <td>{desc.sizeLabel}</td>
                    <td>{formatDateTime(slot.installed_at)}</td>
                    <td>{desc.sourceLabel}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-sm m5-btn-danger"
                        onClick={() => void handleDelete(slot)}
                        disabled={busyKey === key}
                      >
                        {busyKey === key ? "删除中…" : "删除槽位"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
