// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ThreadSummary } from "@openorc/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useListEdges, type EdgeCall } from "./SidebarListEdge";

/** Where each part of the list sits on screen, by its `data-box`: the list's own view starts at 100 and is 300 tall. */
const boxes = new Map<string, { top: number; bottom: number }>();
let scrolled = 200;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const box = boxes.get(this.getAttribute("data-box") ?? "") ?? { top: 0, bottom: 0 };
    return { ...box, left: 0, right: 0, width: 0, height: box.bottom - box.top, x: 0, y: box.top, toJSON: () => box } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => scrolled);
  boxes.set("list", { top: 100, bottom: 400 });
  // The first project's group began above the view: its label is stuck over the list's top, and its row that calls the
  // person has slid under it.
  boxes.set("first", { top: -100, bottom: 290 });
  boxes.set("first-head", { top: 100, bottom: 128 });
  boxes.set("asks", { top: 110, bottom: 140 });
  boxes.set("second", { top: 300, bottom: 600 });
  boxes.set("second-head", { top: 300, bottom: 328 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  boxes.clear();
  scrolled = 200;
});

const call = (id: string, anchor = `[data-row="${id}"]`): EdgeCall => ({ thread: { id, title: id } as ThreadSummary, subthreads: null, anchor });
const asks = [call("asks")];

function List({ stuck, calls = asks }: { stuck?: string; calls?: EdgeCall[] }) {
  const edges = useListEdges(calls, stuck);
  return (
    <>
      <div ref={edges.ref} data-box="list" data-testid="list">
        <section data-box="first">
          <div className="head" data-box="first-head" />
          <div>
            <div data-row="early" data-box="early" />
            <div data-row="asks" data-box="asks" />
          </div>
        </section>
        <section data-box="second">
          <div className="head" data-box="second-head" />
        </section>
      </div>
      <output data-testid="edges">{`${edges.edges.above.join()}|${edges.cover}`}</output>
      <button onClick={() => edges.bring("above")}>Bring</button>
    </>
  );
}

const scroll = () => act(() => void fireEvent.scroll(screen.getByTestId("list")));

it("counts a row under the label stuck over the list's top as past the top, and says how much that label covers", () => {
  render(<List stuck=".head" />);
  scroll();
  expect(screen.getByTestId("edges").textContent).toBe("asks|28");
  // Without labels that stick, the row is in view.
  cleanup();
  render(<List />);
  scroll();
  expect(screen.getByTestId("edges").textContent).toBe("|0");
});

it("brings a row from above clear of the stuck label as well as the line", () => {
  render(<List stuck=".head" />);
  const list = screen.getByTestId("list");
  const scrollTo = vi.fn();
  list.scrollTo = scrollTo as typeof list.scrollTo;
  scroll();
  fireEvent.click(screen.getByRole("button", { name: "Bring" }));
  // The row starts 210 down the list: 28 for the label, 28 for the line and 8 to spare put the list at 146.
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 146 }));
});

it("leaves room for the label that will stick over a row it brings, though none is stuck as the press comes", () => {
  // The view starts in the gap after the first group, whose label went up with its last rows: nothing covers the top.
  scrolled = 310;
  boxes.set("first", { top: -210, bottom: 90 });
  boxes.set("first-head", { top: 62, bottom: 90 });
  boxes.set("early", { top: -10, bottom: 20 });
  boxes.set("asks", { top: 30, bottom: 60 });
  boxes.set("second", { top: 106, bottom: 400 });
  boxes.set("second-head", { top: 106, bottom: 134 });
  render(<List stuck=".head" calls={[call("early"), call("asks")]} />);
  const list = screen.getByTestId("list");
  const scrollTo = vi.fn();
  list.scrollTo = scrollTo as typeof list.scrollTo;
  scroll();
  expect(screen.getByTestId("edges").textContent).toBe("early,asks|0");
  fireEvent.click(screen.getByRole("button", { name: "Bring" }));
  // The nearer row starts 240 down the list; once there its group's label sticks over the top, so it lands 28 for that
  // label, 28 for the line still naming the other row, and 8 to spare under the top: the list goes to 176.
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 176 }));
});

it("covers nothing while the list rests at its top, where each label sits in its own place", () => {
  scrolled = 0;
  boxes.set("first", { top: 100, bottom: 490 });
  boxes.set("asks", { top: 130, bottom: 160 });
  render(<List stuck=".head" />);
  scroll();
  expect(screen.getByTestId("edges").textContent).toBe("|0");
});

it("counts a folded group's label as in view while it is, at rest or stuck over rows, and past the top once it goes up", () => {
  const folded = [call("asks", '[data-box="first-head"]')];
  scrolled = 0;
  boxes.set("first", { top: 100, bottom: 128 });
  render(<List stuck=".head" calls={folded} />);
  scroll();
  expect(screen.getByTestId("edges").textContent).toBe("|0");
  // Folded with the open thread's row under it, its label sticks over that row as the list scrolls, and stays in view.
  scrolled = 20;
  boxes.set("first", { top: 80, bottom: 160 });
  scroll();
  expect(screen.getByTestId("edges").textContent).toBe("|28");
  // Pushed partly out of view by the next group, it is past the top.
  scrolled = 70;
  boxes.set("first", { top: 30, bottom: 110 });
  boxes.set("first-head", { top: 82, bottom: 110 });
  scroll();
  expect(screen.getByTestId("edges").textContent).toBe("asks|10");
});
