import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { afterAll, expect, it } from "vitest";
import { SidebarProjectGroup } from "./SidebarProjectGroup";

/**
 * Project labels laid out by Chromium itself under the sidebar's own stylesheet, and pressed with a real pointer. A
 * label's More and New thread sit over its end, and the label under them folds the project, so a press anywhere a tool
 * shows has to reach that tool, and the tools have to stay in view under the pointer.
 */
function list() {
  const group = (id: string, name: string, open: boolean, waiting: number, rows: number) => (
    <SidebarProjectGroup project={{ id, name }} open={open} waiting={waiting} activity="quiet" hidden={0} onToggle={() => {}} onShowMore={() => {}} resolved={null}>
      {Array.from({ length: rows }, (_, index) => (
        <button key={index} type="button" className="thread-preview">
          <span className="thread-preview-heading">Thread {index + 1}</span>
        </button>
      ))}
    </SidebarProjectGroup>
  );
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      {group("waiting", "Carepatron-App", true, 1, 6)}
      {group("long", "A project whose name runs on under its tools", true, 0, 2)}
      {group("folded", "website", false, 0, 0)}
    </QueryClientProvider>,
  );
  return container.innerHTML;
}

const page = `
const tools = (head) => ({ more: head.querySelector('[aria-label^="More for"]'), pen: head.querySelector('[aria-label^="New thread in"]') });
const middle = (tool) => { const box = tool.querySelector("svg").getBoundingClientRect(); return box.left + box.width / 2; };
window.landed = [];
let shown = [];
// Which labels show their tools once the pointer has moved, then what its press reached. Each press drops the focus it
// gave, so at the next point the tools show only if the pointer keeps them.
document.addEventListener("mousemove", () => {
  shown = [...document.querySelectorAll(".sidebar-project-head")].filter((head) => getComputedStyle(tools(head).pen).opacity === "1").map((head) => head.dataset.projectLabel);
}, true);
document.addEventListener("click", (event) => {
  const control = event.target.closest("button");
  const reached = !control ? "nothing" : control.matches(".sidebar-project-tool") ? control.getAttribute("aria-label").split(" ")[0] : control.matches(".sidebar-section-toggle") ? "fold" : "row";
  window.landed.push({ reached, shown });
  document.activeElement?.blur();
}, true);
// Every point from More's pill to the label's end, over the label's full height: a tool's pill is 24px across, centred
// on its glyph, and the two tools part halfway between their glyphs.
window.points = (id) => {
  const head = document.querySelector('[data-project-label="' + id + '"]');
  const box = head.getBoundingClientRect(), view = document.querySelector(".list").getBoundingClientRect();
  if (box.top < view.top || box.bottom > view.bottom) throw new Error(id + "'s label is out of the list's view");
  const { more, pen } = tools(head);
  const parting = (middle(more) + middle(pen)) / 2;
  const points = [];
  for (let y = Math.ceil(box.top); y < box.bottom; y++)
    for (let x = Math.ceil(middle(more) - 12); x < box.right; x++) points.push({ x, y, tool: x + 0.5 < parting ? "More" : "New" });
  return points;
};
`;

const main = `
const { app, BrowserWindow } = require("electron");
const { writeFileSync } = require("node:fs");
app.dock?.hide();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 400, height: 400, webPreferences: { backgroundThrottling: false } });
  const [file, out] = process.argv.slice(-2);
  await win.loadFile(file);
  const run = (code) => win.webContents.executeJavaScript(code);
  const settled = () => run("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
  const report = {};
  const sweep = async (name, id) => {
    const points = await run("window.points(" + JSON.stringify(id) + ")");
    for (const { x, y } of points) {
      win.webContents.sendInputEvent({ type: "mouseMove", x, y });
      win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    }
    await settled();
    report[name] = { id, points, landed: await run("window.landed.splice(0)") };
  };
  await sweep("open, with a count", "waiting");
  await sweep("open, with a long name", "long");
  // Scrolled to the end: the first project's label is stuck over the list's top with its rows under it.
  await run("document.querySelector('.list').scrollTop = 1e6");
  await settled();
  await sweep("folded", "folded");
  await sweep("stuck over its rows", "waiting");
  // A file, not stdout: the report is longer than a pipe holds when the app exits.
  writeFileSync(out, JSON.stringify(report));
  app.exit(0);
});
`;

const folder = mkdtempSync(path.join(tmpdir(), "openorc-project-label-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

// Chromium opens no window without a display, which a Linux runner has none of; macOS and Windows always have one.
const noDisplay = process.platform === "linux" && !process.env["DISPLAY"] && !process.env["WAYLAND_DISPLAY"];

type Point = { x: number; y: number; tool: "More" | "New" };
type Landed = { reached: string; shown: string[] };

it.skipIf(noDisplay)(
  "a press anywhere over a project label's More or New thread reaches that tool, which stays in view under the pointer",
  () => {
    const css = readFileSync(path.join(import.meta.dirname, "../styles/sidebar.css"), "utf8");
    // The reset and the sizes the label's rules read, as the app sets them.
    const html = `<!doctype html><html><head><style>
    *, ::before, ::after { box-sizing: border-box; margin: 0; padding: 0; border: 0 solid; }
    button { font: inherit; color: inherit; background: none; }
    :root { --text-sm: 13px; --text-base: 14px; --radius-md: 8px; --radius-pill: 9999px; --workspace-row-inset: 8px; }
    body { font: 13px system-ui; }
    .list { width: 260px; height: 300px; padding: 0 8px; overflow-y: auto; scrollbar-width: none; }
  </style><style>${css}</style></head><body><div class="app-shell"><div class="list">${list()}</div></div><script>${page}</script></body></html>`;
    const file = path.join(folder, "page.html");
    writeFileSync(file, html);
    const entry = path.join(folder, "main.cjs");
    writeFileSync(entry, main);
    const out = path.join(folder, "report.json");
    const electron = createRequire(import.meta.url)("electron") as unknown as string;
    const run = spawnSync(electron, [entry, file, out], { encoding: "utf8", timeout: 60_000 });
    // A launch that failed says why here, before the report it never wrote is found missing.
    expect(run.error, run.stderr).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    const report = JSON.parse(readFileSync(out, "utf8")) as Record<string, { id: string; points: Point[]; landed: Landed[] }>;
    expect(Object.keys(report)).toHaveLength(4);
    for (const [name, { id, points, landed }] of Object.entries(report)) {
      expect.soft(landed, name).toHaveLength(points.length);
      // How many presses aimed at a tool reached something else, or found the tools hidden, by what went wrong.
      const misses: Record<string, number> = {};
      points.forEach((point, index) => {
        const press = landed[index]!;
        for (const wrong of [press.reached !== point.tool && `${point.tool} reached ${press.reached}`, !press.shown.includes(id) && `${point.tool} hid the tools`])
          if (wrong) misses[wrong] = (misses[wrong] ?? 0) + 1;
      });
      expect.soft(misses, name).toEqual({});
    }
  },
  90_000,
);
