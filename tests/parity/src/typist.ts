// attack.test.ts's honest typist and its reader, forked as a process of their own: building an attack's frames blocks
// the test's process for up to seconds, and a keystroke in flight there would count that as the server's round trip.
import * as Y from "yjs";
import type { TestServer } from "./server.js";
import { connect, docText, syncDoc, updateFrame, type CloseInfo } from "./ws.js";

/** `at` is wall-clock time (`performance.timeOrigin + performance.now()`). */
export type TypistMessage =
  | { type: "ready" }
  | { type: "keystroke"; at: number; ms: number }
  | { type: "closed"; closed: CloseInfo }
  | { type: "stopped"; typed: string };

const send = (m: TypistMessage, sent = () => {}) => process.send!(m, sent);
const { wsBase, projectId, cookie } = JSON.parse(process.argv[2]) as { wsBase: string; projectId: string; cookie: string };
const open = (tag: string) => connect({ wsBase } as TestServer, projectId, "notes.typ", { cookie, session: `tab-${tag}-000001` });

let running = true;
process.once("message", () => (running = false));
process.once("disconnect", () => process.exit());

const typist = open("typist");
const reader = open("reader");
const doc = syncDoc(await typist.next("sync", { ms: 30_000 }));
await reader.next("sync", { ms: 30_000 });
void Promise.race([typist.closed, reader.closed]).then((closed) => {
  running = false;
  send({ type: "closed", closed });
});
send({ type: "ready" });

for (let seq = 1; running; seq++) {
  const after = reader.messages.length;
  const before = Y.encodeStateVector(doc);
  const text = doc.getText("content");
  const t0 = performance.now();
  text.insert(text.length, `${seq % 10}`);
  typist.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq }));
  // A relay that never comes counts as a round trip of 60 s, or ends with the socket.
  await reader.next("update", { after, ms: 60_000 }).catch(() => (running = false));
  send({ type: "keystroke", at: performance.timeOrigin + t0, ms: performance.now() - t0 });
  await new Promise((r) => setTimeout(r, 50));
}
send({ type: "stopped", typed: docText(doc) }, () => process.exit());
