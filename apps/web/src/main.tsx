import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import {
  applyPalette,
  applyTheme,
  getPaletteChoice,
  getThemeChoice,
} from "./lib/theme";
import { trackKeyboardNav } from "./lib/keyboardNav";
import "./styles/globals.css";

// index.html already set the theme before paint; this also starts following
// OS changes when the choice is "system".
applyTheme(getThemeChoice());
applyPalette(getPaletteChoice());
// Focus rings show only after Tab navigation.
trackKeyboardNav();

// Development-only primitives preview at /__ui. The branch and the lazy import
// are removed from production builds.
const UiPreview = import.meta.env.DEV
  ? lazy(() => import("./dev/UiPreview"))
  : null;

const root = createRoot(document.getElementById("root")!);

if (UiPreview && window.location.pathname === "/__ui") {
  root.render(
    <Suspense>
      <UiPreview />
    </Suspense>,
  );
} else {
  root.render(<App />);
}
