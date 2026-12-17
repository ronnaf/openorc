import type { ComputerEngineCall, ComputerEngineReply } from "@openorc/protocol";
import { expect, it } from "vitest";
import { ComputerWork } from "./work.js";

type Answer = (call: ComputerEngineCall) => ComputerEngineReply | undefined;

const ok = (data: unknown): ComputerEngineReply => ({ ok: true, data });
const refused = (code: string, extra: object = {}): ComputerEngineReply => ({ ok: false, error: { code, message: code, disposition: { delivery: "not_delivered" }, ...extra } });

/** A window with a field and a button; `value` is what the field holds at each read. */
function notes(value: () => string, snapshot: () => string) {
  return () =>
    ok({
      snapshot_id: snapshot(),
      window: { id: "w-1", title: "Draft" },
      tree: {
        role: "window",
        name: "Draft",
        children: [
          { role: "textfield", name: "Body", value: value(), ref_id: `@${snapshot()}:e1` },
          { role: "button", name: "Send", ref_id: `@${snapshot()}:e2` },
        ],
      },
    });
}

/** An engine that answers from `answers`, first match first, and remembers every call. */
function engine(...answers: Answer[]) {
  const calls: ComputerEngineCall[] = [];
  const work = new ComputerWork(async (call) => {
    calls.push(call);
    for (const answer of answers) {
      const reply = answer(call);
      if (reply) return reply;
    }
    return refused("UNEXPECTED");
  });
  return { work, calls, tools: () => calls.map((call) => `${call.tool}${call.real ? " real" : ""}`) };
}

it("acts on a short ref from a look and reports what changed in the window", async () => {
  let value = "";
  let reads = 0;
  const { work, calls } = engine(
    (call) =>
      call.tool === "snapshot"
        ? notes(
            () => value,
            () => `s${++reads}`,
          )()
        : undefined,
    (call) => {
      if (call.tool !== "type") return undefined;
      value = String(call.args["text"]);
      return ok({ disposition: { delivery: "delivered_verified" }, post_state: { value } });
    },
  );
  expect((await work.run({ action: "look", app: "Notes" })).text).toBe('Notes "Draft" (w-1):\nwindow "Draft"\n  [a1] textfield "Body"\n  [a2] button "Send"');
  const done = await work.run({ action: "do", steps: [{ step: "type", ref: "a1", text: "Hello" }], expect: "hello" });
  expect(calls.find((call) => call.tool === "type")?.args).toEqual({ ref_id: "@s1:e1", text: "Hello" });
  expect(done.text).toBe(
    ['1. type "Hello" into a1: done, value now "Hello"', 'Expected "hello": seen.', "", 'Changed in Notes "Draft":', '+ [b1] textfield "Body" = "Hello"', '- textfield "Body"'].join("\n"),
  );
  expect((await work.run({ action: "do", steps: [{ step: "click", ref: "b2" }] })).text).toContain('Nothing changed in Notes "Draft".');
});

/** A window of buttons, read whole or cut short after the first `limit` of them. */
function buttons(names: () => string[], limit: () => number) {
  let reads = 0;
  return (call: ComputerEngineCall) => {
    if (call.tool !== "snapshot") return undefined;
    const id = `s${++reads}`;
    const shown = names().slice(0, limit());
    const children = shown.map((name, index) => ({ role: "button", name, ref_id: `@${id}:e${index + 1}` }));
    return ok({ snapshot_id: id, complete: shown.length === names().length, window: { id: "w-1", title: "Draft" }, tree: { role: "window", name: "Draft", children } });
  };
}
const clicked: Answer = (call) => (call.tool === "click" ? ok({ disposition: { delivery: "delivered_unverified" } }) : undefined);
const CUT_SHORT = "This was cut short. Look under one part for the rest.";

it("shows the part read now, never a comparison, when the read after the steps was cut short", async () => {
  let names = ["B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8"];
  let limit = Infinity;
  const { work } = engine(
    buttons(
      () => names,
      () => limit,
    ),
    clicked,
  );
  await work.run({ action: "look", app: "Notes" });
  names = ["New", ...names];
  limit = 8;
  const added = await work.run({ action: "do", steps: [{ step: "click", ref: "a1" }] });
  expect(added.text).toContain(`Notes "Draft" now:\nwindow "Draft"\n  [b1] button "New"`);
  expect(added.text).not.toContain("- button");
  expect(added.text).toContain(`\n\n${CUT_SHORT}`);
  const same = await work.run({ action: "do", steps: [{ step: "click", ref: "b1" }] });
  expect(same.text).not.toContain("Nothing changed");
  expect(same.text).toContain(`Notes "Draft" now:`);
  expect(same.text).toContain(`\n\n${CUT_SHORT}`);
});

