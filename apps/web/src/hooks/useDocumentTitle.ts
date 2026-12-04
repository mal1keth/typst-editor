import { useEffect } from "react";

const DEFAULT_TITLE = "Typst Editor";

/**
 * Sets the browser tab title while the calling page is shown, and puts the
 * default back when it leaves (the next page then sets its own).
 */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title;
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [title]);
}
