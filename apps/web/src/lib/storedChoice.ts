export interface Choice<T extends string> {
  options: readonly { value: T; label: string }[];
  get(): T;
  /** Stores the choice, applies it, and notifies subscribers. */
  set(value: T): void;
  /** For useSyncExternalStore: called after every `set`. */
  subscribe(listener: () => void): () => void;
}

/** A choice this browser remembers. */
export function storedChoice<T extends string>(
  storageKey: string,
  fallback: T,
  options: readonly { value: T; label: string }[],
  apply: (value: T) => void = () => {},
): Choice<T> {
  // Choice made in this page view. It wins over storage, which may be
  // unavailable or hold an older value if the last write failed.
  let pageChoice: T | null = null;
  const listeners = new Set<() => void>();
  return {
    options,
    get() {
      if (pageChoice) return pageChoice;
      try {
        const stored = localStorage.getItem(storageKey);
        return options.find((option) => option.value === stored)?.value ?? fallback;
      } catch {
        // localStorage can throw (privacy modes, blocked storage).
        return fallback;
      }
    },
    set(value) {
      pageChoice = value;
      try {
        localStorage.setItem(storageKey, value);
      } catch {
        // Still apply for this page view when storage is unavailable.
      }
      apply(value);
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
