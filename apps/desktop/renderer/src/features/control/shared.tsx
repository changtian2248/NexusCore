import { ct } from "./strings.js";
import { useState } from "react";
import { deskRequest } from "../desk/api.js";
import { useLoad } from "../desk/ui.js";
import "./control.css";

export const read = <T,>(path: string) => deskRequest<T>("/api/v1/" + path);
export function usePanel<T>(path: string, poll?: number) {
  const load = useLoad(() => read<T>(path), [path], poll);
  const [busy, set] = useState(false),
    [error, fail] = useState("");
  async function save(
    method: string,
    body: unknown,
    suffix = "",
    done?: (value: unknown) => void,
    refresh = true,
  ) {
    if (busy) return;
    set(true);
    fail("");
    try {
      const result = await deskRequest<unknown>("/api/v1/" + path + suffix, { method, body });
      done?.(result);
      if (refresh) await load.reload();
    } catch (e) {
      fail(e instanceof Error ? e.message : ct.actionFailed);
    } finally {
      set(false);
    }
  }
  return {
    load,
    data: load.data,
    save,
    busy,
    error: error && (
      <p role="alert" className="desk-error">
        {error}
      </p>
    ),
  };
}
