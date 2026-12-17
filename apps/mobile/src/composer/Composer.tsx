import { composerActivity, conversationAccountRemoved, conversationPlaceholder, type ClientState, type ConversationClaudeAccounts } from "@openorc/client";
import { placeOf, type FileScope, type ThreadSummary } from "@openorc/protocol";
import { useImperativeHandle, useState, type Ref } from "react";
import { Pressable, View, type LayoutChangeEvent } from "react-native";
import { FootFade } from "../ui/ScrollFade";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useDictation } from "../dictation/phone-dictation";
import { useDictatedSend } from "../dictation/use-composer-dictation";
import { ConversationTabs } from "../home/ConversationTabs";
import { useSplit } from "../layout";
import { Queue, Square } from "../generated/icons";
import { SessionRecovery } from "../thread/SessionRecovery";
import { cn } from "../ui/cn";
import { Measure } from "../ui/pane";
import { Text } from "../ui/Text";
import { ComposerPlane } from "./ComposerPlane";
import { SendButton } from "./SendButton";
import { useComposerNotes } from "./composer-notes";
import { HandoffCard } from "./HandoffCard";
import type { DraftReply, DraftTag } from "./note-draft";
import { ThreadQueue } from "./ThreadQueue";
import { useComposer, type ComposerInput } from "./use-composer";

type Settings = ReturnType<ClientState["useConversationSettings"]>;

/** What the thread around the composer asks of it: Reply on a note tags its author, and answers that note; Quote on selected words puts the passage over the draft. */
export interface ComposerHandle {
  tag: (person: DraftTag, reply?: DraftReply) => void;
  quote: (text: string) => void;
}

export interface ComposerProps extends Omit<ComposerInput, "threadId" | "notes"> {
  thread: ThreadSummary;
  settings: Settings;
  generatingImage: boolean;
  onLayout: (event: LayoutChangeEvent) => void;
  /**
   * The Orcling whose own conversation this is, texted as a person is: its name in the field whether or not it works, one
   * send that joins its turn (or waits for it where the agent cannot take a message mid-turn), and its model and mode
   * left to it.
   */
  to?: string;
  handle?: Ref<ComposerHandle>;
  /** The Mac's Claude accounts, once listed, for a conversation whose next message goes to Claude there. */
  claudeAccounts?: ConversationClaudeAccounts;
}

/** What holds the composer back, in words: a failure in red, else why its send is dimmed. */
function ComposerNotice({ failure, dim }: { failure: string | null | undefined; dim: string | null | undefined }) {
  if (failure) {
    return (
      <Text accessibilityRole="alert" className="px-1 text-sm text-bad">
        {failure}
      </Text>
    );
  }
  return dim ? (
    <Text accessibilityRole="alert" className="px-1 text-sm text-ink-4">
      {dim}
    </Text>
  ) : null;
}

function promptPlaceholder(to: string | undefined, phone: boolean, input: Pick<ComposerInput, "working" | "canSteer">, settings: Settings, thread: ThreadSummary) {
  if (to) return `Message ${to}`;
  if (phone && !input.working) return "Message OpenOrc";
  return conversationPlaceholder({ firstTaskRun: false, working: input.working, canSteer: input.canSteer, agent: settings.choice?.agent ?? thread.agent });
}

/** Whose skills the composer offers. Claude's are read as the conversation's account, so not before that account is known, nor once it was removed. */
function skillScope(thread: ThreadSummary, settings: Settings, claudeAccounts: ConversationClaudeAccounts | undefined): FileScope | null {
  const accountless = settings.choice?.agent === "claude" && !placeOf(thread).elsewhere && (!claudeAccounts || conversationAccountRemoved(thread, claudeAccounts.listed));
  return accountless ? null : { kind: "thread", id: thread.id };
}

