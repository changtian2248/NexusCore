import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { CheckIcon, ChevronDownIcon } from "./Icons.js";

export interface PickerOption {
  readonly value: string | null;
  readonly label: string;
  readonly description?: string | null;
  readonly disabled?: boolean | undefined;
  readonly active?: boolean | undefined;
  readonly tone?: string | null | undefined;
  readonly badge?: string | null | undefined;
}

export interface PickerProps {
  readonly ariaLabel: string;
  readonly triggerContent: ReactNode;
  readonly options: readonly PickerOption[];
  readonly onSelect: (value: string | null) => void;
  readonly disabled?: boolean | undefined;
  readonly disabledHint?: string | null | undefined;
  readonly tooltip?: string | null | undefined;
  readonly className?: string | undefined;
  readonly align?: "left" | "right" | undefined;
  readonly footer?: ((close: () => void) => ReactNode) | undefined;
  readonly note?: string | null | undefined;
}

/**
 * 轻量下拉选择器：role=listbox / option，键盘可达（方向键、Home/End、Enter/Space、Esc、Tab），
 * 支持禁用项并展示原因、选中态、可选内容区（自定义模型输入 / 工作目录输入）。
 */
export function Picker({
  ariaLabel,
  triggerContent,
  options,
  onSelect,
  disabled = false,
  disabledHint,
  tooltip,
  className,
  align = "left",
  footer,
  note,
}: PickerProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number): string => `${baseId}-opt-${index}`;

  const firstEnabledOrActive = useCallback((): number => {
    const active = options.findIndex((option) => option.active === true && option.disabled !== true);
    if (active >= 0) return active;
    return options.findIndex((option) => option.disabled !== true);
  }, [options]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    setActiveIndex(-1);
    if (refocus) triggerRef.current?.focus();
  }, []);

  const openPicker = useCallback(() => {
    if (disabled) return;
    setActiveIndex(firstEnabledOrActive());
    setOpen(true);
  }, [disabled, firstEnabledOrActive]);

  // 在窄工作区内向内侧平移，避免最后一列菜单被主区裁切。
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!open || !root) return;
    if (disabled) { close(false); return; }
    const popup = root.querySelector<HTMLElement>(".picker-pop");
    const container = root.closest(".session-view") ?? document.documentElement;
    if (!popup) return;
    const place = () => {
      const bounds = container.getBoundingClientRect();
      const anchor = root.getBoundingClientRect();
      const right = Math.min(window.innerWidth, bounds.right) - 12;
      const left = Math.max(bounds.left, 0) + 12;
      popup.style.maxWidth = `${Math.max(0, right - left)}px`;
      const width = popup.offsetWidth;
      const start = align === "left" ? anchor.left : anchor.right - width;
      popup.style.left = `${Math.max(left, Math.min(start, right - width)) - anchor.left}px`;
      const spaceBelow = Math.min(window.innerHeight, bounds.bottom) - anchor.bottom - 20;
      const spaceAbove = anchor.top - Math.max(bounds.top, 0) - 20;
      if (spaceBelow < 120 && spaceAbove > spaceBelow) {
        popup.style.top = "auto";
        popup.style.bottom = `${anchor.height + 6}px`;
        popup.style.maxHeight = `${Math.max(80, spaceAbove)}px`;
      } else {
        popup.style.top = "";
        popup.style.bottom = "";
        popup.style.maxHeight = `${Math.max(80, spaceBelow)}px`;
      }
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(container);
    observer.observe(root);
    return () => observer.disconnect();
  }, [open, disabled, align, close]);

  // 点击外部关闭
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const root = rootRef.current;
      if (root !== null && event.target instanceof Node && !root.contains(event.target)) {
        close(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, close]);

  // 键盘导航时让当前活动项滚动到可见区域
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const moveActive = (delta: number): void => {
    if (options.length === 0) return;
    let next = activeIndex;
    for (let step = 0; step < options.length; step += 1) {
      next = (next + delta + options.length) % options.length;
      if (options[next]?.disabled !== true) {
        setActiveIndex(next);
        return;
      }
    }
  };

  const chooseIndex = (index: number): void => {
    const option = options[index];
    if (option === undefined || option.disabled === true) return;
    onSelect(option.value);
    close(true);
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        openPicker();
      }
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        moveActive(1);
        break;
      case "ArrowUp":
        event.preventDefault();
        moveActive(-1);
        break;
      case "Home":
        event.preventDefault();
        setActiveIndex(firstEnabledOrActive());
        break;
      case "End": {
        event.preventDefault();
        for (let i = options.length - 1; i >= 0; i -= 1) {
          if (options[i]?.disabled !== true) {
            setActiveIndex(i);
            break;
          }
        }
        break;
      }
      case "Enter":
      case " ":
        event.preventDefault();
        chooseIndex(activeIndex);
        break;
      case "Escape":
        event.preventDefault();
        close(true);
        break;
      case "Tab":
        close(false);
        break;
      default:
        break;
    }
  };

  const handleRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  };

  const triggerTitle = disabled ? (disabledHint ?? tooltip ?? undefined) : (tooltip ?? undefined);
  const hasPopup = options.length > 0 || footer !== undefined;

  return (
    <div
      className={`picker${open ? " is-open" : ""}${align === "right" ? " align-right" : ""}${className !== undefined ? ` ${className}` : ""}`}
      ref={rootRef}
      onKeyDown={handleRootKeyDown}
    >
      <button
        type="button"
        ref={triggerRef}
        className="pill"
        aria-haspopup={hasPopup ? "listbox" : undefined}
        aria-expanded={hasPopup ? open : undefined}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        title={triggerTitle ?? undefined}
        disabled={disabled}
        onClick={() => {
          if (open) close(false);
          else openPicker();
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        {triggerContent}
        <ChevronDownIcon size={13} className="pill-chevron" />
      </button>

      {open && (
        <div className="picker-pop" role="presentation">
          {note !== null && note !== undefined && note.length > 0 && (
            <p className="picker-note">{note}</p>
          )}
          <div
            className="picker-list"
            role="listbox"
            id={listboxId}
            aria-label={ariaLabel}
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
          >
            {options.map((option, index) => {
              const isActive = index === activeIndex;
              const isDisabled = option.disabled === true;
              return (
                <button
                  key={`${option.value ?? "__null__"}-${index}`}
                  type="button"
                  id={optionId(index)}
                  ref={(element) => {
                    optionRefs.current[index] = element;
                  }}
                  role="option"
                  aria-selected={option.active === true}
                  aria-disabled={isDisabled ? true : undefined}
                  disabled={isDisabled}
                  className={`picker-option${option.active === true ? " is-selected" : ""}${isActive ? " is-active" : ""}`}
                  onClick={() => chooseIndex(index)}
                  onMouseEnter={() => {
                    if (!isDisabled) setActiveIndex(index);
                  }}
                  tabIndex={-1}
                >
                  {option.tone !== null && option.tone !== undefined && (
                    <span className={`tone-dot tone-${option.tone}`} aria-hidden="true" />
                  )}
                  <span className="picker-option-text">
                    <span className="picker-option-label">{option.label}</span>
                    {option.description !== null && option.description !== undefined && (
                      <span className="picker-option-desc">{option.description}</span>
                    )}
                  </span>
                  {option.badge !== null && option.badge !== undefined && (
                    <span className="picker-option-badge">{option.badge}</span>
                  )}
                  {option.active === true && <CheckIcon size={14} className="picker-option-check" />}
                </button>
              );
            })}
          </div>
          {footer !== undefined && <div className="picker-footer">{footer(() => close(true))}</div>}
        </div>
      )}
    </div>
  );
}
