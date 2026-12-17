import type { ThreadCollaboration } from "@openorc/protocol";
import { describe, expect, it } from "vitest";
import {
  acceptsLiveInput,
  conversationActivity,
  conversationCanSteer,
  conversationPlaceholder,
  conversationSendDisabledReason,
  conversationSteerReason,
  heardTranscript,
} from "./conversation-presentation.js";
import { emptyRun, type Block } from "./transcript.js";

describe("sending during a turn", () => {
  it("queues when the agent isn't known to take input mid-turn and says why", () => {
    expect(conversationCanSteer({ live: true, sameAgent: true, agent: undefined, compacting: false, settingsPending: false })).toBe(false);
    expect(conversationSteerReason({ canSteer: false, compacting: false, settingsPending: false, sameAgent: true, agent: undefined })).toBe(
      "This agent reads new messages after its turn. It will be queued.",
    );
  });

  it("sends live to Codex, Claude and OpenCode", () => {
    expect([acceptsLiveInput("codex"), acceptsLiveInput("claude"), acceptsLiveInput("opencode"), acceptsLiveInput(undefined)]).toEqual([true, true, true, false]);
    expect(conversationCanSteer({ live: true, sameAgent: true, agent: "opencode", compacting: false, settingsPending: false })).toBe(true);
    expect(conversationCanSteer({ live: true, sameAgent: true, agent: "claude", compacting: false, settingsPending: false })).toBe(true);
    expect(conversationSteerReason({ canSteer: true, compacting: false, settingsPending: false, sameAgent: true, agent: "claude" })).toBeNull();
  });
});

it("lets the composer send once its settings and history are in, and holds it for a place out of reach first", () => {
  const ready = { permissionReady: true, historyLoading: false, historyFailed: false, hasModel: true };
  expect(conversationSendDisabledReason(ready)).toBeNull();
  const away = { owner: { brain: "hosted" as const, reach: "offline" as const, heardAt: 1 } };
  expect(conversationSendDisabledReason({ ...ready, thread: away })).toBe("OpenOrc Cloud can't be reached.");
  expect(conversationSendDisabledReason({ ...ready, permissionReady: false, thread: away })).toBe("OpenOrc Cloud can't be reached.");
});

describe("a conversation whose Claude account was removed", () => {
  const ready = { permissionReady: true, historyLoading: false, historyFailed: false, hasModel: true, agent: "claude" as const };
  const listed = [{ id: "claude-cli" }, { id: "personal" }];
  const removed = { claudeAccountId: "work", orclingId: null };

  it("can't go on with Claude while accounts are kept separate, Orcling or not", () => {
    for (const thread of [removed, { ...removed, orclingId: "ada" }])
      expect(conversationSendDisabledReason({ ...ready, thread, claudeAccounts: { listed, separate: true } })).toBe("This conversation's Claude account was removed, so Claude can't continue it.");
  });

  it("goes on once another account is chosen when accounts aren't kept separate: the conversation's own, or its Orcling's", () => {
    expect(conversationSendDisabledReason({ ...ready, thread: removed, claudeAccounts: { listed, separate: false } })).toBe(
      "This conversation's Claude account was removed. Choose another account to continue.",
    );
    expect(conversationSendDisabledReason({ ...ready, thread: { ...removed, orclingId: "ada" }, claudeAccounts: { listed, separate: false } })).toBe(
      "This Orcling's Claude account was removed. Choose another account for it to continue.",
    );
  });

  it("says nothing while its account is listed, before the list is in, for another agent, or on OpenOrc Cloud", () => {
    const separate = { listed, separate: true };
    expect(conversationSendDisabledReason({ ...ready, thread: { claudeAccountId: "personal" }, claudeAccounts: separate })).toBeNull();
    expect(conversationSendDisabledReason({ ...ready, thread: { claudeAccountId: null }, claudeAccounts: separate })).toBeNull();
    expect(conversationSendDisabledReason({ ...ready, thread: removed })).toBeNull();
    expect(conversationSendDisabledReason({ ...ready, agent: "codex", thread: removed, claudeAccounts: separate })).toBeNull();
    const cloud = { ...removed, owner: { brain: "hosted" as const, reach: "live" as const, heardAt: 1 } };
    expect(conversationSendDisabledReason({ ...ready, thread: cloud, claudeAccounts: separate })).toBeNull();
  });
});

