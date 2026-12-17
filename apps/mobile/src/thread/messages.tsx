import { attachmentName, noticeFrom, quoteRuns, type NoticeFrom } from "@openorc/client";
import { hostedFileReference } from "@openorc/protocol";
import { router } from "expo-router";
import { memo, useContext, useMemo } from "react";
import { Pressable, View } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { outbox, OutboxKey } from "../composer/outbox";
import { FileText, WorkMessage } from "../generated/icons";
import { cn } from "../ui/cn";
import { Text } from "../ui/Text";
import { attachmentRef, CloudImageTile, ImageTile, isImagePath } from "./images";
import { client } from "../client";
import { runBlock, useRunRead } from "../run-read";
import { useOpen } from "./disclosure";
import { openProof } from "./open-sheet";
import { messagePieces } from "./markdown-chunks";
import { HeldWords } from "./held-words";
import { Markdown } from "./Markdown";
import { toneLineHeight } from "./markdown-style";
import { Passage } from "./quoting";
import { replySegments } from "./reply-images";
import { More } from "./sheet-parts";
import type { ReplyProof } from "./reply-proof";
import type { MessageBlock, PieceSource } from "./rows";
import { TranscriptPressable } from "./TranscriptPressable";
import { useOtherAuthor } from "./thread-authors";

/** An image a person attached: one of the Mac's, or one a cloud thread's message carries, read from OpenOrc Cloud. */
function AttachedImage({ path }: { path: string }) {
  if (hostedFileReference(path)) return <CloudImageTile path={path} label="Attached image" compact />;
  return <ImageTile asset={attachmentRef(path)} label="Attached image" compact />;
}

/** A message's passages and the words about them, each trimmed of the blank lines that part them: the bubble spaces them itself. */
const promptRuns = (text: string) => quoteRuns(text).flatMap((run) => (run.text.trim() ? [{ ...run, text: run.text.replace(/^\n+|\n+$/g, "") }] : []));

/**
 * What a person wrote: an r18 plane bubble on the right, at most 88% wide, its images above it, the passages it quotes
 * set apart behind a hairline. In a cloud thread a
 * teammate's words carry their first name over the bubble; the reader's own carry none. One this phone could not send
 * says so under it, with Retry and Edit.
 */
export const Prompt = memo(function Prompt({ block }: { block: MessageBlock }) {
  const attachments = block.attachments ?? [];
  const author = useOtherAuthor(block.id);
  return (
    <View className="items-end gap-2 self-end" style={{ maxWidth: "88%" }}>
      {author ? <Text className="-mb-1 pr-1 text-xs text-ink-4">{author}</Text> : null}
      {attachments.length ? (
        <View className="flex-row flex-wrap justify-end gap-2">
          {attachments.map((path) =>
            isImagePath(path) ? (
              <AttachedImage key={path} path={path} />
            ) : (
              <View key={path} className="h-control-row max-w-56 flex-row items-center gap-2 rounded-lg bg-surface-2 px-3">
                <FileText size={16} className="text-ink-4" />
                <Text numberOfLines={1} className="flex-shrink">
                  {attachmentName(path)}
                </Text>
              </View>
            ),
          )}
        </View>
      ) : null}
      {block.text ? (
        <View className="gap-1.5 rounded-2xl bg-bubble px-4 py-3">
          {promptRuns(block.text).map((run, index) =>
            run.quote ? (
              // A passage after the first stands a little off the words before it, which are about the one above.
              <View key={index} className={cn(index > 0 && "mt-1")}>
                <Passage>
                  <Text prose selectable className="text-md text-ink-2">
                    {run.text}
                  </Text>
                </Passage>
              </View>
            ) : (
              <Text key={index} prose selectable className="text-md text-bubble-ink">
                {run.text}
              </Text>
            ),
          )}
        </View>
      ) : null}
      {block.failed !== undefined ? <NotSent id={block.id} reason={block.failed} /> : null}
    </View>
  );
});

/**
 * Under a message this phone could not send: Retry sends it again as it was, Edit takes it back into the composer. A
 * tap on the words says why it did not go.
 */
function NotSent({ id, reason }: { id: string; reason: string }) {
  const thread = useContext(OutboxKey);
  const [why, setWhy] = useOpen(`not-sent:${id}`, false);
  if (!thread) return null;
  return (
    <View className="items-end gap-1 pr-1">
      <View className="flex-row items-center gap-4">
        <Pressable accessibilityRole="button" accessibilityHint={reason} onPress={() => setWhy(!why)} hitSlop={8} className="active:opacity-60">
          <Text className="text-sm text-bad">Message not sent</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => outbox.retry(thread, id)} hitSlop={8} className="active:opacity-60">
          <Text className="text-sm text-ink-2">Retry</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => outbox.edit(thread, id)} hitSlop={8} className="active:opacity-60">
          <Text className="text-sm text-ink-2">Edit</Text>
        </Pressable>
      </View>
      {why ? <Text className="text-sm text-ink-4">{reason}</Text> : null}
    </View>
  );
}

/**
 * Words in the thread that are not the person's and not the agent's. Another thread's or an Orcling's read as a
 * message: who it is from, then what it said. OpenOrc's own (a hand-off, a task's result) read by their first line, the
 * rest (a task's whole report) folded behind a faint Show details.
 */
