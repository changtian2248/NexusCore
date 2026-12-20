import { useCallback, useEffect, useState } from "react";
import type { ApprovalItem } from "@nexuscore/contracts";
import { api, toApiError } from "../lib/api.js";

/**
 * A7 审批收件箱（会话内）。
 *
 * 原生进程真阻塞在这些条目上：不决定，它就一直等到超时按拒绝处理。
 * 面板把动作、参数摘要、风险和有效期摆全——看不全的审批是闭眼批准。
 * 决定时回带 action_hash 和 version，服务端对不上就拒，界面把错误
 * 原样显示，不吞。
 *
 * 现在只有工具审批接通；超额申请、使命决策、记忆规则、外部配置写入
 * 的数据模型在同一张表里，各分册接进来之后这个面板按 kind 显示，
 * 不用再建第二个收件箱。
 */
const RISK_LABEL: Record<string, string> = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
  critical: "毁灭性",
};

export function ApprovalInbox({ sessionId, running }: { sessionId: string; running: boolean }) {
  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setItems(await api.listApprovals({ status: "pending", sessionId }));
    } catch {
      // 收件箱拉不到不该把会话页弄崩；下一轮轮询再试。
    }
  }, [sessionId]);

  useEffect(() => {
    void refresh();
    if (!running) return;
    const timer = setInterval(() => void refresh(), 1500);
    return () => clearInterval(timer);
  }, [refresh, running]);

  if (items.length === 0 && error === null) return null;

  const decide = async (item: ApprovalItem, decision: "allow_once" | "allow_session" | "deny") => {
    setBusy(item.id);
    setError(null);
    try {
      await api.decideApproval(item.id, {
        decision,
        action_hash: item.action_hash,
        version: item.version,
      });
      setItems((current) => current.filter((i) => i.id !== item.id));
    } catch (caught) {
      setError(toApiError(caught).message);
      void refresh();
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="approval-inbox" aria-label="等待你决定的审批" data-testid="approval-inbox">
      {error !== null && <p className="approval-error">{error}</p>}
      {items.map((item) => (
        <article key={item.id} className={`approval-card risk-${item.risk}`}>
          <header>
            <strong>{item.summary}</strong>
            <span className="approval-risk">{RISK_LABEL[item.risk] ?? item.risk}</span>
          </header>
          <pre className="approval-detail">{JSON.stringify(item.detail, null, 2)}</pre>
          <p className="approval-meta">
            {item.harness ?? ""} · {item.tool_name ?? item.kind} ·{" "}
            {new Date(item.expires_at).toLocaleTimeString()} 前不决定就按拒绝处理
          </p>
          <div className="approval-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy === item.id}
              onClick={() => void decide(item, "allow_once")}
            >
              批准一次
            </button>
            {item.scope_key !== null && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy === item.id}
                title={`同类动作本会话不再问（${item.scope_key}），授权有有效期`}
                onClick={() => void decide(item, "allow_session")}
              >
                同类本会话批准
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy === item.id}
              onClick={() => void decide(item, "deny")}
            >
              拒绝
            </button>
          </div>
        </article>
      ))}
    </section>
  );
}
