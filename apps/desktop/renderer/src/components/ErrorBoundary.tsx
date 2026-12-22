/**
 * D13：按面板的 ErrorBoundary。一个面板抛错只塌那一块，侧栏、会话和别的
 * 面板还活着；错误原样摆出来加重试，不吞成空白。
 *
 * key 变了就自动复位（切走再切回来不用手动点），所以调用方给每个面板
 * 稳定的 key 就够。
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { deskText as t } from "../features/desk/strings.js";

interface Props { readonly children: ReactNode; readonly label?: string }
interface State { error: Error | null; nonce: number }

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, nonce: 0 };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // 控制台留完整栈，界面只摆消息——栈对用户没用，对排障有用。
    console.error(`[panel${this.props.label ? ` ${this.props.label}` : ""}]`, error, info.componentStack);
  }
  override render(): ReactNode {
    const { error, nonce } = this.state;
    if (error === null) return <div key={nonce} className="panel-boundary">{this.props.children}</div>;
    return (
      <div className="panel-crashed" role="alert">
        <h3>{this.props.label ? `${this.props.label} · ${t.boundary.title}` : t.boundary.title}</h3>
        <p>{t.boundary.body}</p>
        <pre>{error.message || String(error)}</pre>
        <button type="button" className="btn btn-secondary btn-sm"
          onClick={() => this.setState((s) => ({ error: null, nonce: s.nonce + 1 }))}>
          {t.boundary.retry}
        </button>
      </div>
    );
  }
}
