import { useEffect, useRef, useState } from "react";
import type { ControlStore } from "../store/ControlStore";

export const PULL_REFRESH_THRESHOLD = 60;
const MAX_PULL = 110;
const RESISTANCE = 0.55;
const DRAG_START = 4;

export interface PullRefreshState {
  distance: number;
  dragging: boolean;
}

/**
 * Touch pull-to-refresh for a page ("page", window scroll) or a scrollable
 * element ("container"). Only starts at the top of the scroll area, ignores
 * text inputs, and calls store.refreshCurrent() once the pull passes the
 * threshold. The indicator is rendered separately from the returned distance.
 */
export function usePullToRefresh(
  store: ControlStore,
  targetId: string,
  mode: "page" | "container",
  active: boolean,
): PullRefreshState {
  const [distance, setDistance] = useState(0);
  const [dragging, setDragging] = useState(false);
  const tracker = useRef({ startY: 0, startX: 0, tracking: false, pulling: false, distance: 0 });

  useEffect(() => {
    if (!active) {
      tracker.current = { startY: 0, startX: 0, tracking: false, pulling: false, distance: 0 };
      setDragging(false);
      setDistance(0);
      return;
    }
    if (!active) {
      tracker.current = { startY: 0, startX: 0, tracking: false, pulling: false, distance: 0 };
      setDragging(false);
      setDistance(0);
      return;
    }
    const t = tracker.current;
    const scrollTop = () =>
      mode === "container"
        ? document.getElementById(targetId)?.scrollTop || 0
        : window.scrollY || document.documentElement.scrollTop || 0;
    const reset = () => {
      t.tracking = false;
      t.pulling = false;
      t.distance = 0;
    };
    const cancel = () => {
      reset();
      setDragging(false);
      setDistance(0);
    };
    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || store.pullRefreshing || store.loginRequired) return;
      const element = event.target as Element | null;
      // A presented sheet owns downward drags for dismissal; leave the touch
      // stream to its scroll-snap driver instead of blocking it here. Use the
      // event target because the ui-sdk can replace the sheet node after this
      // hook attaches (the listener then sits on its viewport wrapper).
      if (element?.closest?.('[data-presentation="sheet"]')) return;
      const touch = event.touches[0];
      if (scrollTop() > 0) return;
      if (element && element.closest("input, textarea, select, [contenteditable='true']")) return;
      t.startY = touch.clientY;
      t.startX = touch.clientX;
      t.tracking = true;
      t.pulling = false;
      t.distance = 0;
    };

    const onMove = (event: TouchEvent) => {
      if (!t.tracking) return;
      if (event.touches.length !== 1) {
        cancel();
        return;
      }
      const touch = event.touches[0];
      const dy = touch.clientY - t.startY;
      const dx = touch.clientX - t.startX;
      if (!t.pulling) {
        if (dy <= 0 || Math.abs(dx) > dy) {
          t.tracking = false;
          return;
        }
        if (dy < DRAG_START) return;
        if (scrollTop() > 0) {
          t.tracking = false;
          return;
        }
        t.pulling = true;
        setDragging(true);
      }
      if (scrollTop() > 0) {
        cancel();
        return;
      }
      if (event.cancelable) event.preventDefault();
      const next = Math.min(MAX_PULL, Math.max(0, (dy - DRAG_START) * RESISTANCE));
      t.distance = next;
      setDistance(next);
    };

    const onEnd = () => {
      const pulled = t.distance;
      const wasPulling = t.pulling;
      reset();
      setDragging(false);
      setDistance(0);
      if (wasPulling && pulled >= PULL_REFRESH_THRESHOLD) void store.refreshCurrent();
    };

    let target: HTMLElement | null = null;
    let retryFrame = 0;
    let retryCount = 0;
    let cancelled = false;

    const attach = (): boolean => {
      target = document.getElementById(targetId);
      if (!target) return false;
      target.addEventListener("touchstart", onStart, { passive: true });
      target.addEventListener("touchmove", onMove, { passive: false });
      target.addEventListener("touchend", onEnd, { passive: true });
      target.addEventListener("touchcancel", cancel, { passive: true });
      return true;
    };
    const retry = () => {
      if (cancelled) return;
      if (attach() || retryCount++ >= 30) return;
      retryFrame = requestAnimationFrame(retry);
    };
    if (!attach()) retryFrame = requestAnimationFrame(retry);
    return () => {
      cancelled = true;
      if (retryFrame) cancelAnimationFrame(retryFrame);
      if (target) {
        target.removeEventListener("touchstart", onStart);
        target.removeEventListener("touchmove", onMove);
        target.removeEventListener("touchend", onEnd);
        target.removeEventListener("touchcancel", cancel);
      }
    };
  }, [store, targetId, mode, active]);

  return { distance, dragging };
}
