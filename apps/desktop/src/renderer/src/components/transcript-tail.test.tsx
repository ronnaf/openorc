// @vitest-environment jsdom
import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useReaderHold } from "./transcript-tail";

afterEach(cleanup);

/** A conversation 200 tall holding 500 of content, at its newest turn and following it. */
function chat() {
  const scroller = document.createElement("div");
  document.body.append(scroller);
  let top = 300;
  Object.defineProperty(scroller, "scrollTop", { get: () => top, set: (value: number) => void (top = value) });
  Object.defineProperty(scroller, "clientHeight", { get: () => 200 });
  Object.defineProperty(scroller, "scrollHeight", { get: () => 500 });
  const pinned = { current: true };
  renderHook(() => useReaderHold({ current: scroller }, pinned, { current: top }));
  /** A closed control in the conversation that says whether it is open. */
  const control = (attributes: Record<string, string> = {}) => {
    const button = document.createElement("button");
    button.setAttribute("aria-expanded", "false");
    for (const [name, value] of Object.entries(attributes)) button.setAttribute(name, value);
    scroller.append(button);
    return button;
  };
  return { scroller, control, following: () => pinned.current };
}

/** A press, which the control answers by opening or closing once the conversation has heard it, as a rendered one does. */
function press(control: HTMLElement, init: MouseEventInit = {}) {
  fireEvent.click(control, init);
  control.setAttribute("aria-expanded", String(control.getAttribute("aria-expanded") === "false"));
}

it("lets go of the newest turn while a row is open to read, and takes it back when the row closes", () => {
  const { control, following } = chat();
  const steps = control();
  press(steps);
  expect(following()).toBe(false);
  press(steps);
  expect(following()).toBe(true);
});

it("waits for the last open row to close", () => {
  const { control, following } = chat();
  const [steps, thought] = [control(), control()];
  press(steps);
  press(thought);
  press(steps);
  expect(following()).toBe(false);
  press(thought);
  expect(following()).toBe(true);
});

it("counts a row that left the conversation while open as closed", () => {
  const { control, following } = chat();
  const [steps, thought] = [control(), control()];
  press(steps);
  press(thought);
  // A turn folds its work as it ends, taking the open row with it.
  thought.remove();
  press(steps);
  expect(following()).toBe(true);
});

it("stays with a reader who moved away while the row was open", () => {
  const { scroller, control, following } = chat();
  const steps = control();
  press(steps);
  fireEvent.wheel(scroller, { deltaY: -40 });
  press(steps);
  expect(following()).toBe(false);
});

it("stays with a reader who had already left when they opened the row", () => {
  const { scroller, control, following } = chat();
  fireEvent.wheel(scroller, { deltaY: -40 });
  const steps = control();
  press(steps);
  press(steps);
  expect(following()).toBe(false);
});

it("keeps following when a menu or popover opens over the conversation", () => {
  const { control, following } = chat();
  press(control({ "aria-haspopup": "menu" }));
  press(control({ "aria-haspopup": "dialog" }));
  expect(following()).toBe(true);
});

it.each([" ", "Enter"])("treats the %j key on a row as the press it sends, the same as the pointer's", (key) => {
  const { control, following } = chat();
  const steps = control();
  // Shift+Space pages up anywhere else in the conversation. On a row it only presses the row.
  fireEvent.keyDown(steps, { key, shiftKey: true });
  expect(following()).toBe(true);
  press(steps, { detail: 0 });
  expect(following()).toBe(false);
  fireEvent.keyDown(steps, { key });
  press(steps, { detail: 0 });
  expect(following()).toBe(true);
});
