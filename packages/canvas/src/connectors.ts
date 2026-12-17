import type { CanvasConnector, CanvasConnectorEnd, CanvasNode, CanvasSide } from "@openorc/protocol";

export interface Point {
  x: number;
  y: number;
}

/** A rectangle by its top-left corner, in canvas coordinates. */
export interface Rect extends Point {
  width: number;
  height: number;
}

/** Where a connector runs and where its caps and label go, in canvas coordinates. */
export interface ConnectorGeometry {
  /** SVG path data, stopped short where an arrowhead draws over the end. */
  d: string;
  /** The tip of each end. */
  from: Point;
  to: Point;
  /** The way the line points at each tip, out of the line, in radians. */
  fromAngle: number;
  toAngle: number;
  /** Halfway along the line, where its label sits. */
  middle: Point;
  /** The line with its caps. */
  bounds: Rect;
}

/** How a connector is drawn when its style says nothing. */
export const connectorDefaults = { color: "#8b8f97", strokeWidth: 1.5 } as const;

/** Space between an attached end's tip and the layer, so an arrowhead never touches a border. */
const GAP = 3;
const CORNER = 10;
/** How far an elbow runs out of a side before it turns, when the layers overlap. */
const STUB = 24;

interface Anchor {
  point: Point;
  /** Unit vector the line leaves this end along. */
  normal: Point;
}

type Resolved = { rect: Rect; side?: CanvasSide } | { point: Point };

const sideNormals: Record<CanvasSide, Point> = { top: { x: 0, y: -1 }, right: { x: 1, y: 0 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 } };

export interface ConnectorStyle {
  color: string;
  strokeWidth: number;
  dash: string | null;
}

export function connectorStyle(node: Pick<CanvasNode, "style">): ConnectorStyle {
  const { color, strokeWidth, strokeDasharray } = node.style;
  const width = typeof strokeWidth === "number" ? strokeWidth : Number.parseFloat(String(strokeWidth ?? ""));
  return {
    color: typeof color === "string" && color ? color : connectorDefaults.color,
    strokeWidth: Number.isFinite(width) && width > 0 ? width : connectorDefaults.strokeWidth,
    dash: strokeDasharray === undefined || strokeDasharray === "" ? null : String(strokeDasharray),
  };
}

/** The length of an arrowhead, and twice a dot's radius, for a line this wide. */
export function capSize(strokeWidth: number): number {
  return 5 + strokeWidth * 3;
}

/** An arrowhead's three corners, its tip first. */
export function arrowHead(tip: Point, angle: number, size: number): Point[] {
  const back = { x: tip.x - Math.cos(angle) * size, y: tip.y - Math.sin(angle) * size };
  const half = size * 0.55;
  const across = { x: -Math.sin(angle) * half, y: Math.cos(angle) * half };
  return [tip, { x: back.x + across.x, y: back.y + across.y }, { x: back.x - across.x, y: back.y - across.y }];
}

/** The layers a connector is attached to. */
export function attachedIds(connector: CanvasConnector): string[] {
  return [connector.from, connector.to].flatMap((end) => ("id" in end ? [end.id] : []));
}

/** Connectors among `nodes` attached to any layer in `ids`. */
export function connectorsAttachedTo(nodes: Iterable<CanvasNode>, ids: ReadonlySet<string>): CanvasNode[] {
  const attached: CanvasNode[] = [];
  for (const node of nodes) if (node.connector && attachedIds(node.connector).some((id) => ids.has(id))) attached.push(node);
  return attached;
}

/** The connector with its free ends moved; attached ends follow their layers. */
export function movedConnector(connector: CanvasConnector, dx: number, dy: number): CanvasConnector {
  const move = (end: CanvasConnectorEnd): CanvasConnectorEnd => ("id" in end ? end : { x: end.x + dx, y: end.y + dy });
  return { ...connector, from: move(connector.from), to: move(connector.to) };
}