it("shows the whole window, not its unread end as added, after a read cut short", async () => {
  let limit = 4;
  const { work } = engine(
    buttons(
      () => ["B1", "B2", "B3", "B4", "B5", "B6"],
      () => limit,
    ),
    clicked,
  );
  expect((await work.run({ action: "look", app: "Notes" })).text).toContain(CUT_SHORT);
  limit = Infinity;
  const done = await work.run({ action: "do", steps: [{ step: "click", ref: "a1" }] });
  expect(done.text).toContain(`Notes "Draft" now:`);
  expect(done.text).toContain(`[b6] button "B6"`);
  expect(done.text).not.toContain("+ ");
  expect(done.text).not.toContain(CUT_SHORT);
});

it("keeps the report on the window the steps changed when a later step fails elsewhere", async () => {
  let value = "";
  const { work, calls } = engine(
    (call) =>
      call.tool === "snapshot" && call.args["app"] === "Notes"
        ? notes(
            () => value,
            () => "s1",
          )()
        : undefined,
    (call) => {
      if (call.tool !== "type") return undefined;
      value = String(call.args["text"]);
      return ok({ disposition: { delivery: "delivered_verified" }, post_state: { value } });
    },
  );
  await work.run({ action: "look", app: "Notes" });
  const done = await work.run({
    action: "do",
    steps: [
      { step: "type", ref: "a1", text: "Hello" },
      { step: "open", app: "Mial" },
    ],
  });
  expect(calls.at(-1)).toMatchObject({ tool: "snapshot", args: { app: "Notes" } });
  expect(done.text).toContain('+ [a1] textfield "Body" = "Hello"');
});

it("tells apart two long values that are cut to the same line, and looks for expected text in names and values only", async () => {
  const long = "Lorem ipsum dolor sit amet. ".repeat(10);
  let value = long;
  const { work } = engine(
    (call) =>
      call.tool === "snapshot"
        ? notes(
            () => value,
            () => "s1",
          )()
        : undefined,
    (call) => {
      if (call.tool === "find") return ok({ count: 0 });
      if (call.tool !== "type") return undefined;
      value = `${long}More.`;
      return ok({ disposition: { delivery: "delivered_verified" } });
    },
  );
  await work.run({ action: "look", app: "Notes" });
  const done = await work.run({ action: "do", steps: [{ step: "type", ref: "a1", text: "More." }], expect: "more." });
  expect(done.text).toContain('Expected "more.": seen.');
  expect(done.text).toContain('Changed in Notes "Draft":');
  const kind = await work.run({ action: "do", steps: [{ step: "type", ref: "a1", text: "More." }], expect: "button" });
  expect(kind.text).toContain('Expected "button": not seen within 3 seconds.');
}, 10_000);

it("takes the first window of an app that has several, and names the others", async () => {
  const { work, calls } = engine((call) => {
    if (call.tool !== "snapshot") return undefined;
    if (!call.args["window_id"])
      return refused("AMBIGUOUS_TARGET", {
        details: {
          candidates: [
            { id: "w-1", title: "Draft" },
            { id: "w-2", title: "Inbox" },
          ],
        },
      });
    return notes(
      () => "",
      () => "s1",
    )();
  });
  const look = await work.run({ action: "look", app: "Notes" });
  expect(calls.at(-1)?.args).toMatchObject({ app: "Notes", window_id: "w-1" });
  expect(look.text).toContain('Notes has 2 windows. The others: "Inbox" (w-2).');
});

