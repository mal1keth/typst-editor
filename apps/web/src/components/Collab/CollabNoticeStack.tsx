import { useSyncExternalStore } from "react";
import { getCollabNotices, subscribeCollabNotices } from "@/lib/collaboration/yjs-setup";
import { CollabNoticeView } from "./CollabNoticeView";
import { getInlineFile, subscribeInlineFile } from "./inlineFile";

const MAX_SHOWN = 4;

/** Notices for files the editor is not showing, stacked at the bottom right. */
export function CollabNoticeStack() {
  const notices = useSyncExternalStore(subscribeCollabNotices, getCollabNotices);
  const inline = useSyncExternalStore(subscribeInlineFile, getInlineFile);
  const others = notices
    .filter((n) => !(inline && n.projectId === inline.projectId && n.filePath === inline.filePath))
    .slice()
    .reverse();
  if (others.length === 0) return null;
  const shown = others.slice(0, MAX_SHOWN);
  const more = others.length - shown.length;
  return (
    <div className="fixed bottom-4 right-4 z-50 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2">
      {shown.map((n) => (
        <CollabNoticeView key={n.id} notice={n} inline={false} />
      ))}
      {more > 0 && <p className="text-[13px] text-subtle">and {more} more</p>}
    </div>
  );
}
