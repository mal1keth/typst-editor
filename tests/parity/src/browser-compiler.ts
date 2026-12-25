import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { request } from "./http.js";
import type { TestServer } from "./server.js";

/** The errors of the browser's compiler for a project, given the files the app would give it. */
export async function browserErrors(server: TestServer, projectId: string, cookie: string): Promise<string[]> {
  const files = await request(server, "GET", `/api/projects/${projectId}/files-all`, { cookie });
  const script = fileURLToPath(new URL("./browser-compiler.mjs", import.meta.url));
  return JSON.parse(execFileSync("node", [script], { input: files.body, encoding: "utf8" })) as string[];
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
