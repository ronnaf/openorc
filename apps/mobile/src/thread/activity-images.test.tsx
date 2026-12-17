// @vitest-environment jsdom
import type { Block } from "@openorc/client";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Card } from "./cards";
import type { Row } from "./rows";
import { WorkRow } from "./WorkRow";

vi.mock("expo-haptics", () => ({ notificationAsync: () => undefined, impactAsync: () => undefined, NotificationFeedbackType: {}, ImpactFeedbackStyle: {} }));
vi.mock("expo-router", () => ({ router: { push: () => undefined } }));
vi.mock("./Markdown", () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

const tile = vi.hoisted(() => ({ uri: vi.fn(() => new Promise<string>(() => {})) }));

vi.mock("../client", async () => {
  const { fakeLink } = await import("../test-fixtures/fake-link");
  return { useLinkRead: fakeLink().useLinkRead, assetUri: tile.uri, client: { runs: { subscribe: () => () => undefined, snapshot: () => new Map() } } };
});

afterEach(() => {
  cleanup();
  tile.uri.mockClear();
});

type Activity = Extract<Block, { kind: "activity" }>;

it("asks the Mac for a generated image by the agent's activity id, not the transcript's block id", () => {
  const block: Activity = {
    id: "activity-exec-1",
    kind: "activity",
    label: "Generated image",
    status: "success",
    text: "",
    activityKind: "image_generation",
    imagePath: "/Users/me/.codex/generated_images/a/exec-1.png",
  };
  render(<Card block={block} runId="run-1" />);
  expect(tile.uri).toHaveBeenCalledWith({ kind: "activity", runId: "run-1", activityId: "exec-1" });
});

it("opens an image the agent viewed from its line in the turn's work, from the activity that recorded it", () => {
  const block: Activity = { id: "activity-exec-2", kind: "activity", label: "Viewing image", status: "success", text: "/tmp/shot.png", detail: { type: "imageView", path: "/tmp/shot.png" } };
  const row: Extract<Row, { kind: "work" }> = { key: "work", gap: 0, kind: "work", turnId: "t1", runId: "run-2", work: [block], live: false, now: null, agents: [] };
  render(<WorkRow row={row} />);
  act(() => screen.getByRole("button", { name: /step/ }).click());
  const line = screen.getByRole("button", { name: "Viewed shot.png" });
  expect(line.getAttribute("aria-expanded")).toBe("false");
  // Nothing is fetched until the reader asks for the picture.
  expect(tile.uri).not.toHaveBeenCalled();
  act(() => line.click());
  expect(line.getAttribute("aria-expanded")).toBe("true");
  expect(tile.uri).toHaveBeenCalledWith({ kind: "activity", runId: "run-2", activityId: "exec-2" });
});
