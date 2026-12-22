import type {
  HarnessDescriptor,
  PatchSessionBody,
  SessionView as SessionViewData,
} from "@nexuscore/contracts";
import { copy } from "../i18n/index.js";
import type { SessionEventState } from "../lib/eventStore.js";
import { Composer } from "./Composer.js";
import { ApprovalInbox } from "./ApprovalInbox.js";
import { MessageList } from "./MessageList.js";
import { SessionHeader } from "./SessionHeader.js";

export interface SessionViewProps {
  readonly session: SessionViewData;
  readonly sessionState: SessionEventState | undefined;
  readonly harnesses: readonly HarnessDescriptor[];
  readonly onPatch: (patch: PatchSessionBody, failureTitle?: string) => Promise<boolean>;
  readonly onSend: (text: string, attachmentIds?: readonly string[]) => Promise<boolean>;
  readonly onCancel: () => Promise<boolean>;
  readonly history?: string | undefined;
}

/** 主区会话视图：顶栏（标题 / 设置 / 停止）+ 消息时间线 + 输入区。 */
export function SessionView({
  session,
  sessionState,
  harnesses,
  onPatch,
  onSend,
  onCancel,
  history,
}: SessionViewProps) {
  const descriptor = harnesses.find((harness) => harness.id === session.harness);
  const harnessName = descriptor?.name ?? session.harness;
  const running = session.status === "running";

  return (
    <section className="session-view" aria-label={session.title.length > 0 ? session.title : copy.header.untitled}>
      <SessionHeader
        session={session}
        harnesses={harnesses}
        onPatch={onPatch}
        onCancel={onCancel}
      />
      <MessageList session={session} sessionState={sessionState} history={history} />
      <ApprovalInbox sessionId={session.id} running={running} />
      <Composer
        harnessId={session.harness}
        harnessName={harnessName}
        descriptor={descriptor}
        running={running}
        sessionId={session.id}
        onSend={onSend}
        onCancel={onCancel}
      />
    </section>
  );
}