it("stops at the first step that fails and tries a refused step once more with real input", async () => {
  const { work, tools } = engine(
    (call) =>
      call.tool === "snapshot"
        ? notes(
            () => "",
            () => "s1",
          )()
        : undefined,
    (call) => (call.tool === "click" && !call.real ? refused("POLICY_DENIED") : undefined),
    (call) => (call.tool === "click" ? ok({ disposition: { delivery: "delivered_verified" } }) : undefined),
    (call) => (call.tool === "set-value" ? refused("STALE_REF", { disposition: { delivery: "not_delivered" } }) : undefined),
  );
  await work.run({ action: "look", app: "Notes" });
  const done = await work.run({
    action: "do",
    steps: [
      { step: "click", ref: "a2" },
      { step: "set", ref: "a1", value: "x" },
      { step: "click", ref: "a2" },
    ],
    expect: "never checked",
  });
  expect(tools()).toEqual(["snapshot", "click", "click real", "set-value", "snapshot"]);
  expect(done.text).toContain("1. click a2: done (used the real pointer and keyboard)");
  expect(done.text).toContain('2. set a1 to "x": failed: STALE_REF. That control changed or is gone. Look again and use a new ref.\nThe 1 later steps did not run.');
  expect(done.text).not.toContain("Expected");
  expect(done.isError).toBe(true);
});

it("refuses a ref no look gave without calling the engine", async () => {
  const { work, calls } = engine();
  expect((await work.run({ action: "do", steps: [{ step: "click", ref: "q7" }] })).text).toBe("1. click q7: failed: No look gave the ref q7. Look at the app again and use a ref from that result.");
  expect(calls).toEqual([]);
});

it("finds a menu command however its dots are written, and brings the app forward when it reads as switched off", async () => {
  let front = false;
  const { work, tools, calls } = engine(
    (call) =>
      call.tool === "find"
        ? ok({
            snapshot_id: "m1",
            total_matches: 2,
            matches: [
              { ref_id: "@m1:e1", role: "menuitem", name: "Save As…", path: ["menu", "menuitem:File", "menu:File"], states: [] },
              { ref_id: "@m1:e2", role: "menuitem", name: "Save…", path: ["menu", "menuitem:File", "menu:File"], states: front ? [] : ["disabled"] },
            ],
          })
        : undefined,
    (call) => {
      if (call.tool !== "launch") return undefined;
      front = true;
      return ok({});
    },
    (call) => (call.tool === "click" ? ok({ disposition: { delivery: "delivered_verified" } }) : undefined),
    (call) =>
      call.tool === "snapshot"
        ? notes(
            () => "",
            () => "s1",
          )()
        : undefined,
  );
  const done = await work.run({ action: "do", steps: [{ step: "menu", app: "Notes", path: ["file", "Save..."] }] });
  expect(tools()).toEqual(["find", "launch real", "find", "click", "snapshot"]);
  expect(calls.find((call) => call.tool === "click")?.args).toEqual({ ref_id: "@m1:e2" });
  expect(done.text).toContain("1. menu file > Save... in Notes: done (used the real pointer and keyboard)");
  expect((await work.run({ action: "do", steps: [{ step: "menu", app: "Notes", path: ["Edit", "Save"] }] })).text).toContain("Notes has no menu command Edit > Save.");
});

it("waits for expected text that shows a moment after the steps", async () => {
  let reads = 0;
  const { work, tools } = engine(
    (call) =>
      call.tool === "snapshot"
        ? notes(
            () => (reads++ ? "Sent" : ""),
            () => `s${reads}`,
          )()
        : undefined,
    (call) => (call.tool === "press" ? ok({ disposition: { delivery: "delivered_unverified" } }) : undefined),
    (call) => (call.tool === "find" ? ok({ count: 1 }) : undefined),
  );
  const done = await work.run({ action: "do", steps: [{ step: "press", keys: "cmd+return", app: "Notes" }], expect: "Sent" });
  expect(tools()).toEqual(["press", "snapshot", "find", "snapshot"]);
  expect(done.text).toContain('1. press cmd+return in Notes: sent, not confirmed\nExpected "Sent": seen.');
  expect(done.text).toContain('[b1] textfield "Body" = "Sent"');
});

it("reports on the window a call names when its steps name none", async () => {
  const { work, calls } = engine(
    (call) =>
      call.tool === "snapshot"
        ? notes(
            () => "",
            () => "s1",
          )()
        : undefined,
    (call) => (call.tool === "mouse-click" ? ok({ disposition: { delivery: "delivered_unverified" } }) : undefined),
  );
  const done = await work.run({ action: "do", app: "Notes", window: "w-1", steps: [{ step: "point", x: 10, y: 20 }] });
  expect(calls.at(-1)).toMatchObject({ tool: "snapshot", args: { app: "Notes", window_id: "w-1" } });
  expect(done.text).toContain('Notes "Draft"');
});