/**
 * Where a connector runs, given where the layers it joins are drawn. Null when a layer it is attached to is not on the
 * canvas, such as one another window has just removed.
 */
export function connectorGeometry(connector: CanvasConnector, rectOf: (id: string) => Rect | null, strokeWidth: number = connectorDefaults.strokeWidth): ConnectorGeometry | null {
  const from = resolve(connector.from, rectOf);
  const to = resolve(connector.to, rectOf);
  if (!from || !to) return null;
  const size = capSize(strokeWidth);
  const trim = { from: connector.start === "arrow" ? size * 0.8 : 0, to: connector.end === "arrow" ? size * 0.8 : 0 };
  const route = connector.route === "straight" ? straight(from, to) : bent[connector.route](anchors(from, to));
  return { ...route, d: route.path(trim.from, trim.to), bounds: grow(boundsOf(route.points), size + strokeWidth) };
}

interface Route {
  from: Point;
  to: Point;
  fromAngle: number;
  toAngle: number;
  middle: Point;
  /** Every point the line passes or bends toward. */
  points: Point[];
  path(trimFrom: number, trimTo: number): string;
}

function resolve(end: CanvasConnectorEnd, rectOf: (id: string) => Rect | null): Resolved | null {
  if (!("id" in end)) return { point: { x: end.x, y: end.y } };
  const rect = rectOf(end.id);
  if (!rect) return null;
  return end.side ? { rect, side: end.side } : { rect };
}

function centerOf(end: Resolved): Point {
  return "point" in end ? end.point : { x: end.rect.x + end.rect.width / 2, y: end.rect.y + end.rect.height / 2 };
}

/** A straight line runs between the layers' centers, from border to border, or from the middle of a pinned side. */
/** The routes that leave and enter their layers square to a side. */
const bent = { elbow, curve };

function straight(from: Resolved, to: Resolved): Route {
  const a = straightEnd(from, to);
  const b = straightEnd(to, from);
  const toAngle = angle(a, b);
  const fromAngle = angle(b, a);
  return {
    from: a,
    to: b,
    fromAngle,
    toAngle,
    middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    points: [a, b],
    path: (trimFrom, trimTo) => polyline([toward(a, fromAngle, -trimFrom), toward(b, toAngle, -trimTo)], 0),
  };
}

function straightEnd(end: Resolved, other: Resolved): Point {
  if ("point" in end) return end.point;
  if (end.side) return anchorAt(end, sideNormals[end.side]).point;
  return border(end.rect, "point" in other || !other.side ? centerOf(other) : anchorAt(other, sideNormals[other.side]).point);
}

/** Where the line from a rectangle's center toward `target` crosses its border, past the gap. */
function border(rect: Rect, target: Point): Point {
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const dx = target.x - center.x;
  const dy = target.y - center.y;
  if (dx === 0 && dy === 0) return center;
  const scale = Math.min(dx === 0 ? Infinity : rect.width / 2 / Math.abs(dx), dy === 0 ? Infinity : rect.height / 2 / Math.abs(dy));
  const length = Math.hypot(dx, dy);
  return { x: center.x + dx * scale + (dx / length) * GAP, y: center.y + dy * scale + (dy / length) * GAP };
}

/**
 * Elbows and curves leave a layer from the middle of one side: the side an end is pinned to, or else the one facing
 * the other end. Facing runs across the wider gap between the ends, so boxes side by side join left to right and
 * stacked ones top to bottom; beside a pinned end it runs along the pinned side's axis.
 */
function anchors(from: Resolved, to: Resolved): [Anchor, Anchor] {
  const fromNormal = normalOf(from, to);
  const toNormal = normalOf(to, from);
  return [anchorAt(from, fromNormal), anchorAt(to, toNormal)];
}

