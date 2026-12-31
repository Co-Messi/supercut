import { z } from "zod";
import { caption, titles } from "./titles.js";

/**
 * Event-Log Schema v0, the public contract.
 */

export const MAX_EVENTS = 5_000;
export const MAX_CURSOR_POINTS = 20_000;

const finite = z.number().finite();
const bbox = z.tuple([finite, finite, finite.positive(), finite.positive()]); // x, y, w, h
const point = z.tuple([finite, finite]);

const baseEvent = {
  t: finite.nonnegative(),
  observed_t: finite.nonnegative().optional(),
};

/** Optional camera target: the result region this action produced (a graph, a
 *  results panel). When present, the renderer frames THIS instead of the
 *  interaction bbox, the cursor stays on the control, the camera holds on the
 *  payoff. Resolved at capture time, so it reflects the post-action layout.
 *  focus_source records which path produced it (observability): a QC zoom
 *  patch, the script's focus_selector, or the changed-region fallback. */
const focusBbox = {
  focus_bbox: bbox.optional(),
  focus_source: z.enum(["qc", "llm", "mutation"]).optional(),
};

export const clickEvent = z.object({
  ...baseEvent,
  type: z.literal("click"),
  bbox,
  ...focusBbox,
  selector: z.string(),
  point,
}).strict();

export const typeEvent = z.object({
  ...baseEvent,
  type: z.literal("type"),
  bbox,
  ...focusBbox,
  selector: z.string(),
  textLen: z.number().int().nonnegative(),
}).strict();

export const scrollEvent = z.object({
  ...baseEvent,
  type: z.literal("scroll"),
  from: point,
  to: point,
}).strict();

export const hoverEvent = z.object({
  ...baseEvent,
  type: z.literal("hover"),
  bbox,
  ...focusBbox,
  selector: z.string(),
}).strict();

export const sceneEvent = z.object({
  ...baseEvent,
  type: z.literal("scene"),
  name: z.string(),
  priority: z.number().int().min(1),
  /** shown under the app window while the scene opens */
  caption: caption.optional(),
}).strict();

/** The page changed documents because of an ACTION (a clicked link, a form
 *  submit), recipe-driven gotos are not logged. Fast local navigations keep
 *  the screencast flowing with no gap, so without this marker the renderer
 *  cannot know the picture is now a different page. No URL: the log carries
 *  timing only. */
export const navigationEvent = z.object({
  ...baseEvent,
  type: z.literal("navigation"),
  /** "document": a new document committed (link, submit, reload). "spa": a
   *  same-document route change (pushState / hash) that changed the URL path.
   *  Absent means "document" (older recorders logged only those). */
  kind: z.enum(["document", "spa"]).optional(),
}).strict();

export const cursorPathEvent = z.object({
  ...baseEvent,
  type: z.literal("cursor_path"),
  points: z.array(z.tuple([finite.nonnegative(), finite, finite])).max(MAX_CURSOR_POINTS, "too many cursor points"),
}).strict();

export const knownEvent = z.discriminatedUnion("type", [
  clickEvent,
  typeEvent,
  scrollEvent,
  hoverEvent,
  sceneEvent,
  navigationEvent,
  cursorPathEvent,
]);

export const eventLog = z.object({
  version: z.literal(0),
  /** Clock declaration: true when event `t` was stamped on the SAME timeline
   *  as frame `t_source` (anchored to the first screencast frame). The built-in
   *  recorder always writes true; logs without it are treated as legacy
   *  (pre-unified-clock) takes, whose event-vs-frame skew is expected and
   *  non-fatal. Declared here so the render stage identifies old takes by what
   *  they ARE, never by inferring it from how the capture turned out. */
  t_source_unified: z.boolean().optional(),
  /** Navigation declaration: true when the recorder logged EVERY page change,
   *  action navigations as `navigation` events and scene entries as `scene`
   *  events. The renderer then treats an unexplained frame gap as a stall on
   *  the same page (hold the frame, keep the camera) instead of guessing it was
   *  a page change. Logs without it are legacy takes, where page changes are
   *  still inferred from long frame gaps. */
  navigation_logged: z.boolean().optional(),
  /** Scenes the recorder failed to perform. A take with failed scenes is
   *  partial footage; the render stage refuses it unless explicitly allowed. */
  failed_scenes: z.array(z.string().max(200)).max(100).optional(),
  /** opening and closing cards (see titles.ts); absent means footage only */
  titles: titles.optional(),
  viewport: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    dpr: finite.positive(),
  }).strict(),
  fps: z.number().int().positive().max(240),
  events: z.array(knownEvent).max(MAX_EVENTS, "too many events"),
}).strict();

export type EventLog = z.infer<typeof eventLog>;
export type KnownEvent = z.infer<typeof knownEvent>;

const KNOWN_EVENT_TYPES = new Set([
  "click",
  "type",
  "scroll",
  "hover",
  "scene",
  "navigation",
  "cursor_path",
]);

function enforceMonotonic(events: KnownEvent[]): void {
  let prev = -1;
  for (const e of events) {
    // cursor_path is global metadata emitted at t=0 after all scene/action
    // events by the built-in recorder; validate its internal point timeline but
    // do not make the container event participate in event-order monotonicity.
    if (e.type !== "cursor_path") {
      if (e.t < prev) throw new Error(`event timestamps must be monotonic; ${e.type} at ${e.t} came after ${prev}`);
      prev = e.t;
    }
    if (e.type === "cursor_path") {
      let pointPrev = -1;
      for (const [t] of e.points) {
        if (t < pointPrev) throw new Error("cursor_path points must be monotonic");
        pointPrev = t;
      }
    }
  }
}

/**
 * Parse an event log from untrusted JSON. Unknown event types are silently
 * dropped (forward compatibility); malformed KNOWN events still fail loudly.
 */
export function parseEventLog(raw: unknown): EventLog {
  const envelope = z
    .object({ events: z.array(z.object({ type: z.string() }).passthrough()).max(MAX_EVENTS, "too many events") })
    .passthrough()
    .parse(raw);

  // Keep the forward-compat drop, but don't do it silently, a typo'd or
  // wrong-version event type would otherwise vanish with no signal. Collect the
  // distinct dropped type names and warn ONCE with the total count.
  const droppedTypes = new Set<string>();
  let droppedCount = 0;
  const keptEvents = envelope.events.filter((e) => {
    if (KNOWN_EVENT_TYPES.has(e.type)) return true;
    droppedTypes.add(e.type);
    droppedCount++;
    return false;
  });
  if (droppedCount > 0) {
    console.warn(
      `[event-log] dropped ${droppedCount} event(s) of unknown type(s): ${[...droppedTypes].join(", ")}, the renderer ignores these`,
    );
  }

  const filtered = { ...envelope, events: keptEvents };

  const parsed = eventLog.parse(filtered);
  enforceMonotonic(parsed.events);
  return parsed;
}
