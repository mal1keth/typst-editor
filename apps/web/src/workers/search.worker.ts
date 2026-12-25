import { searchTexts } from "@/lib/searchTexts";

self.onmessage = (e: MessageEvent<Parameters<typeof searchTexts>>) => self.postMessage(searchTexts(...e.data));
