import { useRef } from "react";
import { diagramTones } from "@openorc/canvas";
import type { CanvasConnectorRoute, CanvasNode, CanvasOp } from "@openorc/protocol";
import { edit, removeSelection } from "../../lib/canvas/commands";
import { addImages } from "../../lib/canvas/clipboard";
import { useCanvasView, useViewState, type CanvasTool, type CanvasView } from "../../lib/canvas/view";
import { FontPicker } from "./FontPicker";
import { useNode } from "./NodeView";
import { addSelectionToMessage, selectionLinks } from "../../lib/canvas/share";
import { useCopy } from "../../lib/use-copy";
import { ArrowUpRight, Check, Circle, Hash, Image, Link2, Pointer, Quote, Square, Text, Trash2 } from "../icons";
import { IconButton, Segmented, Tooltip } from "../ui";

const tools: { tool: CanvasTool; label: string; icon: typeof Pointer }[] = [
  { tool: "select", label: "Select", icon: Pointer },
  { tool: "frame", label: "Frame", icon: Hash },
  { tool: "rectangle", label: "Rectangle", icon: Square },
  { tool: "ellipse", label: "Ellipse", icon: Circle },
  { tool: "text", label: "Text", icon: Text },
  { tool: "connector", label: "Connector", icon: ArrowUpRight },
];

/** The drawing tools, floating at the foot of the canvas, and a way to add images from this computer. */
export function ToolRail({ onProblem }: { onProblem: (message: string | null) => void }) {
  const view = useCanvasView();
  const current = useViewState(view, (state) => state.tool);
  const picker = useRef<HTMLInputElement | null>(null);
  const addFiles = async (files: File[]) => {
    const visible = view.visibleRect();
    onProblem(await addImages(view, files, { x: Math.round(visible.x + visible.width / 2 - 160), y: Math.round(visible.y + visible.height / 2 - 120) }));
  };
  return (
    <div className="canvas-rail" role="toolbar" aria-label="Canvas tools">
      {tools.map(({ tool, label, icon: Icon }) => (
        <Tooltip key={tool} label={label} side="top">
          <IconButton aria-label={label} aria-pressed={current === tool} onClick={() => view.setTool(tool)}>
            <Icon size={16} />
          </IconButton>
        </Tooltip>
      ))}
      <Tooltip label="Image" side="top">
        <IconButton aria-label="Image" onClick={() => picker.current?.click()}>
          <Image size={16} />
        </IconButton>
      </Tooltip>
      <input
        ref={picker}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          if (files.length) void addFiles(files);
        }}
      />
    </div>
  );
}

type Tone = keyof typeof diagramTones;

/** Colors a box: its fill, edge and words together, so text stays readable on it. */
function toneOps(ids: readonly string[], tone: Tone): CanvasOp[] {
  const look = diagramTones[tone];
  return ids.map((id) => ({ op: "patch", id, patch: { style: { background: look.fill, border: `1px solid ${look.border}`, color: look.text } } }));
}

const routes: { value: CanvasConnectorRoute; label: string }[] = [
  { value: "elbow", label: "Elbow" },
  { value: "straight", label: "Straight" },
  { value: "curve", label: "Curve" },
];

function ConnectorControls({ node }: { node: CanvasNode }) {
  const view = useCanvasView();
  const connector = node.connector!;
  const dashed = node.style["strokeDasharray"] !== undefined;
  return (
    <>
      <Segmented size="sm" label="Line" value={connector.route} options={routes} onChange={(route) => edit(view, [{ op: "patch", id: node.id, patch: { connector: { ...connector, route } } }])} />
      <Segmented
        size="sm"
        label="Stroke"
        value={dashed ? "dashed" : "solid"}
        options={[
          { value: "solid", label: "Solid" },
          { value: "dashed", label: "Dashed" },
        ]}
        onChange={(stroke) => edit(view, [{ op: "patch", id: node.id, patch: { style: { strokeDasharray: stroke === "dashed" ? "6 5" : null } } }])}
      />
    </>
  );
}

const toneNames: Record<Tone, string> = { neutral: "White", blue: "Blue", green: "Green", amber: "Yellow", red: "Red", purple: "Purple" };

function ToneSwatches({ ids }: { ids: readonly string[] }) {
  const view = useCanvasView();
  return (
    <div className="canvas-tones" role="group" aria-label="Color">
      {(Object.keys(diagramTones) as Tone[]).map((tone) => (
        <Tooltip key={tone} label={toneNames[tone]} side="bottom">
          <button
            type="button"
            aria-label={toneNames[tone]}
            className="canvas-tone"
            style={{ background: diagramTones[tone].fill, borderColor: diagramTones[tone].border }}
            onClick={() => edit(view, toneOps(ids, tone))}
          />
        </Tooltip>
      ))}
    </div>
  );
}

/** Copies links to the selection's layers, which open them on the canvas from any thread's message. */
function CopyLinkButton({ view }: { view: CanvasView }) {
  const [state, copy] = useCopy(selectionLinks(view));
  const label = state === "copied" ? "Link copied" : "Copy link";
  return (
    <Tooltip label={label} side="bottom">
      <IconButton aria-label={label} size="sm" onClick={copy}>
        {state === "copied" ? <Check size={15} /> : <Link2 size={15} />}
      </IconButton>
    </Tooltip>
  );
}

/**
 * What can be done with the selection, floating at the head of the canvas: its typeface and color, a connector's line,
 * adding it to the thread's message so the agent knows what is meant, a link to it, and removing it.
 */
export function SelectionBar({ threadId }: { threadId: string | null }) {
  const view = useCanvasView();
  const selection = useViewState(view, (state) => state.selection);
  const quiet = useViewState(view, (state) => state.dragging || state.editing !== null || state.draft !== null);
  const first = useNode(view.store, selection[0] ?? "");
  if (!selection.length || quiet || !first) return null;
  const connector = selection.length === 1 && first.connector ? first : null;
  const boxes = selection.filter((id) => {
    const type = view.store.get(id)?.type;
    return type === "frame" || type === "text";
  });
  return (
    <div className="canvas-selection-bar" role="toolbar" aria-label="Selection">
      {connector ? <ConnectorControls node={connector} /> : null}
      {!connector && boxes.length === selection.length ? (
        <>
          <FontPicker ids={boxes} />
          <ToneSwatches ids={boxes} />
        </>
      ) : null}
      {threadId ? (
        <Tooltip label="Add to message" side="bottom">
          <IconButton aria-label="Add to message" size="sm" onClick={() => addSelectionToMessage(view, threadId)}>
            <Quote size={15} />
          </IconButton>
        </Tooltip>
      ) : null}
      <CopyLinkButton view={view} />
      <Tooltip label="Delete" side="bottom">
        <IconButton aria-label="Delete" size="sm" onClick={() => removeSelection(view)}>
          <Trash2 size={15} />
        </IconButton>
      </Tooltip>
    </div>
  );
}