function SecondaryActions({ composer, companion, threadId }: { composer: ReturnType<typeof useComposer>; companion: boolean; threadId: string }) {
  const { controls } = composer;
  const dictating = useDictation((state) => state.take?.owner === threadId);
  return (
    <>
      {controls.stop ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Stop"
          disabled={composer.stopping}
          onPress={composer.stop}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 4 }}
          className="h-control-sm w-7 items-center justify-center rounded-full active:bg-surface-2"
        >
          <Square size={14} className="text-ink-4" />
        </Pressable>
      ) : null}
      {controls.queue && !companion && !dictating ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Queue"
          disabled={!controls.canSend}
          onPress={composer.queue}
          hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
          className="h-control-sm w-7 items-center justify-center rounded-full active:bg-surface-2"
        >
          <Queue size={16} className={cn("text-ink-2", !controls.canSend && "text-ink-4")} />
        </Pressable>
      ) : null}
    </>
  );
}

/**
 * The thread's composer, pinned above the keyboard: queued messages above it, then one r20 plane with the prompt and a
 * bar of attach, model and mode on the left, and activity, Queue, Stop and the send pill on the right. What a send does
 * (into the turn, after it, the warm process or a new one) is the desktop's send tree.
 */
export function Composer({ thread, settings, generatingImage, onLayout, to, handle, claudeAccounts, ...input }: ComposerProps) {
  const insets = useSafeAreaInsets();
  const phone = !useSplit();
  const notes = useComposerNotes(thread);
  const composer = useComposer({ ...input, threadId: thread.id, notes });
  const send = useDictatedSend(thread.id, composer.primary);
  const { primary, primaryEnabled } = composer.controls;
  useImperativeHandle(handle, () => ({ tag: composer.tag, quote: composer.quote }), [composer.tag, composer.quote]);
  const [typing, setTyping] = useState(false);
  const activity = composerActivity({ stopping: composer.stopping, submitting: composer.sending, generatingImage });
  const failure = composer.error ?? settings.error?.message ?? settings.permissionError;
  const restingPhone = phone && !typing;
  return (
    <KeyboardStickyView offset={{ closed: 0, opened: insets.bottom }}>
      <View onLayout={onLayout} className={cn("pt-2", !restingPhone && "bg-bg")} style={{ paddingBottom: insets.bottom + 8 }}>
        {restingPhone ? <FootFade /> : null}
        <Measure className={cn("gap-2", restingPhone ? "px-6" : "px-3")}>
          <ThreadQueue thread={thread} queued={composer.queued} arriving={composer.queueing} canSteer={input.canSteer} typing={typing} onSent={input.onSent} />
          {typing || input.working ? null : <SessionRecovery thread={thread} request={input.request} disabled={input.disabledReason !== null} onSent={input.onSent} />}
          <HandoffCard thread={thread} draft={composer.draft.text} onTag={composer.stage} />
          <ComposerNotice failure={failure} dim={composer.dimReason} />
          <ComposerPlane
            surface={phone ? "phone" : "plane"}
            canStop={primary === "stop"}
            activity={activity}
            primaryAction={<SendButton state={primary} disabled={!primaryEnabled} onPress={primary === "stop" ? composer.primary : send} onDimPress={composer.explainDim} />}
            composerId={thread.id}
            skillScope={skillScope(thread, settings, claudeAccounts)}
            settings={settings}
            draft={composer.draft}
            uploading={composer.uploading}
            onEditingChange={setTyping}
            placeholder={promptPlaceholder(to, phone, input, settings, thread)}
            onText={composer.setText}
            onRemoveImage={composer.removeImage}
            onAttach={composer.chooseImages}
            attachDimmed={composer.attachDimmed}
            chips={!to}
            tagging={notes && { threadId: notes.threadId, viewerId: notes.viewerId, onPick: composer.pickTag }}
            quoting={{ onNote: composer.noteQuote, onRemove: composer.removeQuote }}
          >
            <SecondaryActions composer={composer} companion={Boolean(to)} threadId={thread.id} />
          </ComposerPlane>
        </Measure>
        {restingPhone ? (
          <View className="mt-1">
            <ConversationTabs companion={Boolean(to)} />
          </View>
        ) : null}
      </View>
    </KeyboardStickyView>
  );
}
