import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ThreadLink, ThreadMedia, ThreadRichText } from "./ThreadImages";
import { takeLinkedLayer } from "../lib/canvas/links";
import { queryClient } from "../lib/client";
import { useLayout } from "../lib/layout";

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("hands web links directly to native navigation without a confirmation", () => {
  const openExternal = vi.fn();
  vi.stubGlobal("openorc", { openExternal });
  render(<ThreadLink href="https://example.com/docs">Documentation</ThreadLink>);
  const link = screen.getByRole("link");
  expect(fireEvent.click(link)).toBe(true);
  expect(link.getAttribute("target")).toBe("_blank");
  expect(openExternal).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("still opens local source citations in the file panel", () => {
  queryClient.setQueryData(["threads.get", { id: "a" }], { id: "a", parentRelation: null });
  const revealFile = vi.fn();
  vi.stubGlobal("openorc", { revealFile });
  render(
    <ThreadMedia scopeKey="thread:a" fileScope={{ kind: "thread", id: "a" }}>
      <ThreadLink href="/tmp/example.ts#L12">Source</ThreadLink>
    </ThreadMedia>,
  );
  fireEvent.click(screen.getByRole("link"));
  expect(useLayout.getState().selectedFile).toMatchObject({ path: "/tmp/example.ts", line: 12, scope: { kind: "thread", id: "a" } });
  expect(revealFile).not.toHaveBeenCalled();
});

it("opens a canvas link in a reply on the canvas beside the thread, framed on the layer it names", async () => {
  const openCanvas = vi.spyOn(useLayout.getState(), "openCanvas").mockImplementation(() => {});
  const canvasId = "11111111-1111-4111-8111-111111111111";
  render(
    <ThreadMedia scopeKey="thread:a" fileScope={{ kind: "thread", id: "a" }}>
      <ThreadRichText>{`Made the [Hero](openorc://canvas/${canvasId}#Ab12Cd34Ef56Gh78) bolder.`}</ThreadRichText>
    </ThreadMedia>,
  );
  fireEvent.click(await screen.findByRole("link", { name: "Hero" }));
  expect(openCanvas).toHaveBeenCalledWith(canvasId, "a");
  expect(takeLinkedLayer(canvasId)).toBe("Ab12Cd34Ef56Gh78");
});
