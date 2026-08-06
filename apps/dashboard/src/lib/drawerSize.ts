import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * Sizing for the detail drawer.
 *
 * On a wide screen the drawer is a right-hand panel whose *width* the user
 * drags; below the compact breakpoint it is a bottom sheet whose *height* they
 * drag. Both are the same gesture with the axis swapped, so one hook drives
 * both and the component only has to spread `handleProps` onto a grip.
 *
 * The live value during a drag is written straight to a CSS custom property on
 * the drawer element rather than to state: the drawer re-renders on the
 * once-a-second clock tick, and routing every pointermove through React would
 * make an already busy tree do layout work at pointer rate.
 */

const KEY = "rh-launchpad-drawer";
const COMPACT_Q = "(max-width: 720px)";

const MIN_W = 380;
const DEFAULT_W = 460;
const WIDE_W = 920;

const MIN_H = 260;
/** Tall enough to read a wallet without covering the row you came from. */
const DEFAULT_H_RATIO = 0.82;

export type Axis = "x" | "y";

type Size = { w: number; h: number };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/* The layout viewport, not `window.inner*` — the two diverge under device
   emulation and when a classic scrollbar is present, and it is the layout
   viewport that the CSS clamps (`100vw`, `dvh`) are measured against. */
const vw = () => document.documentElement.clientWidth;
const vh = () => document.documentElement.clientHeight;

function defaults(): Size {
  return {
    w: DEFAULT_W,
    h: Math.round(vh() * DEFAULT_H_RATIO),
  };
}

function readStored(): Size {
  const d = defaults();
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return d;
    const v = JSON.parse(raw) as Partial<Size>;
    return {
      w: Number.isFinite(v.w) ? (v.w as number) : d.w,
      h: Number.isFinite(v.h) ? (v.h as number) : d.h,
    };
  } catch {
    /* private mode / storage disabled / corrupt value */
    return d;
  }
}

/**
 * Bounds are recomputed per gesture rather than cached, so rotating a phone or
 * resizing a window between drags picks up the new viewport. Anything already
 * stored that is now too big is capped by CSS instead, which keeps the stored
 * preference intact for when the window grows back.
 */
function bounds(axis: Axis) {
  return axis === "x"
    ? { min: MIN_W, max: Math.max(MIN_W, Math.round(vw() * 0.95)) }
    : { min: MIN_H, max: Math.max(MIN_H, Math.round(vh() * 0.96)) };
}

function isCompact() {
  return window.matchMedia(COMPACT_Q).matches;
}

const propOf = (axis: Axis) => (axis === "x" ? "--drawer-w" : "--drawer-h");

