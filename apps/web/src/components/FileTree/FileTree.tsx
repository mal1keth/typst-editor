import { useState, useRef, useEffect, memo, useMemo } from "react";
import type { FileEntry } from "@/lib/api";

interface Props {
  files: FileEntry[];
  activeFilePath: string | null;
  mainFile: string;
  modifiedFiles?: Set<string>;
  onSelectFile: (path: string) => void;
  onCreateFile?: (path: string, isDirectory?: boolean) => void;
  onDeleteFile?: (path: string) => void;
  onSetMainFile?: (path: string) => void;
  onDoubleClickFile?: (path: string) => void;
  onDownloadFile?: (path: string) => void;
  onResetFile?: (path: string) => void;
}

interface TreeNode {
  name: string;
  path: string;
  isDirectory: boolean;
  children: TreeNode[];
}

// Line icons in the text colour (decorative; rows carry the names).
function FolderIcon({ open }: { open?: boolean }) {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" className="shrink-0 text-subtle">
      {open ? (
        <path d="M1.5 13V3.5h4l1.5 1.5h6v2M1.5 13l2-5.5h11L12.5 13h-11z" />
      ) : (
        <path d="M1.5 3.5h4l1.5 1.5h7.5v8h-13v-9.5z" />
      )}
    </svg>
  );
}

function FileIcon({ isMain, onClick }: { isMain?: boolean; onClick?: (e: React.MouseEvent) => void }) {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
      className={`shrink-0 ${isMain ? "text-ink" : "text-subtle"} ${onClick ? "cursor-pointer" : ""}`}
      onClick={onClick}
    >
      <path d="M3.5 1.5h6l3 3v10h-9v-13z" fill={isMain ? "currentColor" : "none"} fillOpacity={isMain ? 0.15 : undefined} />
      <path d="M9.5 1.5v3h3" />
    </svg>
  );
}

function NewFolderIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" strokeLinecap="round" className="shrink-0">
      <path d="M1.5 3.5h4l1.5 1.5h7.5v8h-13v-9.5z" />
      <path d="M8 7.5v4M6 9.5h4" />
    </svg>
  );
}

function NewFileIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" strokeLinecap="round" className="shrink-0">
      <path d="M3.5 1.5h6l3 3v10h-9v-13z" />
      <path d="M8 7v4.5M5.75 9.25h4.5" />
    </svg>
  );
}

const iconButton =
  "inline-flex size-8 items-center justify-center rounded-control text-muted hover:bg-ink/[.06] hover:text-ink pointer-coarse:size-11";

