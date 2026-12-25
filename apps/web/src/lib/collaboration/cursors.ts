import type { ServerMessage } from "./wire";

/** The character a cursor stands before, by its Yjs id (so it follows the text); null: the end of the text. */
export type Position = [client: number, clock: number] | null;
export interface Selection {
  anchor: Position;
  head: Position;
}
export interface Peer extends Selection {
  /** The server's word for who it is, never the sender's (D-502). */
  name: string;
  /** An index into PEER_COLOURS. */
  colour: number;
}

/** What the channel needs from the bound editor. */
export interface CursorEditor {
  /** Where this tab's own cursor is. */
  selection(): Selection;
  /** The cursors of these peers changed, or are gone from `peers`. */
  show(ids: number[]): void;
}

// Dark enough for white text on them (4.5:1), light enough for a line on both dark surfaces (3:1).
export const PEER_COLOURS = [
  "#1473b7", "#b84f1a", "#0e8047", "#cb2b7b", "#8851d4", "#8b6a07", "#0e7c7c", "#cd3542",
];
/** At most this many cursors are kept and drawn; once one goes, the next to move takes its place. */
export const MAX_PEERS = 30;
const MAX_NAME = 40;
/** Own moves are sent at most this often. */
const SEND_MS = 100;

const message = (selection: Selection | null) => JSON.stringify({ type: "awareness", selection });
const NOWHERE = message(null);

export type Cursors = ReturnType<typeof createCursors>;

/**
 * The cursors in one file (D-503): others' as the server relays them, and this tab's, sent while someone else has
 * the file open. `send` returns false if the message cannot go out now; `refresh` is then called when it can.
 */
export function createCursors(send: (message: string) => boolean) {
  const peers = new Map<number, Peer>();
  let editor: CursorEditor | null = null;
  let others = false;
  // What the others were last told, so that nothing is sent twice.
  let sent = NOWHERE;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!others) return;
    const now = message(editor && editor.selection());
    if (now !== sent && send(now)) sent = now;
  }

  /** This tab's cursor may have moved. */
  function moved() {
    if (others) timer ??= setTimeout(flush, SEND_MS);
  }

  /** The person's own colour, or the next one free, so that two people rarely share one. */
  function colourFor(person: string): number {
    const used = new Set([...peers.values()].map((p) => p.colour));
    const n = PEER_COLOURS.length;
    let colour = [...person].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 65_521, 0) % n;
    for (let i = 0; i < n && used.has(colour); i++) colour = (colour + 1) % n;
    return colour;
  }

  function receive(msg: Extract<ServerMessage, { type: "awareness" | "peers" }>) {
    if (msg.type === "peers") {
      if (msg.left !== undefined && peers.delete(msg.left)) editor?.show([msg.left]);
      if (msg.others === others) return;
      others = msg.others;
      sent = NOWHERE;
      moved();
    } else if (msg.selection === null) {
      if (peers.delete(msg.from)) editor?.show([msg.from]);
    } else {
      const known = peers.get(msg.from);
      if (!known && peers.size >= MAX_PEERS) return;
      const colour = known?.colour ?? colourFor(msg.userId ?? String(msg.from));
      peers.set(msg.from, { ...msg.selection, name: [...msg.name].slice(0, MAX_NAME).join("") || "Guest", colour });
      editor?.show([msg.from]);
    }
  }

  /** The text or the socket's state changed as a whole: draw every cursor again, and send this tab's if it moved. */
  function refresh() {
    editor?.show([...peers.keys()]);
    moved();
  }

  return {
    peers,
    receive,
    moved,
    refresh,
    /** `next` is bound to the text now; null: no editor is, and the others stop seeing this tab's cursor. */
    attach(next: CursorEditor | null) {
      editor = next;
      if (editor) refresh();
      else flush();
    },
    /** The socket closed: the next one starts from nothing. */
    reset() {
      const ids = [...peers.keys()];
      peers.clear();
      others = false;
      flush();
      editor?.show(ids);
    },
  };
}
