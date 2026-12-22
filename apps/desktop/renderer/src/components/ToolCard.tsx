import { useState } from "react";
import { copy } from "../i18n/index.js";
import type { ToolItemState } from "../lib/eventStore.js";
import { formatToolOutput, prettyJson, shouldCollapse, truncate } from "../lib/format.js";
import { CopyButton } from "./CopyButton.js";
import { AlertCircleIcon, CheckIcon, WrenchIcon } from "./Icons.js";

export interface ToolCardProps {
  readonly item: ToolItemState;
}

/** 工具调用卡片：工具名、入参 JSON（过长折叠）、结果状态与输出。 */
export function ToolCard({ item }: ToolCardProps) {
  const [inputOpen, setInputOpen] = useState(false);
  const [outputOpen, setOutputOpen] = useState(false);

  const hasInput = item.hasCall;
  const inputText = hasInput ? prettyJson(item.input) : "";
  const inputCollapsible = hasInput && shouldCollapse(inputText, 6, 300);

  const result = item.result;
  const outputText =
    result !== null ? formatToolOutput(result.output, result.error, result.status) : "";
  const outputCollapsible = result !== null && shouldCollapse(outputText, 6, 300);
  const isError = result !== null && result.status === "error";
  const toolName = item.tool.length > 0 ? item.tool : copy.turn.toolUnpaired;

  return (
    <div className={`tool-card${isError ? " is-error" : ""}`}>
      <div className="tool-head">
        <span className="tool-icon" aria-hidden="true">
          <WrenchIcon size={13} />
        </span>
        <span className="tool-name">{toolName}</span>
        {item.callId.length > 0 && (
          <span className="tool-call-id" title={`${copy.turn.toolCallId}: ${item.callId}`}>
            {truncate(item.callId, 24)}
          </span>
        )}
        {result === null ? (
          <span className="tool-status tool-status-pending">
            <span className="spinner spinner-xs" aria-hidden="true" />
            {copy.turn.toolPending}
          </span>
        ) : result.status === "ok" ? (
          <span className="tool-status tool-status-ok">
            <CheckIcon size={12} />
            {copy.turn.toolOk}
          </span>
        ) : (
          <span className="tool-status tool-status-error">
            <AlertCircleIcon size={12} />
            {copy.turn.toolError}
          </span>
        )}
      </div>

      {hasInput && (
        <div className="tool-section">
          <div className="tool-section-head">
            <span className="tool-section-label">{copy.turn.toolInput}</span>
            <span className="tool-section-actions">
              {inputCollapsible && (
                <button
                  type="button"
                  className="text-btn"
                  aria-expanded={inputOpen}
                  onClick={() => setInputOpen((value) => !value)}
                >
                  {inputOpen ? copy.turn.collapse : copy.turn.expand}
                </button>
              )}
              <CopyButton text={inputText} iconOnly className="copy-btn-mini" />
            </span>
          </div>
          <pre
            className={`tool-pre${inputCollapsible && !inputOpen ? " is-collapsed" : ""}`}
          >
            <code>{inputText === "" ? copy.turn.noInput : inputText}</code>
          </pre>
        </div>
      )}

      {result !== null && (
        <div className="tool-section">
          <div className="tool-section-head">
            <span className="tool-section-label">{copy.turn.toolOutput}</span>
            <span className="tool-section-actions">
              {outputCollapsible && (
                <button
                  type="button"
                  className="text-btn"
                  aria-expanded={outputOpen}
                  onClick={() => setOutputOpen((value) => !value)}
                >
                  {outputOpen ? copy.turn.collapse : copy.turn.expand}
                </button>
              )}
              <CopyButton text={outputText} iconOnly className="copy-btn-mini" />
            </span>
          </div>
          <pre
            className={`tool-pre${isError ? " is-error" : ""}${outputCollapsible && !outputOpen ? " is-collapsed" : ""}`}
          >
            <code>{outputText}</code>
          </pre>
        </div>
      )}
    </div>
  );
}