// Context menu component
function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: { label: string; onClick: () => void; danger?: boolean }[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="fixed z-50 min-w-[160px] rounded-card border border-raised-edge bg-raised p-1 shadow-raised"
      style={{ left: x, top: y }}
    >
      {items.map((item) => (
        <button
          key={item.label}
          onClick={() => {
            item.onClick();
            onClose();
          }}
          className={`flex h-8 w-full items-center rounded-control px-2.5 text-left text-[13px] pointer-coarse:h-11 ${
            item.danger
              ? "text-danger hover:bg-danger/[.08]"
              : "text-ink hover:bg-ink/[.06]"
          }`}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

function buildTree(files: FileEntry[]): TreeNode[] {
  const root: TreeNode[] = [];

  // Sort: dirs first, then alphabetical
  const sorted = [...files].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  for (const file of sorted) {
    const parts = file.path.split("/");
    let current = root;

    for (let i = 0; i < parts.length; i++) {
      const name = parts[i];
      const isLast = i === parts.length - 1;
      const existing = current.find((n) => n.name === name);

      if (existing) {
        current = existing.children;
      } else if (isLast) {
        current.push({
          name,
          path: file.path,
          isDirectory: file.isDirectory,
          children: [],
        });
      } else {
        const dir: TreeNode = {
          name,
          path: parts.slice(0, i + 1).join("/"),
          isDirectory: true,
          children: [],
        };
        current.push(dir);
        current = dir.children;
      }
    }
  }

  return root;
}

function FileTreeNode({
  node,
  depth,
  activeFilePath,
  mainFile,
  modifiedFiles,
  onSelectFile,
  onDoubleClickFile,
  onSetMainFile,
  onContextMenu,
}: {
  node: TreeNode;
  depth: number;
  activeFilePath: string | null;
  mainFile: string;
  modifiedFiles?: Set<string>;
  onSelectFile: (path: string) => void;
  onDoubleClickFile?: (path: string) => void;
  onSetMainFile?: (path: string) => void;
  onContextMenu?: (e: React.MouseEvent, node: TreeNode) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const isActive = node.path === activeFilePath;
  const isMain = node.path === mainFile;
  const isModified = modifiedFiles?.has(node.path);

  if (node.isDirectory) {
    return (
      <div>
        <button
          onClick={() => setExpanded(!expanded)}
          onContextMenu={onContextMenu ? (e) => onContextMenu(e, node) : undefined}
          aria-expanded={expanded}
          className="flex h-7 w-full items-center gap-1.5 rounded-control px-2 text-[13px] text-muted hover:bg-ink/[.05] hover:text-ink focus-visible:outline-offset-[-2px]"
          style={{ paddingLeft: `${depth * 12 + 8}px` }}
        >
          <FolderIcon open={expanded} />
          <span className="truncate">{node.name}</span>
        </button>
        {expanded &&
          node.children.map((child) => (
            <FileTreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              activeFilePath={activeFilePath}
              mainFile={mainFile}
              modifiedFiles={modifiedFiles}
              onSelectFile={onSelectFile}
              onDoubleClickFile={onDoubleClickFile}
              onSetMainFile={onSetMainFile}
              onContextMenu={onContextMenu}
            />
          ))}
      </div>
    );
  }

  const canSetMain = onSetMainFile && !isMain && node.name.endsWith(".typ");

  const handleIconClick = canSetMain
    ? (e: React.MouseEvent) => {
        e.stopPropagation();
        onSetMainFile!(node.path);
      }
    : undefined;

  return (
    <div
      className={`group flex h-7 items-center justify-between rounded-control pr-2 text-[13px] ${
        isActive
          ? "bg-ink/[.08] text-ink"
          : "text-ink hover:bg-ink/[.05]"
      }`}
      style={{ paddingLeft: `${depth * 12 + 20}px` }}
      onContextMenu={onContextMenu ? (e) => onContextMenu(e, node) : undefined}
      onDoubleClick={onDoubleClickFile ? () => onDoubleClickFile(node.path) : undefined}
    >
      <button
        onClick={() => onSelectFile(node.path)}
        aria-current={isActive ? "true" : undefined}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-offset-[-2px]"
      >
        <span title={canSetMain ? "Click to set as main file" : isMain ? "Main file" : undefined}>
          <FileIcon isMain={isMain} onClick={handleIconClick} />
        </span>
        <span className="truncate">{node.name}</span>
        {isMain && <span className="sr-only">(main file)</span>}
      </button>
      {isModified && (
        <span
          className="ml-1 shrink-0 font-mono text-[12px] leading-none text-warning"
          title="Modified (unsaved changes)"
        >
          <span aria-hidden="true">M</span>
          <span className="sr-only">Modified</span>
        </span>
      )}
    </div>
  );
}

export const FileTree = memo(function FileTree({
  files,
  activeFilePath,
  mainFile,
  modifiedFiles,
  onSelectFile,
  onDoubleClickFile,
  onCreateFile,
  onDeleteFile,
  onSetMainFile,
  onDownloadFile,
  onResetFile,
}: Props) {
  const [newFileName, setNewFileName] = useState("");
  const [showInput, setShowInput] = useState<false | "file" | "folder">(false);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    node: TreeNode;
  } | null>(null);
  // Memoize tree build — only recomputes when files array changes
  const tree = useMemo(() => buildTree(files), [files]);

  const handleCreate = () => {
    if (!newFileName.trim() || !onCreateFile) return;
    const isDir = showInput === "folder";
    onCreateFile(newFileName.replace(/\/$/, ""), isDir);
    setNewFileName("");
    setShowInput(false);
  };

  const canEdit = !!(onCreateFile || onDeleteFile || onSetMainFile || onDownloadFile || onResetFile || onDoubleClickFile);

  const handleContextMenu = canEdit
    ? (e: React.MouseEvent, node: TreeNode) => {
        e.preventDefault();
        setContextMenu({ x: e.clientX, y: e.clientY, node });
      }
    : undefined;

  const contextMenuItems = contextMenu
    ? [
        ...(onDoubleClickFile && !contextMenu.node.isDirectory
          ? [
              {
                label: "Show file history",
                onClick: () => onDoubleClickFile(contextMenu.node.path),
              },
            ]
          : []),
        ...(onDownloadFile && !contextMenu.node.isDirectory
          ? [
              {
                label: "Download",
                onClick: () => onDownloadFile(contextMenu.node.path),
              },
            ]
          : []),
        ...(onSetMainFile && !contextMenu.node.isDirectory && contextMenu.node.name.endsWith(".typ") && contextMenu.node.path !== mainFile
          ? [
              {
                label: "Set as main file",
                onClick: () => onSetMainFile(contextMenu.node.path),
              },
            ]
          : []),
        ...(onResetFile && !contextMenu.node.isDirectory && modifiedFiles?.has(contextMenu.node.path)
          ? [
              {
                label: "Reset changes",
                onClick: () => {
                  if (confirm(`Reset "${contextMenu.node.name}" to last saved version?`))
                    onResetFile(contextMenu.node.path);
                },
                danger: true,
              },
            ]
          : []),
        ...(onDeleteFile
          ? [
              {
                label: "Delete",
                onClick: () => {
                  if (confirm(`Delete "${contextMenu.node.name}"?`))
                    onDeleteFile(contextMenu.node.path);
                },
                danger: true,
              },
            ]
          : []),
      ]
    : [];

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-hairline pr-1 pl-3">
        <h2 className="text-[13px] leading-5 font-medium text-ink">Files</h2>
        {onCreateFile && (
          <div className="flex gap-0.5">
            <button
              onClick={() =>
                setShowInput(showInput === "folder" ? false : "folder")
              }
              aria-label="New folder"
              aria-pressed={showInput === "folder"}
              className={`${iconButton} ${showInput === "folder" ? "bg-ink/[.08] text-ink" : ""}`}
              title="New folder"
            >
              <NewFolderIcon />
            </button>
            <button
              onClick={() => setShowInput(showInput === "file" ? false : "file")}
              aria-label="New file"
              aria-pressed={showInput === "file"}
              className={`${iconButton} ${showInput === "file" ? "bg-ink/[.08] text-ink" : ""}`}
              title="New file"
            >
              <NewFileIcon />
            </button>
          </div>
        )}
      </div>

      {showInput && (
        <div className="border-b border-hairline p-2">
          <input
            type="text"
            value={newFileName}
            onChange={(e) => setNewFileName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleCreate();
              if (e.key === "Escape") setShowInput(false);
            }}
            aria-label={showInput === "folder" ? "New folder name" : "New file name"}
            placeholder={showInput === "folder" ? "folder name" : "filename.typ"}
            className="h-8 w-full rounded-control border border-control bg-surface px-2 text-[13px] text-ink placeholder:text-subtle pointer-coarse:h-11 pointer-coarse:text-[16px]"
            autoFocus
          />
        </div>
      )}

      <div className="flex-1 overflow-auto p-1">
        {tree.map((node) => (
          <FileTreeNode
            key={node.path}
            node={node}
            depth={0}
            activeFilePath={activeFilePath}
            mainFile={mainFile}
            modifiedFiles={modifiedFiles}
            onSelectFile={onSelectFile}
            onDoubleClickFile={onDoubleClickFile}
            onSetMainFile={onSetMainFile}
            onContextMenu={handleContextMenu}
          />
        ))}
      </div>

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenuItems}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
});