it("lists readable windows apart from those on another desktop, and leaves out strips, helpers and services", async () => {
  const row = (app_name: string, id: string, title: string, accessible: boolean, height = 600) => ({ app_name, id, title, accessible, visible: false, bounds: { x: 0, y: 0, width: 800, height } });
  const app = (name: string, presentation?: string) => ({ name, ...(presentation ? { presentation } : {}) });
  const { work } = engine(
    (call) =>
      call.tool === "list-windows"
        ? ok([
            row("Notes", "w-1", "Draft", true),
            row("Notes", "w-9", "Notes", false, 30),
            row("Notes", "w-8", "Notes", true, 30),
            row("Maps", "w-3", "Route", false),
            { ...row("Music", "w-5", "Mini", true, 80), visible: true },
          ])
        : undefined,
    (call) =>
      call.tool === "list-apps"
        ? ok({ apps: [app("Notes", "foreground"), app("Maps", "foreground"), app("Preview", "foreground"), app("Preview", "foreground"), app("helper", "background"), app("serviced")] })
        : undefined,
  );
  expect((await work.run({ action: "apps" })).text).toBe(
    [
      'Apps with windows:\nNotes: "Draft" (w-1)\nMusic: "Mini" (w-5)',
      'On another desktop or in full screen, readable once the open step brings the app forward with front set:\nMaps: "Route"',
      "Running with no window: Preview",
    ].join("\n\n"),
  );
});

it("says how a spot in a picture of the screen becomes a point on it", async () => {
  const { work } = engine(
    (call) => (call.tool === "screenshot" ? { ok: true, data: {}, image: { data: "cGljdHVyZQ==", mimeType: "image/jpeg", width: 1568, height: 1014 } } : undefined),
    (call) => (call.tool === "list-displays" ? ok([{ bounds: { x: 0, y: 0, width: 1728, height: 1117 } }]) : undefined),
  );
  expect((await work.run({ action: "screenshot" })).text).toBe("Screenshot of the screen. For the point step, a spot at picture x,y is screen x = 0 + x × 1.102, y = 0 + y × 1.102.");
});

it.each([undefined, "Send"])("checks the root's app and window before returning controls (find=%s)", async (find) => {
  const { work, calls } = engine((call) => {
    const button = { role: "button", name: "Send", ref_id: "@s1:e1" };
    if (call.tool === "snapshot") return ok({ app: "Notes", window: { id: "w-1" }, snapshot_id: "s1", tree: button });
    if (call.tool === "list-apps") return ok({ apps: [{ name: "Notes", bundle_id: "com.apple.Notes" }] });
    if (call.tool === "find") return ok({ snapshot_id: "s1", total_matches: 1, matches: [button] });
    if (call.tool === "click") return ok({});
  });
  // A plain find can give a ref without reporting which window owns it.
  await work.run({ action: "look", app: "Notes", find: "Send" });
  calls.length = 0;
  const scoped = { action: "look", app: "Notes", under: "a1", find } as const;
  await expect(work.run({ ...scoped, app: "Mail" })).rejects.toThrow(/belongs to Notes/);
  await expect(work.run({ ...scoped, under: "@s1:e1", window: "w-other" })).rejects.toThrow(/belongs to window w-1/);
  await expect(work.run({ ...scoped, under: "zz1" })).rejects.toThrow("No look gave the ref zz1");
  expect(calls.some((call) => call.tool === "find")).toBe(false);
  for (const app of ["notes", "com.apple.Notes"]) {
    const result = await work.run({ ...scoped, app, window: "w-1" });
    expect(result.text).toContain('[a1] button "Send"');
  }
  if (find) expect(calls.at(-1)).toEqual({ tool: "find", args: { root: "@s1:e1", text: find, limit: 50 } });
  await work.run({ action: "do", steps: [{ step: "click", ref: "a1" }] });
  expect(calls.at(-1)).toMatchObject({ tool: "snapshot", args: { app: "Notes", window_id: "w-1" } });
});

