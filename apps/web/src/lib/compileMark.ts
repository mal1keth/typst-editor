// Says in localStorage which document this browser is compiling. A mark that is still there when the document is
// opened again means that the compile took the whole tab with it (D-563).
const PREFIX = "typst-compiling:";

/** The document this page is compiling. */
let own: string | null = null;

export function setCompileMark(key: string) {
  own = key;
  try {
    localStorage.setItem(PREFIX + key, "1");
    window.addEventListener("pagehide", clearCompileMark);
  } catch {
    // Without storage everything goes on as if no tab ever crashed.
  }
}

export function clearCompileMark() {
  try {
    if (own) localStorage.removeItem(PREFIX + own);
  } catch {
    // As above.
  }
  own = null;
}

/** Whether an earlier page, not this one, was lost while it compiled `key`. */
export function lostWhileCompiling(key: string): boolean {
  try {
    return key !== own && localStorage.getItem(PREFIX + key) !== null;
  } catch {
    return false;
  }
}
