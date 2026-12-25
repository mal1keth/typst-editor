import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { trackKeyboardNav } from "@/lib/keyboardNav";

interface Props {
  popup: Window;
  title: string;
  /** The window was closed. */
  onClose: () => void;
  children: ReactNode;
}

/** Shows its children in another, empty browser window, in this page's look. */
export function PopupWindow({ popup, title, onClose, children }: Props) {
  const [host, setHost] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (popup.closed) return onClose();
    const doc = popup.document;
    const css = [...document.head.querySelectorAll('style, link[rel="stylesheet"]')].map((el) => el.cloneNode(true) as HTMLElement);
    // The preview measures itself, so it waits for the styles.
    const styled = css.filter((el) => el.tagName === "LINK").map((link) => new Promise((done) => (link.onload = link.onerror = done)));
    doc.head.replaceChildren(...css);
    const root = document.documentElement;
    const copyTheme = () => {
      for (const { name, value } of root.attributes) if (name !== "class") doc.documentElement.setAttribute(name, value);
    };
    copyTheme();
    const theme = new MutationObserver(copyTheme);
    theme.observe(root, { attributes: true });
    const stopKeyboardNav = trackKeyboardNav(doc);
    const body = doc.createElement("div");
    body.className = "h-screen p-2";
    doc.body.replaceChildren(body);
    let ended = false;
    void Promise.all(styled).then(() => ended || setHost(body));
    popup.addEventListener("pagehide", onClose);
    return () => {
      ended = true;
      theme.disconnect();
      stopKeyboardNav();
      popup.removeEventListener("pagehide", onClose);
    };
  }, [popup, onClose]);

  useEffect(() => {
    if (host) host.ownerDocument.title = title;
  }, [host, title]);

  return host && createPortal(children, host);
}
