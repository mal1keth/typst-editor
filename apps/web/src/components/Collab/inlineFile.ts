/** The file the editor currently shows its own notices for. */
export interface InlineFile {
  projectId: string;
  filePath: string;
}

let current: InlineFile | null = null;
const listeners = new Set<() => void>();

export function setInlineFile(v: InlineFile | null): void {
  current = v;
  for (const l of [...listeners]) l();
}

export function getInlineFile(): InlineFile | null {
  return current;
}

export function subscribeInlineFile(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
