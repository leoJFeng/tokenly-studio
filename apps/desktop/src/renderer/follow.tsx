// Follow new output only while the user is at the bottom: scrolling up to read stops it, and a
// 「↓ 回到最新」 button brings it back (user, 2026-12-23: 「往上滚动看一下上面信息，但是总是会自带回滚到最新底部」).
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

const NEAR = 80; // px from the bottom that still counts as "at the bottom"

function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/** `deps`: what grows the list; `key`: a new session starts at the bottom again. */
export function useFollow(end: RefObject<HTMLElement | null>, deps: unknown[], key?: unknown) {
  const pinned = useRef(true);
  const box = useRef<HTMLElement | null>(null);
  const [away, setAway] = useState(false);
  const onScroll = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR;
    pinned.current = near;
    setAway(!near);
  }, []);
  // The scroll container appears once there is enough to scroll: look for it after every render.
  useEffect(() => {
    const el = scrollParent(end.current);
    if (!el || el === box.current) return;
    box.current?.removeEventListener("scroll", onScroll);
    box.current = el;
    el.addEventListener("scroll", onScroll, { passive: true });
  });
  useEffect(() => () => box.current?.removeEventListener("scroll", onScroll), [onScroll]);
  const follow = useCallback(() => {
    pinned.current = true;
    setAway(false);
    end.current?.scrollIntoView({ block: "end" });
  }, [end]);
  useEffect(() => {
    follow();
  }, [key, follow]);
  useEffect(() => {
    if (pinned.current) end.current?.scrollIntoView({ block: "end" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { away, follow };
}

/** Sits at the bottom of the scrolling list (position: sticky) while the user reads further up. */
export function ToLatest({ away, follow }: { away: boolean; follow: () => void }) {
  return away ? (
    <button className="to-latest" onClick={follow}>
      ↓ 回到最新
    </button>
  ) : null;
}
