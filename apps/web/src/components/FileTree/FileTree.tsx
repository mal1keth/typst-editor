import { useState, useRef, useEffect, memo, useMemo } from "react";
import type { FileEntry } from "@/lib/api";
import { iconButtonClasses } from "@/components/ui/Button";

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
  onMoveFile?: (from: string, to: string) => void;
  onDuplicateFile?: (path: string) => void;
  onUploadFiles?: (dir: string, files: File[]) => void;
}

const DRAG_TYPE = "application/x-typst-editor-path";

function parentDir(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** The path `src` would get when dropped into `dir`, or null if that is not a move. */
function moveTarget(src: string, dir: string): string | null {
  if (dir === src || dir.startsWith(src + "/")) return null;
  if (parentDir(src) === dir) return null;
  const name = src.slice(src.lastIndexOf("/") + 1);
  return dir ? `${dir}/${name}` : name;
}

function hasFiles(e: React.DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes("Files");
}

interface DndProps {
  canMove: boolean;
  canUpload: boolean;
  dropTarget: string | null;
  dragSource: React.MutableRefObject<string | null>;
  onDragTarget: (dir: string | null) => void;
  onDropOn: (dir: string, e: React.DragEvent) => void;
}

function RenameInput({
  node,
  onCommit,
  onCancel,
}: {
  node: TreeNode;
  onCommit: (path: string, name: string) => void;
  onCancel: () => void;
}) {
  const done = useRef(false);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    if (value === null) onCancel();
    else onCommit(node.path, value);
  };
  return (
    <input
      type="text"
      defaultValue={node.name}
      aria-label={`Rename ${node.name}`}
      autoFocus
      onFocus={(e) => {
        const dot = node.isDirectory ? -1 : node.name.lastIndexOf(".");
        e.currentTarget.setSelectionRange(0, dot > 0 ? dot : node.name.length);
      }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(e.currentTarget.value);
        if (e.key === "Escape") finish(null);
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
      className="h-6 min-w-0 flex-1 rounded-control border border-control bg-surface px-1.5 text-[13px] text-ink pointer-coarse:h-9 pointer-coarse:text-[16px]"
    />
  );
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
  renamingPath,
  onRenameCommit,
  onRenameCancel,
  dnd,
}: {
  renamingPath: string | null;
  onRenameCommit: (path: string, name: string) => void;
  onRenameCancel: () => void;
  dnd: DndProps;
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
  const isRenaming = renamingPath === node.path;
  const isDropTarget = node.isDirectory && dnd.dropTarget === node.path;

  // Auto-expand a collapsed folder dragged over for 600 ms.
  useEffect(() => {
    if (!isDropTarget || expanded) return;
    const t = window.setTimeout(() => setExpanded(true), 600);
    return () => window.clearTimeout(t);
  }, [isDropTarget, expanded]);

  // A row drops into its own folder (a file row into its parent folder).
  const targetDir = node.isDirectory ? node.path : parentDir(node.path);
  const rowDnd = {
    draggable: dnd.canMove && !isRenaming,
    onDragStart: (e: React.DragEvent) => {
      e.stopPropagation();
      dnd.dragSource.current = node.path;
      e.dataTransfer.setData(DRAG_TYPE, node.path);
      e.dataTransfer.effectAllowed = "move";
    },
    onDragEnd: () => {
      dnd.dragSource.current = null;
      dnd.onDragTarget(null);
    },
    onDragOver: (e: React.DragEvent) => {
      const src = dnd.dragSource.current;
      const okMove = dnd.canMove && src !== null && moveTarget(src, targetDir) !== null;
      const okUpload = dnd.canUpload && hasFiles(e);
      if (!okMove && !okUpload) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = okUpload && !okMove ? "copy" : "move";
      if (dnd.dropTarget !== targetDir) dnd.onDragTarget(targetDir);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dnd.onDropOn(targetDir, e);
    },
  };
  const dropClasses = isDropTarget ? "bg-ink/[.1] outline outline-1 -outline-offset-1 outline-ink/30" : "";

  if (node.isDirectory) {
    return (
      <div>
        {isRenaming ? (
          <div
            className="flex h-7 w-full items-center gap-1.5 px-2"
            style={{ paddingLeft: `${depth * 12 + 8}px` }}
          >
            <FolderIcon open={expanded} />
            <RenameInput node={node} onCommit={onRenameCommit} onCancel={onRenameCancel} />
          </div>
        ) : (
        <button
          onClick={() => setExpanded(!expanded)}
          onContextMenu={onContextMenu ? (e) => onContextMenu(e, node) : undefined}
          aria-expanded={expanded}
          className={`flex h-7 w-full items-center gap-1.5 rounded-control px-2 text-[13px] text-muted hover:bg-ink/[.05] hover:text-ink focus-visible:outline-offset-[-2px] ${dropClasses}`}
          style={{ paddingLeft: `${depth * 12 + 8}px` }}
          {...rowDnd}
        >
          <FolderIcon open={expanded} />
          <span className="truncate">{node.name}</span>
        </button>
        )}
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
              renamingPath={renamingPath}
              onRenameCommit={onRenameCommit}
              onRenameCancel={onRenameCancel}
              dnd={dnd}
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
      {...rowDnd}
    >
      {isRenaming ? (
        <div className="flex h-full min-w-0 flex-1 items-center gap-1.5">
          <FileIcon isMain={isMain} />
          <RenameInput node={node} onCommit={onRenameCommit} onCancel={onRenameCancel} />
        </div>
      ) : (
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
      )}
      {isModified && (
        <span
          className="ml-1 shrink-0 font-mono text-[13px] leading-none text-warning"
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
  onMoveFile,
  onDuplicateFile,
  onUploadFiles,
}: Props) {
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const dragSource = useRef<string | null>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const uploadDir = useRef("");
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

  const handleRenameCommit = (path: string, name: string) => {
    setRenamingPath(null);
    const trimmed = name.trim();
    if (!onMoveFile || !trimmed || trimmed.includes("/")) return;
    const dir = parentDir(path);
    const to = dir ? `${dir}/${trimmed}` : trimmed;
    if (to !== path) onMoveFile(path, to);
  };

  const openUploadPicker = (dir: string) => {
    uploadDir.current = dir;
    uploadInput.current?.click();
  };

  const handleDropOn = (dir: string, e: React.DragEvent) => {
    setDropTarget(null);
    const src = dragSource.current ?? e.dataTransfer.getData(DRAG_TYPE);
    dragSource.current = null;
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length > 0 && onUploadFiles) {
      onUploadFiles(dir, dropped);
    } else if (src && onMoveFile) {
      const to = moveTarget(src, dir);
      if (to) onMoveFile(src, to);
    }
  };

  const dnd: DndProps = {
    canMove: !!onMoveFile,
    canUpload: !!onUploadFiles,
    dropTarget,
    dragSource,
    onDragTarget: setDropTarget,
    onDropOn: handleDropOn,
  };

  const canEdit = !!(onMoveFile || onDuplicateFile || onUploadFiles || onCreateFile || onDeleteFile || onSetMainFile || onDownloadFile || onResetFile || onDoubleClickFile);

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
        ...(onMoveFile
          ? [
              {
                label: "Rename",
                onClick: () => setRenamingPath(contextMenu.node.path),
              },
            ]
          : []),
        ...(onDuplicateFile && !contextMenu.node.isDirectory
          ? [
              {
                label: "Duplicate",
                onClick: () => onDuplicateFile(contextMenu.node.path),
              },
            ]
          : []),
        ...(onUploadFiles && contextMenu.node.isDirectory
          ? [
              {
                label: "Upload here",
                onClick: () => openUploadPicker(contextMenu.node.path),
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
        {(onCreateFile || onUploadFiles) && (
          <div className="flex gap-0.5">
            {onUploadFiles && (
              <button
                onClick={() => openUploadPicker("")}
                className="h-8 rounded-control px-2 text-[13px] text-muted hover:bg-ink/[.06] hover:text-ink pointer-coarse:h-11"
                title="Upload files"
              >
                Upload
              </button>
            )}
            {onCreateFile && (<>
            <button
              onClick={() =>
                setShowInput(showInput === "folder" ? false : "folder")
              }
              aria-label="New folder"
              aria-pressed={showInput === "folder"}
              className={`${iconButtonClasses()} ${showInput === "folder" ? "bg-ink/[.08] text-ink" : ""}`}
              title="New folder"
            >
              <NewFolderIcon />
            </button>
            <button
              onClick={() => setShowInput(showInput === "file" ? false : "file")}
              aria-label="New file"
              aria-pressed={showInput === "file"}
              className={`${iconButtonClasses()} ${showInput === "file" ? "bg-ink/[.08] text-ink" : ""}`}
              title="New file"
            >
              <NewFileIcon />
            </button>
            </>)}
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

      {onUploadFiles && (
        <input
          ref={uploadInput}
          type="file"
          multiple
          hidden
          aria-label="Upload files"
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (picked.length > 0) onUploadFiles(uploadDir.current, picked);
          }}
        />
      )}

      <div
        className={`flex-1 overflow-auto p-1 ${dropTarget === "" ? "bg-ink/[.04]" : ""}`}
        onDragOver={(e) => {
          const okMove = dnd.canMove && dragSource.current !== null;
          if (!okMove && !(dnd.canUpload && hasFiles(e))) return;
          e.preventDefault();
          if (dropTarget !== "") setDropTarget("");
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          handleDropOn("", e);
        }}
      >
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
            renamingPath={renamingPath}
            onRenameCommit={handleRenameCommit}
            onRenameCancel={() => setRenamingPath(null)}
            dnd={dnd}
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
