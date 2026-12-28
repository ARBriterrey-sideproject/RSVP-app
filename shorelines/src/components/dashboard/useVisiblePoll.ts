import { useEffect } from "react";

/** Pause in background tabs and catch up as soon as the tab returns. */
export function useVisiblePoll(refresh: () => Promise<void>, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    const check = () => {
      if (!document.hidden) void refresh().catch(() => {});
    };
    function schedule() {
      window.clearInterval(timer);
      if (!document.hidden) timer = window.setInterval(check, 20000);
    }
    function changed() {
      schedule();
      check();
    }
    schedule();
    document.addEventListener("visibilitychange", changed);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", changed);
    };
  }, [enabled, refresh]);
}