export function useDrawerSize() {
  const [size, setSize] = useState<Size>(readStored);
  const [compact, setCompact] = useState(isCompact);
  const drawerRef = useRef<HTMLElement | null>(null);
  const drag = useRef<{ id: number; from: number; at: number; axis: Axis } | null>(
    null,
  );
  const live = useRef<{ prop: string; value: number } | null>(null);

  const axis: Axis = compact ? "y" : "x";
  const current = axis === "x" ? size.w : size.h;

  // Two signals for one question, because getting it wrong means the grip
  // drags the wrong axis while the layout has already switched. The media
  // query is the precise one; the ResizeObserver on the root element is the
  // backstop, since it reports any change to the layout viewport whether or
  // not a `resize` event was dispatched for it.
  useEffect(() => {
    const mq = window.matchMedia(COMPACT_Q);
    const on = () => setCompact(mq.matches);
    mq.addEventListener("change", on);
    const ro = new ResizeObserver(on);
    ro.observe(document.documentElement);
    on();
    return () => {
      mq.removeEventListener("change", on);
      ro.disconnect();
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(size));
    } catch {
      /* ignore */
    }
  }, [size]);

  // Closing the drawer mid-drag (Escape, or the backdrop under the pointer)
  // unmounts the grip before it can see a pointerup, which would otherwise
  // leave the whole page stuck with a resize cursor and no text selection.
  useEffect(
    () => () => document.body.classList.remove("resizing-x", "resizing-y"),
    [],
  );

  // A re-render mid-drag would otherwise repaint the drawer at its last
  // committed size and snap out from under the pointer.
  useLayoutEffect(() => {
    const l = live.current;
    if (l && drawerRef.current) {
      drawerRef.current.style.setProperty(l.prop, `${l.value}px`);
    }
  });

  /**
   * Every gesture starts by re-reading the layout instead of trusting `compact`.
   * The listeners above are what keep the labels honest, but a missed viewport
   * change must not leave the grip dragging the edge that is no longer there.
   */
  const syncAxis = useCallback((): Axis => {
    const now: Axis = isCompact() ? "y" : "x";
    setCompact(now === "y");
    return now;
  }, []);

  const commit = useCallback(
    (v: number, ax: Axis) =>
      setSize((s) => (ax === "x" ? { ...s, w: v } : { ...s, h: v })),
    [],
  );

  const resize = useCallback((v: number, ax: Axis) => {
    const b = bounds(ax);
    const next = clamp(Math.round(v), b.min, b.max);
    live.current = { prop: propOf(ax), value: next };
    drawerRef.current?.style.setProperty(propOf(ax), `${next}px`);
    return next;
  }, []);

  /** Idempotent: the captured pointerup and the window safety net both land. */
  const finish = useCallback(() => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    document.body.classList.remove("resizing-x", "resizing-y");
    if (live.current) {
      commit(live.current.value, d.axis);
      live.current = null;
    }
  }, [commit]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      // preventDefault stops the drag from selecting text, but it also
      // suppresses the focus a mousedown would normally give the grip — so
      // focus it explicitly, otherwise the arrow keys do nothing after a drag.
      e.preventDefault();
      e.currentTarget.focus();
      const ax = syncAxis();
      drag.current = {
        id: e.pointerId,
        axis: ax,
        from: ax === "x" ? size.w : size.h,
        at: ax === "x" ? e.clientX : e.clientY,
      };
      document.body.classList.add(ax === "x" ? "resizing-x" : "resizing-y");
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* capture is an optimisation — the drag still tracks without it */
      }
      // If the pointerup never reaches the grip (capture refused, pointer
      // released outside the window), this is what unsticks the page.
      window.addEventListener("pointerup", finish, { once: true });
      window.addEventListener("pointercancel", finish, { once: true });
    },
    [finish, size.h, size.w, syncAxis],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const d = drag.current;
      if (!d || d.id !== e.pointerId) return;
      // The grip sits on the leading edge in both orientations (left edge of
      // the panel, top edge of the sheet), so moving away from that edge —
      // left, or up — is what makes the drawer bigger.
      const delta = d.at - (d.axis === "x" ? e.clientX : e.clientY);
      resize(d.from + delta, d.axis);
    },
    [resize],
  );

  const endDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const d = drag.current;
      if (!d || d.id !== e.pointerId) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      finish();
    },
    [finish],
  );

  /** Keyboard equivalent of the drag, so the grip is not mouse-only. */
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const ax = syncAxis();
      const from = ax === "x" ? size.w : size.h;
      const grow = ax === "x" ? "ArrowLeft" : "ArrowUp";
      const shrink = ax === "x" ? "ArrowRight" : "ArrowDown";
      const step = e.shiftKey ? 96 : 32;
      let next: number | null = null;
      if (e.key === grow) next = from + step;
      else if (e.key === shrink) next = from - step;
      else if (e.key === "Home") next = ax === "x" ? DEFAULT_W : defaults().h;
      else if (e.key === "End") next = bounds(ax).max;
      if (next === null) return;
      e.preventDefault();
      commit(resize(next, ax), ax);
      live.current = null;
    },
    [commit, resize, size.h, size.w, syncAxis],
  );

  /** Double-click toggles between the default size and as-big-as-it-goes. */
  const onDoubleClick = useCallback(() => {
    const ax = syncAxis();
    const from = ax === "x" ? size.w : size.h;
    const b = bounds(ax);
    const base = ax === "x" ? DEFAULT_W : defaults().h;
    const big = ax === "x" ? Math.min(WIDE_W, b.max) : b.max;
    commit(resize(from >= big - 1 ? base : big, ax), ax);
    live.current = null;
  }, [commit, resize, size.h, size.w, syncAxis]);

  const b = bounds(axis);

  return {
    axis,
    drawerRef,
    /** Seeds the custom property React owns between drags. */
    style: { [propOf(axis)]: `${current}px` } as React.CSSProperties,
    handleProps: {
      role: "separator" as const,
      "aria-orientation": (axis === "x" ? "vertical" : "horizontal") as
        | "vertical"
        | "horizontal",
      "aria-label": axis === "x" ? "Resize panel width" : "Resize panel height",
      "aria-valuenow": current,
      "aria-valuemin": b.min,
      "aria-valuemax": b.max,
      tabIndex: 0,
      title: "Drag to resize · double-click to expand",
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onKeyDown,
      onDoubleClick,
    },
  };
}
