/// <reference types="vite/client" />
// The compiler and renderer WASM ship with the app (content-hashed under /assets/),
// not from jsDelivr. The perf reference oracle keeps its own jsDelivr URLs on purpose.
import compilerWasmUrl from "@myriaddreamin/typst-ts-web-compiler/wasm?url";
import rendererWasmUrl from "@myriaddreamin/typst-ts-renderer/wasm?url";
export { compilerWasmUrl, rendererWasmUrl };