function normalOf(end: Resolved, other: Resolved): Point {
  if ("rect" in end && end.side) return sideNormals[end.side];
  const pinned = "rect" in other && other.side ? sideNormals[other.side] : null;
  const horizontal = pinned ? pinned.x !== 0 : gapAcross(end, other, "x") >= gapAcross(end, other, "y");
  const target = pinned ? anchorAt(other, pinned).point : centerOf(other);
  const axis = horizontal ? "x" : "y";
  const delta = target[axis] - centerOf(end)[axis];
  // Level with the other end, a line faces the side that end is pinned to.
  const sign = delta === 0 && pinned ? -pinned[axis] : Math.sign(delta) || 1;
  return horizontal ? { x: sign, y: 0 } : { x: 0, y: sign };
}

/** The empty space between two ends along one axis; negative when they overlap. */
function gapAcross(from: Resolved, to: Resolved, axis: "x" | "y"): number {
  const [a0, a1] = extent(from, axis);
  const [b0, b1] = extent(to, axis);
  return Math.max(b0 - a1, a0 - b1);
}

function extent(end: Resolved, axis: "x" | "y"): [number, number] {
  if ("point" in end) return [end.point[axis], end.point[axis]];
  const size = axis === "x" ? end.rect.width : end.rect.height;
  return [end.rect[axis], end.rect[axis] + size];
}

function anchorAt(end: Resolved, normal: Point): Anchor {
  if ("point" in end) return { point: end.point, normal };
  const { x, y, width, height } = end.rect;
  const side = { x: x + width / 2 + (normal.x * width) / 2, y: y + height / 2 + (normal.y * height) / 2 };
  return { point: { x: side.x + normal.x * GAP, y: side.y + normal.y * GAP }, normal };
}

function elbow([a, b]: [Anchor, Anchor]): Route {
  const points = elbowPoints(a, b);
  const fromAngle = angle(points[1]!, a.point);
  const toAngle = angle(points[points.length - 2]!, b.point);
  return {
    from: a.point,
    to: b.point,
    fromAngle,
    toAngle,
    middle: halfway(points),
    points,
    path: (trimFrom, trimTo) => polyline([toward(a.point, fromAngle, -trimFrom), ...points.slice(1, -1), toward(b.point, toAngle, -trimTo)], CORNER),
  };
}

/**
 * The bends of a right-angled route. Ends facing each other meet halfway across the gap; ends on the same side loop
 * out past both; ends that face apart, when their layers overlap, step out and cross over between them.
 */
function elbowPoints(a: Anchor, b: Anchor): Point[] {
  const horizontal = a.normal.x !== 0;
  if (horizontal !== (b.normal.x !== 0)) return corner(a, b);
  const along = (point: Point) => (horizontal ? point.x : point.y);
  const across = (point: Point) => (horizontal ? point.y : point.x);
  const at = (alongValue: number, acrossValue: number): Point => (horizontal ? { x: alongValue, y: acrossValue } : { x: acrossValue, y: alongValue });
  const da = along(a.normal);
  const db = along(b.normal);
  const gap = (along(b.point) - along(a.point)) * da;
  if (da === -db && gap > 0) {
    const middle = (along(a.point) + along(b.point)) / 2;
    return [a.point, at(middle, across(a.point)), at(middle, across(b.point)), b.point];
  }
  if (da === db) {
    const out = da > 0 ? Math.max(along(a.point), along(b.point)) + STUB : Math.min(along(a.point), along(b.point)) - STUB;
    return [a.point, at(out, across(a.point)), at(out, across(b.point)), b.point];
  }
  const outA = along(a.point) + da * STUB;
  const outB = along(b.point) + db * STUB;
  const middle = (across(a.point) + across(b.point)) / 2;
  return [a.point, at(outA, across(a.point)), at(outA, middle), at(outB, middle), at(outB, across(b.point)), b.point];
}

