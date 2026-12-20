import { useEffect, useState } from "react";

/** 定时刷新的当前时间戳（用于让「x 分钟前」之类的相对时间保持新鲜）。 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
