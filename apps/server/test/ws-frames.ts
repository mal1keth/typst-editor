// An independent codec for the collaboration wire (protocol v=3), written
// from the frame format and sharing no code with the app's wire.ts:
//   `tag:u8`, then sections `(len:u32 big-endian, bytes)...`, no trailing bytes.
//   tag 1 `sync`   server to client: [header, update, stateVector]
//   tag 2 `update` client to server: [header, update] or [header, update, base]
//   tag 2 `update` server to client (relay): [header = "{}", update]
// A header is a UTF-8 JSON object. saved, restored, presence and awareness
// are JSON text frames.

/** One section list as a frame. */
export function buildFrame(tag: number, sections: Uint8Array[]): Buffer {
  const parts: Buffer[] = [Buffer.from([tag])];
  for (const s of sections) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(s.byteLength, 0);
    parts.push(len, Buffer.from(s.buffer, s.byteOffset, s.byteLength));
  }
  return Buffer.concat(parts);
}

function toBuffer(data: Uint8Array | ArrayBuffer | Buffer[]): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/** Splits a frame; throws on a truncated or overlong section or trailing bytes. */
export function splitFrame(data: Uint8Array | ArrayBuffer | Buffer[]): { tag: number; sections: Buffer[] } {
  const buf = toBuffer(data);
  if (buf.length < 1) throw new Error("empty frame");
  const sections: Buffer[] = [];
  let pos = 1;
  while (pos < buf.length) {
    if (pos + 4 > buf.length) throw new Error("truncated length");
    const len = buf.readUInt32BE(pos);
    pos += 4;
    if (pos + len > buf.length) throw new Error("overlong section");
    sections.push(buf.subarray(pos, pos + len));
    pos += len;
  }
  return { tag: buf[0], sections };
}

/** An `update` from the client: [header {seq, ref?}, update(, base)]. */
export function encodeClientUpdate(
  header: { seq?: number; ref?: string },
  update: Uint8Array,
  base?: Uint8Array,
): Buffer {
  const h = Buffer.from(JSON.stringify(header));
  return buildFrame(2, base ? [h, update, base] : [h, update]);
}

/** A `sync` from the server, for tests that rewrite one. */
export function encodeServerSync(
  header: Record<string, unknown>,
  update: Uint8Array,
  stateVector: Uint8Array,
): Buffer {
  return buildFrame(1, [Buffer.from(JSON.stringify(header)), update, stateVector]);
}

export interface DecodedFrame {
  type: "sync" | "update";
  header: Record<string, unknown>;
  update: Buffer;
  stateVector?: Buffer;
  /** Client updates only: the restore's base. */
  base?: Buffer;
}

function parseHeader(b: Buffer): Record<string, unknown> {
  const h = JSON.parse(b.toString("utf8"));
  if (h === null || typeof h !== "object" || Array.isArray(h)) throw new Error("header not an object");
  return h;
}

/** A frame from the server: a decoded binary frame, or the parsed JSON of a text frame. */
export function decodeServerFrame(data: unknown, isBinary?: boolean): DecodedFrame | Record<string, unknown> {
  const binary = isBinary ?? typeof data !== "string";
  if (!binary) return JSON.parse(String(data));
  const { tag, sections } = splitFrame(data as Uint8Array);
  if (tag === 1 && sections.length === 3) {
    return { type: "sync", header: parseHeader(sections[0]), update: sections[1], stateVector: sections[2] };
  }
  if (tag === 2 && sections.length === 2) {
    return { type: "update", header: parseHeader(sections[0]), update: sections[1] };
  }
  throw new Error(`bad server frame: tag ${tag}, ${sections.length} sections`);
}

/** A frame the client sent (a test socket records these). */
export function decodeClientFrame(data: unknown): DecodedFrame {
  const { tag, sections } = splitFrame(data as Uint8Array);
  if (tag !== 2 || (sections.length !== 2 && sections.length !== 3)) {
    throw new Error(`bad client frame: tag ${tag}, ${sections.length} sections`);
  }
  return {
    type: "update",
    header: parseHeader(sections[0]),
    update: sections[1],
    base: sections[2],
  };
}

/** The old test shape of a server frame: header fields flat, `data` the update bytes. */
export function flattenServerFrame(
  f: DecodedFrame | Record<string, unknown>,
): { type: string; data: number[]; [k: string]: unknown } {
  if ("update" in f) {
    const d = f as DecodedFrame;
    return { type: d.type, ...d.header, data: Array.from(d.update), stateVector: d.stateVector };
  }
  return f as { type: string; data: number[] };
}
