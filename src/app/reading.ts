export interface Position { at: number; done: boolean }

/** Watches how far a part has been scrolled. `position` is asked while the part is on the screen; `save` may come later, when it is gone. */
export function follow<T extends Position>(scroll: HTMLElement, position: () => T | undefined, save: (position: T) => unknown) {
  let rest = 0, waiting: T | undefined, timer = 0;
  const send = () => {
    window.clearTimeout(timer);
    const last = waiting;
    waiting = undefined;
    if (last) void Promise.resolve(save(last)).catch(() => {});
  };
  scroll.addEventListener("scroll", () => {
    // Moved by the page itself, or hidden.
    if (!scroll.clientHeight || Math.abs(scroll.scrollTop - rest) < 2) return;
    rest = -9;
    const now = position();
    if (!now) return;
    waiting = now;
    window.clearTimeout(timer);
    timer = window.setTimeout(send, now.done ? 0 : 400);
  }, { passive: true });
  const still = () => { rest = scroll.scrollTop; };
  return {
    /** The page has moved it, not the user. */
    still,
    /** The page has put it where it is. What fits on the screen has been read at once. */
    settle() {
      still();
      const now = scroll.clientHeight ? position() : undefined;
      if (now?.done) void Promise.resolve(save(now)).catch(() => {});
    },
    /** The user has folded or unfolded something. That is kept, but nothing has been read by it. */
    pressed() {
      still();
      const now = position();
      if (!now) return;
      waiting = { ...now, done: false };
      window.clearTimeout(timer);
      timer = window.setTimeout(send, 400);
    },
    /** Something else is about to be shown. */
    flush: send,
    forget() {
      window.clearTimeout(timer);
      waiting = undefined;
    },
  };
}

/** How much of it has been on the screen. */
export const extent = (scroll: HTMLElement) => Math.min(1, (scroll.scrollTop + scroll.clientHeight) / Math.max(1, scroll.scrollHeight));
export const atEnd = (scroll: HTMLElement) => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 4;
/** Whether the end of a part is on the screen between `top` and `bottom`: not once it has been passed, nor while it is folded away and has none. */
export const endShown = (end: number | undefined, top: number, bottom: number) => end !== undefined && end >= top && end <= bottom + 4;
export const goTo = (scroll: HTMLElement, at: number | null) => { scroll.scrollTop = at === null ? 0 : at * scroll.scrollHeight - scroll.clientHeight; };
export const readNote = (at: number | null) => at === null ? "" : `看到 ${Math.min(99, Math.max(1, Math.floor(at * 100)))}%`;
/** The unread one below the one that is open, or else the first. */
export function following<T extends { id: string; seen: boolean }>(list: readonly T[], id: string) {
  const index = list.findIndex(one => one.id === id);
  return [...list.slice(index + 1), ...list.slice(0, Math.max(0, index))].find(one => !one.seen);
}