export const Notice = memo(function Notice({ block }: { block: MessageBlock }) {
  const from = useMemo(() => noticeFrom(block.text), [block.text]);
  return (
    <View className="flex-row items-start gap-2.5 rounded-xl bg-plane-fill px-3.5 py-3">
      <View className="mt-0.5">
        <WorkMessage size={16} className="text-ink-4" />
      </View>
      <View className="min-w-0 flex-1 gap-1">{from ? <Received id={block.id} from={from} /> : <Told id={block.id} text={block.text} />}</View>
    </View>
  );
});

function Told({ id, text }: { id: string; text: string }) {
  const [open, setOpen] = useOpen(`notice:${id}`, false);
  const [head, ...rest] = text.split("\n");
  const details = rest.join("\n").trim();
  return (
    <>
      <Text prose className="leading-5.5 text-ink-2">
        {head}
      </Text>
      {details && open ? (
        <Text prose className="leading-5.5 text-ink-3">
          {details}
        </Text>
      ) : null}
      {details ? <More label={open ? "Hide details" : "Show details"} up={open} expanded={open} onPress={() => setOpen(!open)} className="-my-2.5" /> : null}
    </>
  );
}

/** How many lines of a message from another thread show before it folds, as the desktop's. */
const NOTICE_LINES = 5;

/** A message from another thread: short ones whole, long ones by their first lines until asked for. */
function Received({ id, from }: { id: string; from: NoticeFrom }) {
  return (
    <>
      <Sender name={from.name} lead={from.lead} threadId={from.threadId} />
      <HeldWords id={`notice:${id}`} lines={NOTICE_LINES} lineHeight={toneLineHeight("note")} on="plane-fill" more="Show all">
        <Markdown text={from.text} streaming={false} tone="note" />
      </HeldWords>
    </>
  );
}

/** Who wrote it. A thread's name opens that thread; an Orcling's chat is not a thread to open. */
function Sender({ lead, name, threadId }: { lead: string; name: string; threadId: string | null }) {
  const words = (
    <Text prose className="text-ink-3">
      {lead} <Text className="text-ink">{name}</Text>
    </Text>
  );
  if (!threadId) return words;
  return (
    // Its touch room reaches over the card's top and the gap below as padding, so the line keeps its own height and a
    // head that wraps grows rather than running into the words under it.
    <TranscriptPressable accessibilityRole="button" onPress={() => router.push({ pathname: "/thread/[id]", params: { id: threadId } })} className="-my-3 self-start py-3 active:opacity-60">
      {words}
    </TranscriptPressable>
  );
}

const pulse = {
  animationName: { from: { opacity: 1 }, to: { opacity: 0.3 } },
  animationDuration: "1.4s",
  animationIterationCount: "infinite",
  animationDirection: "alternate",
  animationTimingFunction: "ease-out",
} as const;

/** Waiting on the first words: a small ink pulse leads the line. */
function Pending() {
  const still = useReducedMotion();
  return (
    <View accessibilityRole="progressbar" accessibilityLabel="Writing response" className="min-h-5.5 flex-row items-center gap-2">
      <Animated.View className="size-2 rounded-full bg-ink" style={still ? undefined : pulse} />
      <Text className="text-ink-3">Writing response</Text>
    </View>
  );
}

/**
 * A piece's words. While it streams they are read from the run as they arrive, so a streamed word re-renders this
 * piece alone; once it is done it takes its text from the row and stops listening.
 */
function usePieceText({ runId, blockId, index }: PieceSource, text: string, streaming: boolean): string {
  return useRunRead(
    client.runs,
    (runs) => {
      if (!streaming) return text;
      const block = runBlock(runs, runId, blockId);
      return block?.kind === "message" ? (messagePieces(block)[index] ?? "") : text;
    },
    streaming,
  );
}

/**
 * A piece of the agent's answer as prose: unboxed Markdown in ink, the last piece streaming in place while the turn
 * writes it. The piece keeps one native view from its first word on, so finishing changes only how it draws.
 */
export const Reply = memo(function Reply({ text, streaming, source, proofs }: { text: string; streaming: boolean; source: PieceSource; proofs: ReplyProof[] }) {
  const words = usePieceText(source, text, streaming);
  const segments = useMemo(() => replySegments(words), [words]);
  const pills = useMemo(() => (proofs.length ? { list: proofs, open: (proof: ReplyProof) => openProof(proof, source.runId) } : undefined), [proofs, source.runId]);
  if (streaming && !words) return <Pending />;
  if (!segments.some((segment) => segment.kind === "image")) return <Markdown text={words} streaming={streaming} proofs={pills} />;
  // The gap is a paragraph's own margin, so an image sits in the reply's rhythm.
  return (
    <View className="gap-3.5">
      {segments.map((segment, index) =>
        segment.kind === "text" ? (
          <Markdown key={index} text={segment.text} streaming={streaming && index === segments.length - 1} proofs={pills} />
        ) : (
          <ReplyImage key={index} path={segment.path} alt={segment.alt} source={source} streaming={streaming} />
        ),
      )}
    </View>
  );
});

/**
 * An image the reply shows from a file on the Mac, fetched once the message is complete: the Mac serves it only to
 * the message that names it.
 */
function ReplyImage({ path, alt, source, streaming }: { path: string; alt: string; source: PieceSource; streaming: boolean }) {
  const label = alt || path.split(/[\\/]/).pop() || "Image";
  if (streaming) return <View className="w-full rounded-xl bg-surface-2" style={{ aspectRatio: 16 / 9 }} />;
  return <ImageTile asset={{ kind: "reply-image", runId: source.runId, messageId: source.blockId, path }} label={label} />;
}