it("keeps menubar refs scoped through reads and searches, including nested finds", async () => {
  const { work, calls } = engine(({ tool, args }) => {
    if (tool === "snapshot") {
      const root = typeof args["root"] === "string" ? args["root"] : "@menu:e1";
      const id = root.slice(1, root.indexOf(":"));
      const tree = { role: "menuitem", name: id === "menu" ? "View" : "Basic", ref_id: root };
      return ok({ app: "Calculator", snapshot_id: id, tree });
    }
    if (tool === "find") {
      const id = typeof args["root"] === "string" ? `${args["root"].slice(1, -3)}-sub` : "found";
      return ok({ snapshot_id: id, total_matches: 1, matches: [{ role: "menuitem", name: "Basic", ref_id: `@${id}:e1` }] });
    }
  });
  const menu = { action: "look", app: "Calculator", menu: true } as const;
  expect((await work.run({ ...menu, all: true })).text).toContain('[a1] menuitem "View"');
  expect(calls.at(-1)?.args).toMatchObject({ surface: "menubar", interactive_only: false });
  expect((await work.run({ ...menu, find: "Basic" })).text).toContain('[b1] menuitem "Basic"');
  expect(calls.at(-1)?.args).toEqual({ app: "Calculator", surface: "menubar", text: "Basic", limit: 50 });
  for (const [under, root, requestMenu, resultRef] of [
    ["a1", "@menu:e1", true, "c1"],
    ["b1", "@found:e1", false, "d1"],
    ["@found-sub:e1", "@found-sub:e1", true, "e1"],
  ] as const) {
    expect((await work.run({ ...menu, under, menu: requestMenu, find: "Basic" })).text).toContain(`[${resultRef}] menuitem "Basic"`);
    expect(calls.at(-1)?.args).toEqual({ root, text: "Basic", limit: 50 });
  }
  expect((await work.run({ ...menu, under: "c1" })).text).toContain('menuitem "Basic"');
});

it("refuses a window button or unverified raw ref as a menubar root with or without a search", async () => {
  const { work } = engine(() => ok({ app: "Calculator", snapshot_id: "keys", window: { id: "w-1" }, tree: { role: "button", name: "7", ref_id: "@keys:e1" } }));
  const look = { action: "look", app: "Calculator" } as const;
  expect((await work.run(look)).text).toContain('[a1] button "7"');
  for (const under of ["a1", "@other:e1"]) {
    for (const find of [undefined, "7"]) await expect(work.run({ ...look, menu: true, under, find })).rejects.toThrow(/menubar/);
  }
});

it("refuses window and menu together for every read and search", async () => {
  const { work, calls } = engine();
  for (const under of [undefined, "a1"]) {
    for (const find of [undefined, "Basic"]) {
      for (const all of [false, true]) await expect(work.run({ action: "look", app: "Calculator", window: "w-1", menu: true, under, find, all })).rejects.toThrow(/window.*menu/);
    }
  }
  expect(calls).toEqual([]);
});

it("identifies expected text already present in the last read of the same window", async () => {
  const { work } = engine((call) =>
    call.tool === "snapshot"
      ? notes(
          () => "",
          () => "s1",
        )()
      : ok({}),
  );
  await work.run({ action: "look", app: "Notes" });
  const done = await work.run({ action: "do", steps: [{ step: "click", ref: "a2" }], expect: "send" });
  expect(done.text).toContain('Expected "send": seen now and in the last read of this window.');
  expect(done.text).toContain('Nothing changed in Notes "Draft".');
});

it("reports a conversation's last read when its steps restore text another conversation removed", async () => {
  let value = "42";
  const snapshot = notes(
    () => value,
    () => "s1",
  );
  const answer: Answer = (call) => {
    if (call.tool === "snapshot") return snapshot();
    if (call.tool === "set-value") {
      value = String(call.args["value"]);
      return ok({});
    }
  };
  const first = engine(answer).work;
  const second = engine(answer).work;
  const look = { action: "look", app: "Notes" } as const;
  expect((await first.run(look)).text).toContain('= "42"');
  await second.run(look);
  await second.run({ action: "do", steps: [{ step: "set", ref: "a1", value: "0" }] });
  expect((await second.run(look)).text).toContain('= "0"');
  const restored = await first.run({ action: "do", steps: [{ step: "set", ref: "a1", value: "42" }], expect: "42" });
  expect(restored.text).toContain('Expected "42": seen now and in the last read of this window.');
});
