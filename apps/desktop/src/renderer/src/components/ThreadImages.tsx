import { cloneElement, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import {
  CodeBlock,
  CodeBlockCopyButton,
  CodeBlockDownloadButton,
  defaultRehypePlugins,
  defaultUrlTransform,
  type Components,
  type CustomRenderer,
  type CustomRendererProps,
  type ExtraProps,
  type StreamdownProps,
  type UrlTransform,
} from "streamdown";
import { ChevronRight, Image, FolderOpen, Play, X, ZoomIn, ZoomOut } from "./icons";
import { WorkingMark } from "./StateMark";
import { cn } from "../lib/cn";
import { useScrollEdges } from "../lib/use-scroll-edges";
import { imageSource, isImagePath, localPath } from "../../../shared/image-paths";
import { fileReference } from "../../../shared/file-reference";
import { useLayout, type FileSelection } from "../lib/layout";
import { citationLinks, imageGenerationWords, imagePrompt, imageViewWords, type Block } from "@openorc/client";
import { canvasLink, COMMIT_ID, parseCanvasLink, type CanvasLink } from "@openorc/protocol";
import { openCanvasLink } from "../lib/canvas/links";
import { useRpc } from "../lib/client";
import { Button } from "./ui";
import { RichText } from "./RichText";
import { codePathLinks } from "../lib/code-path-links";
import { rehypeMentionNames } from "../lib/mention-names";
import { CoversPreview } from "../lib/browser-preview";
import { runScriptInTerminal, useRunsScripts, useTerminalRefusal } from "../lib/terminal-requests";
import { FilePathMenu } from "./FilePathMenu";
import { ImageDownload } from "./ImageDownload";

/** The thread whose commits a reply's ids name: in its folder on this Mac, or in the cloud. */
export type CommitScope = { threadId: string; hosted: boolean };

type ImageSelection = { src: string; label: string; path: string | null; download?: (() => Promise<unknown>) | undefined; onInvalidated?: ((close: () => void) => () => void) | undefined };
const MediaContext = createContext<{
  basePath?: string;
  fileScope?: FileSelection["scope"];
  fileLinks?: "open" | "cite";
  commits?: CommitScope | undefined;
  mentionNames?: ReadonlyMap<string, string> | undefined;
  openImage: (image: ImageSelection) => void;
}>({
  openImage: () => {},
});

export const useThreadMentionNames = () => useContext(MediaContext).mentionNames;
/** The workspace path and image viewer, for images drawn outside Markdown like the task editor's. */
export const useThreadMedia = () => useContext(MediaContext);

/** Where a transcript's files are: the folder its links resolve in and the scope its file panel reads, or elsewhere. */
export interface MediaScope {
  basePath?: string;
  fileScope?: FileSelection["scope"];
  /** "cite" when the files live elsewhere: links to them read as references. */
  fileLinks?: "open" | "cite";
  /** Set where a commit's id in a reply can open that commit. */
  commits?: CommitScope | undefined;
}

export function ThreadMedia({
  children,
  basePath,
  scopeKey,
  fileScope,
  fileLinks = "open",
  commits,
  mentionNames: ownNames,
}: MediaScope & {
  children: ReactNode;
  scopeKey: string;
  mentionNames?: ReadonlyMap<string, string> | undefined;
}) {
  const inherited = useContext(MediaContext);
  const mentionNames = ownNames ?? inherited.mentionNames;
  const [selected, select] = useState<ImageSelection | null>(null);
  useEffect(() => select(null), [scopeKey]);
  useEffect(() => selected?.onInvalidated?.(() => select(null)), [selected]);
  const opener = useRef<HTMLElement | null>(null);
  const openImage = useCallback((image: ImageSelection) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    select(image);
  }, []);
  // Callers pass the scope as a fresh literal; keying on its fields keeps every image and link below from re-rendering.
  const scopeKind = fileScope?.kind;
  const scopeId = fileScope?.id;
  const scopeDirectory = fileScope?.kind === "project" ? fileScope.workingDirectory : undefined;
  const commitThread = commits?.threadId;
  const commitsHosted = commits?.hosted === true;
  const context = useMemo(() => {
    let scope: FileSelection["scope"] | undefined;
    if (scopeKind && scopeId !== undefined) scope = scopeKind === "project" ? { kind: scopeKind, id: scopeId, workingDirectory: scopeDirectory } : { kind: scopeKind, id: scopeId };
    const commitScope = commitThread === undefined ? undefined : { threadId: commitThread, hosted: commitsHosted };
    return { basePath, openImage, fileScope: scope, fileLinks, commits: commitScope, mentionNames };
  }, [basePath, openImage, scopeKind, scopeId, scopeDirectory, fileLinks, commitThread, commitsHosted, mentionNames]);
  return (
    <MediaContext.Provider value={context}>
      {children}
      <ImageViewerDialog image={selected} onClose={() => select(null)} finalFocus={opener} />
    </MediaContext.Provider>
  );
}

