import { Menu } from "@base-ui/react/menu";
import { useRef, useState, type FormEvent } from "react";
import { relativeTime } from "@openorc/client";
import { CANVAS_FILE_EXTENSION } from "@openorc/canvas";
import type { CanvasSummary } from "@openorc/protocol";
import { CoversPreview } from "../../lib/browser-preview";
import { useRpc, useRpcMutation } from "../../lib/client";
import { usePanelSessions } from "../../lib/panel-tabs";
import { floatingGround } from "../../lib/use-anchor-ground";
import { Canvas, MoreHorizontal } from "../icons";
import { menuItem, menuItemDanger, menuPopup, menuSeparator } from "../menu";
import { PanelBar, PanelNotice } from "../PanelBar";
import { Button, Dialog, Empty, IconButton, Input, TextButton } from "../ui";

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Saves a canvas to a file the person chooses, to send to someone. */
export function useExportCanvas() {
  const exported = useRpcMutation("canvas.export");
  return { run: (canvasId: string) => exported.mutate({ canvasId }), pending: exported.isPending, error: exported.error ? failure(exported.error) : null };
}

/** A canvas's name, typed over in place. Enter or leaving the field keeps it; Escape keeps the old one. */
function RenameField({ canvas, onDone }: { canvas: CanvasSummary; onDone: () => void }) {
  const rename = useRpcMutation("canvas.rename");
  const [name, setName] = useState(canvas.name);
  const save = (event?: FormEvent) => {
    event?.preventDefault();
    const next = name.trim();
    onDone();
    if (!next || next === canvas.name) return;
    rename.mutate({ canvasId: canvas.id, name: next }, { onSuccess: () => usePanelSessions.getState().renameCanvas(canvas.id, next) });
  };
  return (
    <form onSubmit={save} className="canvas-row-rename">
      <Input
        autoFocus
        aria-label="Canvas name"
        value={name}
        maxLength={200}
        onChange={(event) => setName(event.target.value)}
        onFocus={(event) => event.target.select()}
        onBlur={() => save()}
        onKeyDown={(event) => {
          if (event.key === "Escape") onDone();
        }}
      />
    </form>
  );
}

function RowMenu({ canvas, onRename, onExport, onDelete }: { canvas: CanvasSummary; onRename: () => void; onExport: () => void; onDelete: () => void }) {
  return (
    <Menu.Root>
      <Menu.Trigger render={<IconButton size="sm" aria-label={`More for ${canvas.name}`} className="canvas-row-more" />}>
        <MoreHorizontal size={15} />
      </Menu.Trigger>
      <Menu.Portal>
        <CoversPreview />
        <Menu.Positioner sideOffset={6} align="end" className="z-40" collisionPadding={8}>
          <Menu.Popup ref={floatingGround} className={menuPopup}>
            <Menu.Item className={menuItem} onClick={onRename}>
              Rename
            </Menu.Item>
            <Menu.Item className={menuItem} onClick={onExport}>
              Export…
            </Menu.Item>
            <Menu.Separator className={menuSeparator} />
            <Menu.Item className={menuItemDanger} onClick={onDelete}>
              Delete
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function DeleteDialog({ canvas, onClose }: { canvas: CanvasSummary | null; onClose: () => void }) {
  const remove = useRpcMutation("canvas.delete");
  return (
    <Dialog open={canvas !== null} onOpenChange={(open) => !open && onClose()} title="Delete canvas" width={420}>
      <p className="text-base text-ink-2">“{canvas?.name}” and everything on it are deleted for every thread of this project.</p>
      {remove.error ? <p className="mt-2 text-sm text-bad">{failure(remove.error)}</p> : null}
      <div className="mt-5 flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="danger" disabled={remove.isPending} onClick={() => canvas && remove.mutate({ canvasId: canvas.id }, { onSuccess: onClose })}>
          Delete
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * The project's canvases, newest edit first. Every thread of the project draws on the same ones. A canvas arrives from
 * someone as a file, which opens here as a copy of its own.
 */
export function CanvasList({ projectId, onOpen }: { projectId: string; onOpen: (canvas: CanvasSummary) => void }) {
  const list = useRpc("canvas.list", { projectId });
  const create = useRpcMutation("canvas.create");
  const imported = useRpcMutation("canvas.import");
  const exported = useExportCanvas();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<CanvasSummary | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement | null>(null);
  const importFile = async (file: File) => {
    setProblem(null);
    try {
      onOpen(await imported.mutateAsync({ projectId, fileName: file.name, content: await file.text() }));
    } catch (error) {
      setProblem(failure(error));
    }
  };
  const canvases = list.data ?? [];
  return (
    <div className="h-full min-h-0 flex flex-col">
      <PanelBar title="Canvases">
        <TextButton tone="muted" className="h-7 px-2 text-sm" disabled={imported.isPending} onClick={() => picker.current?.click()}>
          Import…
        </TextButton>
        <Button size="sm" variant="primary" disabled={create.isPending} onClick={() => create.mutate({ projectId }, { onSuccess: onOpen, onError: (error) => setProblem(failure(error)) })}>
          New canvas
        </Button>
      </PanelBar>
      <input
        ref={picker}
        type="file"
        accept={`.${CANVAS_FILE_EXTENSION}`}
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void importFile(file);
        }}
      />
      {problem || exported.error ? (
        <PanelNotice tone="bad" role="alert">
          {problem ?? exported.error}
        </PanelNotice>
      ) : null}
      {list.isError ? <PanelNotice tone="bad">{failure(list.error)}</PanelNotice> : null}
      {list.data && !canvases.length ? (
        <Empty title="No canvases yet" icon={<Canvas size={22} />}>
          Designs and diagrams you and your agents make for this project.
        </Empty>
      ) : (
        <div className="flex-1 min-h-0 overflow-auto px-2 pb-3">
          {canvases.map((canvas) =>
            renaming === canvas.id ? (
              <RenameField key={canvas.id} canvas={canvas} onDone={() => setRenaming(null)} />
            ) : (
              <div key={canvas.id} className="canvas-row">
                <button type="button" className="canvas-row-open" onClick={() => onOpen(canvas)}>
                  <Canvas size={16} className="shrink-0 text-ink-3" />
                  <span className="canvas-row-name">{canvas.name}</span>
                  <span className="canvas-row-time">{relativeTime(canvas.updatedAt)}</span>
                </button>
                <RowMenu canvas={canvas} onRename={() => setRenaming(canvas.id)} onExport={() => exported.run(canvas.id)} onDelete={() => setDeleting(canvas)} />
              </div>
            ),
          )}
        </div>
      )}
      <DeleteDialog canvas={deleting} onClose={() => setDeleting(null)} />
    </div>
  );
}