/** Ends on different axes meet at one corner when it lies ahead of both, and else step out of their sides first. */
function corner(a: Anchor, b: Anchor): Point[] {
  const horizontal = a.normal.x !== 0;
  const turn = horizontal ? { x: b.point.x, y: a.point.y } : { x: a.point.x, y: b.point.y };
  if (ahead(a, turn) && ahead(b, turn)) return [a.point, turn, b.point];
  const outA = { x: a.point.x + a.normal.x * STUB, y: a.point.y + a.normal.y * STUB };
  const outB = { x: b.point.x + b.normal.x * STUB, y: b.point.y + b.normal.y * STUB };
  const bend = horizontal ? { x: outA.x, y: outB.y } : { x: outB.x, y: outA.y };
  return [a.point, outA, bend, outB, b.point];
}

function ahead(anchor: Anchor, point: Point): boolean {
  return (point.x - anchor.point.x) * anchor.normal.x + (point.y - anchor.point.y) * anchor.normal.y > 0;
}

function curve([a, b]: [Anchor, Anchor]): Route {
  const reach = Math.min(160, Math.max(32, Math.hypot(b.point.x - a.point.x, b.point.y - a.point.y) * 0.4));
  const c1 = { x: a.point.x + a.normal.x * reach, y: a.point.y + a.normal.y * reach };
  const c2 = { x: b.point.x + b.normal.x * reach, y: b.point.y + b.normal.y * reach };
  const fromAngle = angle(c1, a.point);
  const toAngle = angle(c2, b.point);
  return {
    from: a.point,
    to: b.point,
    fromAngle,
    toAngle,
    middle: bezierAt(a.point, c1, c2, b.point, 0.5),
    points: [a.point, c1, c2, b.point],
    path: (trimFrom, trimTo) => {
      const start = toward(a.point, fromAngle, -trimFrom);
      const end = toward(b.point, toAngle, -trimTo);
      return `M${fmt(start)} C${fmt(c1)} ${fmt(c2)} ${fmt(end)}`;
    },
  };
}

function bezierAt(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  const weights = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t] as const;
  const points = [p0, p1, p2, p3];
  return points.reduce((sum, point, index) => ({ x: sum.x + point.x * weights[index]!, y: sum.y + point.y * weights[index]! }), { x: 0, y: 0 });
}

/** The direction from `a` to `b`, in radians. */
function angle(a: Point, b: Point): number {
  return Math.atan2(b.y - a.y, b.x - a.x);
}

function toward(point: Point, direction: number, distance: number): Point {
  return { x: point.x + Math.cos(direction) * distance, y: point.y + Math.sin(direction) * distance };
}

/** The point halfway along a polyline's length. */
function halfway(points: readonly Point[]): Point {
  const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y));
  let left = lengths.reduce((sum, length) => sum + length, 0) / 2;
  for (const [index, length] of lengths.entries()) {
    if (left <= length && length > 0) {
      const a = points[index]!;
      const b = points[index + 1]!;
      return { x: a.x + ((b.x - a.x) * left) / length, y: a.y + ((b.y - a.y) * left) / length };
    }
    left -= length;
  }
  return points[0]!;
}

/** Path data through `points`, each bend rounded to at most `radius`. */
function polyline(points: readonly Point[], radius: number): string {
  const parts = [`M${fmt(points[0]!)}`];
  for (let index = 1; index < points.length - 1; index++) {
    const [before, corner, after] = [points[index - 1]!, points[index]!, points[index + 1]!];
    const r = Math.min(radius, distance(before, corner) / 2, distance(corner, after) / 2);
    if (r <= 0.5) {
      parts.push(`L${fmt(corner)}`);
      continue;
    }
    parts.push(`L${fmt(toward(corner, angle(corner, before), r))}`, `Q${fmt(corner)} ${fmt(toward(corner, angle(corner, after), r))}`);
  }
  parts.push(`L${fmt(points[points.length - 1]!)}`);
  return parts.join(" ");
}

function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function fmt(point: Point): string {
  return `${round(point.x)},${round(point.y)}`;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function boundsOf(points: readonly Point[]): Rect {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function grow(rect: Rect, by: number): Rect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + by * 2, height: rect.height + by * 2 };
}