/** A picture at full size over the window, with zoom and the way to its file. Escape or a click outside closes it. */
export function ImageViewerDialog({ image, onClose, finalFocus }: { image: ImageSelection | null; onClose: () => void; finalFocus?: RefObject<HTMLElement | null> }) {
  return (
    <BaseDialog.Root
      open={image !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <BaseDialog.Portal>
        <CoversPreview />
        <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-black/60" />
        <BaseDialog.Popup aria-label="Image viewer" finalFocus={finalFocus} className="image-viewer">
          {image ? <ImageViewer key={image.src} image={image} /> : null}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

function ImageViewer({ image }: { image: ImageSelection }) {
  const [zoom, setZoom] = useState<number | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const zoomBy = (step: number) => setZoom((value) => Math.min(4, Math.max(0.25, (value ?? 1) + step)));
  const zoomed = zoom !== null && size ? { width: size.width * zoom, height: size.height * zoom } : undefined;
  return (
    <>
      <header className="image-viewer-head">
        <BaseDialog.Title className="min-w-0 truncate text-base">{image.label}</BaseDialog.Title>
        <BaseDialog.Description className="mr-auto shrink-0 whitespace-nowrap text-xs text-ink-3">
          {size && !image.download ? `${size.width} × ${size.height}` : "Image preview"}
        </BaseDialog.Description>
        <BaseDialog.Close aria-label="Close image viewer" className="shrink-0 rounded-full p-1.5 text-ink-3 hover:bg-surface-2 hover:text-ink">
          <X size={18} />
        </BaseDialog.Close>
      </header>
      <div className="image-viewer-canvas" tabIndex={0} aria-label="Image canvas">
        {failed ? (
          <div role="status" className="grid gap-2 px-6 py-10 text-center text-sm text-ink-3">
            <Image size={32} className="mx-auto" />
            <p>Image unavailable</p>
            <p>{image.path ? "The file may have moved, been deleted, or exceeded 32 MB." : "The image data could not be displayed."}</p>
          </div>
        ) : (
          <img
            src={image.src}
            alt={image.label}
            onError={() => setFailed(true)}
            onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
            className="image-viewer-picture"
            data-fit={zoomed ? undefined : ""}
            style={zoomed}
          />
        )}
      </div>
      <footer className="image-viewer-foot">
        <div className="image-viewer-zoom" role="group" aria-label="Zoom">
          <Button variant="ghost" aria-label="Zoom out" disabled={failed || zoom === 0.25} onClick={() => zoomBy(-0.25)}>
            <ZoomOut size={16} />
          </Button>
          <Button variant="ghost" aria-label="Actual size" onClick={() => setZoom(1)}>
            {zoom === null ? "100%" : `${Math.round(zoom * 100)}%`}
          </Button>
          <Button variant="ghost" aria-label="Zoom in" disabled={failed || zoom === 4} onClick={() => zoomBy(0.25)}>
            <ZoomIn size={16} />
          </Button>
          <Button variant="ghost" onClick={() => setZoom(null)}>
            Fit
          </Button>
          <ImageFileAction image={image} />
        </div>
        {image.path ? (
          <p className="max-w-full truncate text-xs text-ink-3" data-tip={image.path}>
            {image.path}
          </p>
        ) : null}
      </footer>
    </>
  );
}

function ImageFileAction({ image }: { image: ImageSelection }) {
  if (image.download) return <ImageDownload name={image.label} download={image.download} />;
  if (!image.path) return null;
  return (
    <Button variant="ghost" aria-label="Show image in folder" onClick={() => window.openorc.revealFile(image.path!)}>
      <FolderOpen size={16} />
    </Button>
  );
}

export function ThreadImage({
  src = "",
  objectUrl,
  alt = "Image",
  compact = false,
  named = true,
  download,
  onInvalidated,
  onError,
}: {
  src?: string;
  /** A picture this window already holds, such as a cloud file's authorized preview; never a path or an agent's link. */
  objectUrl?: string | undefined;
  alt?: string;
  compact?: boolean;
  /** Its name under it. One whose row already names it, or whose name is a machine's, shows the picture alone. */
  named?: boolean;
  download?: ImageSelection["download"];
  onInvalidated?: ImageSelection["onInvalidated"];
  onError?: (() => void) | undefined;
}) {
  const { basePath, openImage } = useContext(MediaContext);
  const [failed, setFailed] = useState(false);
  const source = objectUrl ?? imageSource(src, basePath);
  const path = localPath(src, basePath);
  const label = alt || path?.split(/[\\/]/).pop() || "Image";
  if (!source) return <span className="text-sm text-ink-3">Image preview unavailable</span>;
  // A thumbnail that could not load keeps a thumbnail's size, named, so a row of them stays a row.
  const missing = compact ? (
    <span data-tip="Image unavailable" className="flex h-24 w-40 flex-col items-center justify-center gap-1.5 px-3 text-xs text-ink-3">
      <Image size={16} />
      <span className="max-w-full truncate">{label}</span>
    </span>
  ) : (
    <span className="flex items-center gap-2 px-4 py-6 text-sm text-ink-3">
      <Image size={18} />
      Image unavailable · {label}
    </span>
  );
  return (
    <button
      type="button"
      aria-label={`View image: ${label}`}
      onClick={() => openImage({ src: source, label, path, download, onInvalidated })}
      className={cn(
        "my-2 block max-w-full overflow-hidden rounded-xl bg-surface-2 text-left hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        // A picture with no name under it keeps an edge over it, so a light screenshot still reads as a picture on a light piece.
        (compact || !named) && "relative after:pointer-events-none after:absolute after:inset-0 after:rounded-xl after:ring-1 after:ring-line after:ring-inset",
      )}
    >
      {failed ? (
        missing
      ) : (
        <img
          src={source}
          alt={label}
          loading="lazy"
          onError={() => {
            setFailed(true);
            onError?.();
          }}
          className={compact ? "h-24 max-w-56 object-cover" : "block max-h-80 max-w-full object-contain"}
        />
      )}
      {/* The name keeps to the picture's width rather than widening the card past it. */}
      {named && !compact && !failed ? (
        <span className="flex w-0 min-w-full items-center gap-2 px-3 py-2 text-xs text-ink-3">
          <Image size={12} />
          <span className="truncate">{label}</span>
          <span className="ml-auto shrink-0">View image</span>
        </span>
      ) : null}
    </button>
  );
}

/** A link to a canvas or a layer on it, in a reply or a message: it opens the canvas beside the thread, framed on the layer. */
export function CanvasLinkAnchor({ link, className, children }: { link: CanvasLink; className?: string | undefined; children: ReactNode }) {
  const { fileScope } = useContext(MediaContext);
  const threadId = fileScope?.kind === "thread" ? fileScope.id : undefined;
  return (
    <a
      href={canvasLink(link.canvasId, link.layerId)}
      className={className}
      data-tip="Open on the canvas"
      onClick={(event) => {
        event.preventDefault();
        openCanvasLink(link, threadId);
      }}
    >
      {children}
    </a>
  );
}

/** A link in a reply: one to a canvas opens it beside the thread, and any other is a ThreadLink. */
function ReplyLink({ href, children }: { href: string; children: ReactNode }) {
  const canvas = parseCanvasLink(href);
  if (canvas) return <CanvasLinkAnchor link={canvas}>{children}</CanvasLinkAnchor>;
  return <ThreadLink href={href}>{children}</ThreadLink>;
}

export function ThreadLink({ href = "", className, children }: ComponentProps<"a">) {
  const { basePath, openImage, fileScope } = useContext(MediaContext);
  const reference = fileReference(href, basePath);
  const path = reference?.path ?? null;
  const source = imageSource(href, basePath);
  const external = /^https?:\/\//i.test(href);
  const onClick = () => {
    if (source) openImage({ src: source, label: path?.split(/[\\/]/).pop() || "Image", path });
    else if (reference && fileScope) useLayout.getState().openFile({ ...reference, scope: fileScope });
    else if (path) window.openorc.revealFile(path);
  };
  const link = (
    <a
      href={href || undefined}
      className={className}
      target={external ? "_blank" : undefined}
      rel={external ? "noopener noreferrer" : undefined}
      onClick={(event) => {
        if (external) return;
        event.preventDefault();
        onClick();
      }}
      data-tip={path && !source ? `${fileScope ? "View code" : "Show in folder"}: ${path}${reference?.line ? `:${reference.line}` : ""}` : href}
    />
  );
  if (!path || external) return cloneElement(link, undefined, children);
  // Only a way of opening that differs from showing the file's folder is its own row in the menu.
  const opens = (source && "View image") || (fileScope && "View code");
  const view = opens ? { label: opens, open: onClick } : undefined;
  return (
    <FilePathMenu render={link} path={path} line={reference?.line} basePath={basePath} view={view}>
      {children}
    </FilePathMenu>
  );
}

/** The commit an id names in the thread: read from its folder on this Mac, or found among a cloud thread's own commits. */
function useNamedCommit({ threadId, hosted }: CommitScope, id: string): { sha: string; subject: string; url: string | null } | null {
  // An id that names no commit is not an error to try again.
  const local = useRpc("git.threadCommit", { threadId, sha: id }, { enabled: !hosted, retry: false });
  const cloud = useRpc("hosted.review.commits", { threadId }, { enabled: hosted, retry: false });
  if (hosted) {
    const commit = cloud.data?.commits.find((entry) => entry.sha.startsWith(id));
    return commit ? { sha: commit.sha, subject: commit.subject, url: null } : null;
  }
  return local.data ? { sha: local.data.commit.sha, subject: local.data.commit.subject, url: local.data.url } : null;
}

/** A commit's id as the way to the commit: its page on GitHub once origin has it, else the commit in the thread's Commits. */
function CommitLink({ scope, id, children }: { scope: CommitScope; id: string; children: ReactNode }) {
  const commit = useNamedCommit(scope, id);
  if (!commit) return children;
  if (commit.url) return <ThreadLink href={commit.url}>{children}</ThreadLink>;
  return (
    <a
      href={`#${commit.sha}`}
      data-tip={`View commit: ${commit.subject}`}
      onClick={(event) => {
        event.preventDefault();
        useLayout.getState().openCommit(scope.threadId, commit.sha);
      }}
    >
      {children}
    </a>
  );
}

/** Inline code as the renderer draws it. Where it is a commit's id and the thread holds that commit, it opens the commit. */
function ThreadCode({ node: _node, className, children, ...props }: ComponentProps<"code"> & ExtraProps) {
  const { commits } = useContext(MediaContext);
  const code = (
    <code className={cn("rounded bg-muted px-1.5 py-0.5 font-mono text-sm", className)} data-streamdown="inline-code" {...props}>
      {children}
    </code>
  );
  const id = typeof children === "string" && COMMIT_ID.test(children) ? children : null;
  return commits && id ? (
    <CommitLink scope={commits} id={id}>
      {code}
    </CommitLink>
  ) : (
    code
  );
}

export const threadMarkdownComponents: Components = {
  inlineCode: ThreadCode,
  a: (props) => <ReplyLink href={typeof props.href === "string" ? props.href : ""}>{props.children as ReactNode}</ReplyLink>,
  img: (props) => <ThreadImage key={String(props.src)} src={typeof props.src === "string" ? props.src : ""} alt={typeof props.alt === "string" ? props.alt : "Image"} />,
};
export const threadUrlTransform: UrlTransform = (url, key, node) => (localPath(url) || imageSource(url) || parseCanvasLink(url) ? url : defaultUrlTransform(url, key, node));

/** A caller's own marks in the text: steps that run on the cleaned tree, and the components that draw what they add. */
export interface TextMarks {
  steps: NonNullable<StreamdownProps["rehypePlugins"]>;
  components: Components;
}

/** Resolve relative citations in the workspace before Markdown's URL sanitizer runs. */
/** The shells whose blocks can run, and the file each downloads as. */
const shellFiles: Record<string, string> = { bash: "sh", sh: "sh", shell: "sh", zsh: "zsh" };

/**
 * A shell block: the code block every language gets, and Run where the conversation has a terminal on this Mac whose
 * shell reads such a block. Run opens that terminal, in the conversation's folder, and hands the block to a shell of
 * its own language as a script. A terminal that did not take it says why beside Run, and runs nothing later.
 */
function ShellBlock({ code, language, isIncomplete }: CustomRendererProps) {
  const { fileScope, commits } = useContext(MediaContext);
  const runs = useRunsScripts();
  const terminal = runs && fileScope && fileScope.kind !== "project" && !commits?.hosted ? fileScope : null;
  const refusal = useTerminalRefusal(terminal, code);
  const saveAs = `Download as .${shellFiles[language] ?? "sh"}`;
  return (
    <CodeBlock code={code} language={language} isIncomplete={isIncomplete} lineNumbers={false}>
      {refusal ? (
        <span role="status" className="truncate">
          {refusal}
        </span>
      ) : null}
      {terminal ? (
        <button type="button" className="p-1" data-tip="Run in terminal" aria-label="Run in terminal" disabled={isIncomplete} onClick={() => runScriptInTerminal(terminal, code, language)}>
          <Play size={14} />
        </button>
      ) : null}
      <CodeBlockDownloadButton code={code} language={language} title={undefined} data-tip={saveAs} aria-label={saveAs} />
      <CodeBlockCopyButton title={undefined} data-tip="Copy" />
    </CodeBlock>
  );
}

const threadRenderers: CustomRenderer[] = [{ language: Object.keys(shellFiles), component: ShellBlock }];

export function ThreadRichText({
  codePaths = false,
  marks,
  ...props
}: StreamdownProps & {
  marks?: TextMarks | undefined;
  /**
   * Inline code that names a file links to it. Only an agent's own words ask: it writes paths from the folder it works
   * in, while a document's or a fetched page's are from somewhere else, such as the repository's root for a file under
   * docs/, or another project altogether.
   */
  codePaths?: boolean;
}) {
  const { basePath, fileScope, fileLinks, mentionNames } = useContext(MediaContext);
  // A path in inline code is a link only where a link can open it: in the Files tool, or in the folder it is in.
  const pathLinks = Boolean(codePaths) && fileLinks !== "cite" && Boolean(fileScope || basePath);
  const rehypePlugins = useMemo<NonNullable<StreamdownProps["rehypePlugins"]>>(() => {
    const plugins: NonNullable<StreamdownProps["rehypePlugins"]> = [
      defaultRehypePlugins.raw!,
      ...(pathLinks ? [codePathLinks] : []),
      [localFileLinks, { basePath, cite: fileLinks === "cite" }],
      ...cleanSteps,
    ];
    // Streamdown keys its parser cache by serialized plugin options. A Map
    // serializes as {}, which would reuse names from another conversation.
    if (mentionNames?.size) plugins.push([rehypeMentionNames, { names: [...mentionNames] }]);
    if (marks) plugins.push(...marks.steps);
    return plugins;
  }, [basePath, fileLinks, mentionNames, pathLinks, marks]);
  const components = useMemo(() => (marks ? { ...threadMarkdownComponents, ...marks.components } : threadMarkdownComponents), [marks]);
  const text = typeof props.children === "string" ? citationLinks(props.children) : props.children;
  return (
    <RichText {...props} components={components} rehypePlugins={rehypePlugins} urlTransform={threadUrlTransform} renderers={threadRenderers}>
      {text}
    </RichText>
  );
}

type MarkdownNode = { tagName?: string; properties?: Record<string, unknown>; children?: MarkdownNode[] };
type MarkdownStep = NonNullable<StreamdownProps["rehypePlugins"]>[number];

/**
 * Streamdown's sanitizer keeps links on the web and to mail only. It keeps links to canvases too: an agent points the
 * person at a layer with one, and ThreadLink opens it.
 */
function keepingCanvasLinks(step: MarkdownStep): MarkdownStep {
  if (!Array.isArray(step)) return step;
  const [sanitize, schema] = step as [unknown, { protocols?: Record<string, readonly string[] | undefined> }];
  return [sanitize, { ...schema, protocols: { ...schema.protocols, href: [...(schema.protocols?.["href"] ?? []), "openorc"] } }] as MarkdownStep;
}

/** Streamdown's own steps after it reads raw HTML, local and canvas links kept. */
const cleanSteps: MarkdownStep[] = Object.entries(defaultRehypePlugins)
  .filter(([name]) => name !== "raw")
  .map(([name, step]) => (name === "sanitize" ? keepingCanvasLinks(step) : step));

function localLinkAttribute(tagName: string | undefined): "href" | "src" | null {
  if (tagName === "a") return "href";
  if (tagName === "img") return "src";
  return null;
}

/** A link to a file this Mac cannot open: its words, the path on hover. */
function cite(node: MarkdownNode, url: string): void {
  node.tagName = "span";
  node.properties = { title: url };
}

/** A local link's URL as a path under the workspace, so the sanitizer keeps it. */
function resolveLink(node: MarkdownNode, key: "href" | "src", url: string, basePath: string | undefined): void {
  const reference = key === "href" ? fileReference(url, basePath) : null;
  if (reference && node.properties && (basePath || /^file:/i.test(url) || reference.line)) {
    node.properties[key] = reference.path.split("/").map(encodeURIComponent).join("/") + (reference.line ? `#L${reference.line}${reference.endLine ? `-L${reference.endLine}` : ""}` : "");
  } else if (basePath || /^file:/i.test(url)) {
    const path = localPath(url, basePath);
    if (path && node.properties) node.properties[key] = path.split("/").map(encodeURIComponent).join("/");
  }
}

/**
 * Normalize local file URLs before the standard sanitizer removes file: links. With `cite`, the files live elsewhere:
 * a link to one reads as its words, the path on hover, as the phone shows it.
 */
function localFileLinks(options?: { basePath?: string; cite?: boolean }) {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      const key = localLinkAttribute(node.tagName);
      const url = key ? node.properties?.[key] : undefined;
      if (key && typeof url === "string") {
        if (options?.cite && key === "href" && localPath(url, ".")) cite(node, url);
        else resolveLink(node, key, url, options?.basePath);
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
export const threadRehypePlugins: StreamdownProps["rehypePlugins"] = [defaultRehypePlugins.raw!, localFileLinks, ...cleanSteps];

export function ImageViewRow({ block }: { block: Extract<Block, { kind: "activity" }> }) {
  const [open, setOpen] = useState(true);
  const detail = block.detail as { path?: unknown } | undefined;
  const path = typeof detail?.path === "string" ? detail.path : "";
  const filename = path.split(/[\\/]/).pop();
  const label = imageViewWords(block.status);
  return (
    <section aria-label="Image viewing">
      <button type="button" data-state={block.status} aria-expanded={open} onClick={() => setOpen((value) => !value)} className={cn("tool-row group", block.status === "error" && "text-bad")}>
        <Image size={16} className="shrink-0" />
        <span className="shrink-0">{label}</span>
        {filename ? (
          <span className="tool-row-object" data-tip={path}>
            {filename}
          </span>
        ) : null}
        {block.status === "running" ? <WorkingMark size={14} /> : null}
        <ChevronRight size={12} className={cn("tool-row-chevron", open && "rotate-90")} />
      </button>
      {open ? (
        <div className="ml-6 min-w-0">
          {path ? (
            <ThreadImage key={path} src={path} alt={filename || "Viewed image"} named={false} />
          ) : (
            <p className="my-2 text-sm text-ink-3">Image preview unavailable · No image path was recorded.</p>
          )}
          {path ? <p className="mb-2 break-all text-xs text-ink-3">{path}</p> : null}
          {block.status === "error" && block.text && block.text !== path ? <p className="my-1 whitespace-pre-wrap break-words text-sm text-bad">{block.text}</p> : null}
        </div>
      ) : null}
    </section>
  );
}

export function ImageGenerationRow({ block }: { block: Extract<Block, { kind: "activity" }> }) {
  const detail = block.detail as { savedPath?: unknown } | undefined;
  const path = block.imagePath ?? (typeof detail?.savedPath === "string" ? detail.savedPath : null);
  const running = block.status === "running";
  const label = imageGenerationWords(block.status);
  const prompt = imagePrompt(block);
  // A long prompt scrolls in its room, fading at an edge with more past it, as every scroller does.
  const promptEdges = useScrollEdges("y");
  return (
    <section aria-label="Image generation">
      {running || block.status === "error" ? (
        <div data-state={block.status} role="status" className="flex min-h-7.5 items-center gap-2 text-sm text-ink-4">
          <span>{label}</span>
          {running ? <WorkingMark size={14} /> : null}
        </div>
      ) : null}
      {running ? (
        <div className="mt-2 grid h-40 w-64 max-w-full place-content-center gap-2 rounded-xl bg-surface-2 text-center text-xs text-ink-3">
          <Image size={28} className="mx-auto motion-safe:animate-pulse" />
          Creating your image…
        </div>
      ) : null}
      {block.status === "success" && path && isImagePath(path) ? <ThreadImage src={path} alt={path.split(/[\\/]/).pop()} named={false} /> : null}
      {block.status === "success" && !path ? <p className="mt-1 text-xs text-ink-3">Generation completed without a saved image preview.</p> : null}
      {block.status === "error" && block.text ? <p className="mt-1 text-sm text-bad whitespace-pre-wrap break-words">{block.text}</p> : null}
      {prompt ? (
        <details className="motion-disclosure group mt-1 text-sm text-ink-4">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 hover:text-ink-2 group-open:text-ink-2">
            Image prompt
            <ChevronRight size={12} className="work-chevron group-open:rotate-90" />
          </summary>
          <p {...promptEdges} className="scroll-edges mt-1 max-h-48 whitespace-pre-wrap break-words text-ink-3">
            {prompt}
          </p>
        </details>
      ) : null}
    </section>
  );
}