it("puts first task direction before active-turn placeholder states", () => {
  expect(conversationPlaceholder({ firstTaskRun: true, working: true, canSteer: true, agent: undefined })).toBe("Add direction, or send to start this task…");
  expect(conversationPlaceholder({ firstTaskRun: false, working: true, canSteer: false, agent: undefined })).toBe("Queue a message for when it finishes…");
  expect(conversationPlaceholder({ firstTaskRun: false, working: false, canSteer: false, agent: "claude" })).toBe("Message Claude…");
  expect(conversationPlaceholder({ firstTaskRun: false, working: true, canSteer: false, waiting: true, agent: "claude" })).toBe("Queue a message for after your answer…");
});

describe("conversationActivity", () => {
  const run = { id: "r", agent: "codex", model: null, endedAt: null } as unknown as NonNullable<Parameters<typeof conversationActivity>[0]["activeRun"]>;
  const live = (blocks: Block[]) => ({ ...emptyRun("r"), live: true, blocks });
  const replying: Block = { id: "m", kind: "message", role: "assistant", text: "Hi", streaming: true };
  const making: Block = { id: "img", kind: "activity", label: "Image", status: "running", text: "", activityKind: "image_generation" };

  it("takes a thread's own word for whether it is busy", () => {
    expect(conversationActivity({ thread: { activity: "running" }, activeRun: run, liveTranscript: live([]), compacting: false })).toEqual({ live: true, working: true, generatingImage: false });
    expect(conversationActivity({ thread: { activity: "idle" }, activeRun: run, liveTranscript: live([replying]), compacting: false }).working).toBe(false);
  });

  it("counts a thread waiting on an answer as busy only while its turn is open", () => {
    expect(conversationActivity({ thread: { activity: "waiting" }, activeRun: run, liveTranscript: live([]), compacting: false }).working).toBe(true);
    expect(conversationActivity({ thread: { activity: "waiting" }, activeRun: { ...run, endedAt: 5 }, liveTranscript: live([]), compacting: false }).working).toBe(false);
  });

  it("calls nothing live in a thread whose place can't be reached, and shows its last turn as heard", () => {
    const offline = { activity: "idle" as const, owner: { brain: "hosted" as const, reach: "offline" as const, heardAt: 1 } };
    expect(conversationActivity({ thread: offline, activeRun: run, liveTranscript: live([replying]), compacting: false })).toMatchObject({ live: false, working: false });
    expect(heardTranscript({ ...live([replying]), turnOpen: true }, offline)).toMatchObject({ live: false, turnOpen: false });
    expect(heardTranscript({ ...live([replying]), turnOpen: true }, { owner: { ...offline.owner, reach: "live" } })).toMatchObject({ live: true, turnOpen: true });
  });

  it("leaves a message the server holds paused to the pile, and draws it in its place once it runs", () => {
    const paused: Block = { id: "user-00000000-0000-4000-8000-000000000001", kind: "message", role: "user", text: "Use the short date format", streaming: false };
    const asked: Block = { id: "user-00000000-0000-4000-8000-000000000002", kind: "message", role: "user", text: "Add the export", streaming: false };
    const queue = (isPaused: boolean) => [
      { messageId: "00000000-0000-4000-8000-000000000001", author: null, paused: isPaused, canEdit: true, canRemove: true, canStart: true, task: null, pause: null },
    ];
    const thread = (isPaused: boolean) => ({ owner: { brain: "hosted" as const, reach: "live" as const, heardAt: 1, collaboration: { queue: queue(isPaused) } as unknown as ThreadCollaboration } });
    expect(heardTranscript(live([asked, paused, replying]), thread(true)).blocks.map((block) => block.id)).toEqual([asked.id, replying.id]);
    expect(heardTranscript(live([asked, paused, replying]), thread(false)).blocks.map((block) => block.id)).toEqual([asked.id, paused.id, replying.id]);
  });

  it("never calls a run live once it ended, even when its transcript missed the end", () => {
    expect(conversationActivity({ thread: { activity: "idle" }, activeRun: { ...run, endedAt: 5 }, liveTranscript: live([]), compacting: false }).live).toBe(false);
  });

  it("counts an image being made and a compaction as busy, and a task's conversation while its reply streams", () => {
    expect(conversationActivity({ thread: { activity: "idle" }, activeRun: run, liveTranscript: live([making]), compacting: false })).toMatchObject({ working: true, generatingImage: true });
    expect(conversationActivity({ thread: { activity: "idle" }, activeRun: run, liveTranscript: live([]), compacting: true }).working).toBe(true);
    expect(conversationActivity({ thread: null, activeRun: run, liveTranscript: live([replying]), compacting: false }).working).toBe(true);
    expect(conversationActivity({ thread: null, activeRun: undefined, liveTranscript: live([replying]), compacting: false })).toMatchObject({ live: false, working: false });
  });
});
