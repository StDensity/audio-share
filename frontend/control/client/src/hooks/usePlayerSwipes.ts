import { useEffect, type RefObject } from "react";
import type { ControlStore } from "../store/ControlStore";

export interface PlayerSwipeOptions {
  onSwipeDown?: () => void;
  onSwipeUp?: () => void;
  scrollSelector?: string;
  requirePlayerView?: boolean;
  horizontal?: boolean;
  ignoreSelector?: string;
}

export function usePlayerSwipes(
  surfaceRef: RefObject<HTMLElement | null>,
  full: boolean,
  store: ControlStore,
  options: PlayerSwipeOptions = {},
): void {
  const {
    onSwipeDown,
    onSwipeUp,
    scrollSelector = "#view-player",
    requirePlayerView = true,
    horizontal = true,
    ignoreSelector = "",
  } = options;
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    let start: { x: number; y: number; time: number; canDismiss: boolean } | null = null;
    let suppressClickUntil = 0;

    const direction = (touch: Touch | undefined, threshold: number): string => {
      if (!start || !touch) return "";
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (horizontal && Math.abs(dx) >= threshold && Math.abs(dx) > Math.abs(dy) * 1.5) {
        return dx < 0 ? "next" : "previous";
      }
      if (onSwipeUp && dy <= -threshold && -dy > Math.abs(dx) * 1.5) {
        return "up";
      }
      return full && start.canDismiss && dy >= threshold && dy > Math.abs(dx) * 1.5 ? "down" : "";
    };

    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      const target = event.target as Element | null;
      if (
        ignoreSelector &&
        target &&
        typeof target.closest === "function" &&
        target.closest(ignoreSelector)
      ) {
        start = null;
        return;
      }
      const canUseSurface = !requirePlayerView || store.activeView === "player";
      const atTop =
        ((surface.closest(scrollSelector) ??
          surface.querySelector<HTMLElement>(scrollSelector))?.scrollTop ?? 0) <= 0;
      const canDismiss =
        atTop && Boolean(onSwipeDown || store.activeView === "player");
      start =
        event.touches.length === 1 &&
        touch &&
        canUseSurface &&
        touch.clientX > 16 &&
        touch.clientX < window.innerWidth - 16
          ? {
              x: touch.clientX,
              y: touch.clientY,
              time: performance.now(),
              canDismiss,
            }
          : null;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!start) return;
      if (event.touches.length !== 1) {
        start = null;
        return;
      }
      const touch = event.touches[0];
      if (direction(touch, 6) && event.cancelable) event.preventDefault();
      else if (Math.abs(touch.clientY - start.y) > 10) start = null;
    };

    const onTouchCancel = () => {
      start = null;
    };

    const onTouchEnd = (event: TouchEvent) => {
      const current = start;
      const endTouch = event.changedTouches[0];
      const action = direction(endTouch, 58);
      const valid = action && current && performance.now() - current.time < 850;
      let moved = false;
      if (current && endTouch) {
        moved =
          Math.abs(endTouch.clientX - current.x) > 10 ||
          Math.abs(endTouch.clientY - current.y) > 10;
      }
      start = null;
      if (!valid) {
        if (moved) {
          suppressClickUntil = performance.now() + 400;
          if (event.cancelable) event.preventDefault();
        }
        return;
      }
      if (event.cancelable) event.preventDefault();
      suppressClickUntil = performance.now() + 400;
      if (action === "up") {
        onSwipeUp?.();
      } else if (action === "down") {
        if (onSwipeDown) onSwipeDown();
        else store.closePlayer();
      } else {
        const caps = (store.state && store.state.capabilities) || {};
        const disabled = store.transportDisabled;
        if (store.pending) return;
        if (action === "next" && !disabled && caps.next) void store.nextTrack();
        if (action === "previous" && !disabled && caps.previous) void store.previousTrack();
      }
    };

    const onClickCapture = (event: MouseEvent) => {
      if (event.detail && performance.now() < suppressClickUntil) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };

    surface.addEventListener("touchstart", onTouchStart, { passive: true });
    surface.addEventListener("touchmove", onTouchMove, { passive: false });
    surface.addEventListener("touchcancel", onTouchCancel);
    surface.addEventListener("touchend", onTouchEnd, { passive: false });
    surface.addEventListener("click", onClickCapture, true);
    return () => {
      surface.removeEventListener("touchstart", onTouchStart);
      surface.removeEventListener("touchmove", onTouchMove);
      surface.removeEventListener("touchcancel", onTouchCancel);
      surface.removeEventListener("touchend", onTouchEnd);
      surface.removeEventListener("click", onClickCapture, true);
    };
  }, [surfaceRef, full, store, onSwipeDown, onSwipeUp, scrollSelector, requirePlayerView, horizontal, ignoreSelector]);
}
