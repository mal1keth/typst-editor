import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { request } from "./http.js";
import type { TestServer } from "./server.js";

/** The errors of the browser's compiler for a project, given the files the app would give it. */
export async function browserErrors(server: TestServer, projectId: string, cookie: string, main = "main.typ"): Promise<string[]> {
  const files = await request(server, "GET", `/api/projects/${projectId}/files-all`, { cookie });
  const script = fileURLToPath(new URL("./browser-compiler.mjs", import.meta.url));
  return JSON.parse(execFileSync("node", [script, main], { input: files.body, encoding: "utf8" })) as string[];
}

/** A PDF of one page with a filled square. */
export function squarePdf(): Buffer {
  const draw = "1 0 0 rg 10 10 80 80 re f";
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>/Contents 4 0 R>>",
    `<</Length ${draw.length}>>stream\n${draw}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const at = objects.map((o, i) => {
    const start = pdf.length;
    pdf += `${i + 1} 0 obj${o}endobj\n`;
    return `${String(start).padStart(10, "0")} 00000 n \n`;
  });
  return Buffer.from(
    `${pdf}xref\n0 5\n0000000000 65535 f \n${at.join("")}trailer<</Size 5/Root 1 0 R>>\nstartxref\n${pdf.length}\n%%EOF\n`,
  );
}

/** (255, 1) in CBOR; not valid UTF-8. */
export const cborData = Buffer.from([0x82, 0x18, 0xff, 1]);

const name = (s: string): number[] => [s.length, ...Buffer.from(s)];
const section = (id: number, ...bytes: number[]): number[] => [id, bytes.length, ...bytes];
/** A Typst plugin whose f() returns the byte 255; not valid UTF-8. */
export const plugin = Buffer.from([
  ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
  ...section(1, 2, 0x60, 2, 0x7f, 0x7f, 0, 0x60, 0, 1, 0x7f), // types (i32, i32) -> () and () -> i32
  ...section(2, 1, ...name("typst_env"), ...name("wasm_minimal_protocol_send_result_to_host"), 0, 0),
  ...section(3, 1, 1), // one function, f
  ...section(5, 1, 0, 1), // one page of memory
  ...section(7, 2, ...name("memory"), 2, 0, ...name("f"), 0, 1),
  ...section(10, 1, 10, 0, 0x41, 0, 0x41, 1, 0x10, 0, 0x41, 0, 0x0b), // send one byte from 0; return 0
  ...section(11, 1, 0, 0x41, 0, 0x0b, 1, 0xff), // that byte
]);
