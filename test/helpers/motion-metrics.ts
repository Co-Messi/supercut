/**
 * Motion-quality metrics over a render plan: the numbers behind "does the
 * video feel natural". Shared by test/motion-quality.test.ts and by scripts
 * that score a real take, so the regression suite and a real-output check
 * measure exactly the same thing.
 *
 * Timing thresholds come from the planner itself (plan.ts exports them), so
 * the grader can never drift from the planner by a copied constant. What
 * counts as a page change is decided here from the log's evidence: scene
 * markers after the first, logged navigations (except an SPA route change
 * that reveals its beat's framed result, read with the planner's own
 * predicate), and (legacy takes only) long unexplained gaps.
 */
import type { EventLog } from "../../src/schema/index.js";
import {
  MARKER_GAP_AFTER_MS,
  MARKER_GAP_BEFORE_MS,
  NAV_EVENT_GAP_AFTER_MS,
  NAV_EVENT_GAP_BEFORE_MS,
  NAV_GAP_MS,
  SUBFRAMES,
  ARRIVE_MS,
  planTake,
  REVEAL_DELAY_MS,
  revealsFramedResult,
  UNATTRIBUTED_GAP_MS,
  ZOOM_LEAD_MS,
  type FrameIndexEntry,
  type RenderPlan,
} from "../../src/render/plan.js";

const WIDE_Z = 1.02;
/** a per-frame zoom change this large is a snap (a cut resets the camera);
 *  the spring alone moves at most ~0.017 per frame */
const SNAP_DZ = 0.05;
/** an arrival window stops this long before the next beat: that beat's
 *  punch may start ZOOM_LEAD_MS early, plus a frame-rounding margin */
const NEXT_LEAD_GUARD_MS = ZOOM_LEAD_MS + 50;

type Beat = "click" | "type" | "hover";

export interface MotionMetrics {
  /** max camera z at any scene marker (after the first) */
  maxZAtSceneMarker: number;
  /** max camera z at the first output frame showing a post-gap (new page) source frame */
  maxZAfterNavGap: number;
  /** min over scenes: continuous ms of z ≤ 1.02 from the scene's first new frame */
  minWideRestMs: number;
  /** per-scene wide rest, in scene order */
  wideRestMs: number[];
  /** per beat of each kind: fraction of the punch completed at the event
   *  (1 = arrived); null when the camera never punched for it */
  clickArrival: (number | null)[];
  typeArrival: (number | null)[];
  hoverArrival: (number | null)[];
  /** min over clicks / types / hovers that punched (1 when none did) */
  minClickArrival: number;
  minTypeArrival: number;
  minHoverArrival: number;
  /** max zoom GAINED right after a beat: from the event to 400ms later, cut
   *  off where the next beat's lead-in could begin, so only this beat's own
   *  punch can contribute. An arrived punch gains < 0.02 here; a punch that
   *  only starts at/after the event (the camera chasing the action) gains
   *  ≥ 0.05 even in a short window. A result with a shot of its own (the
   *  plan's `reveal` beats) moves after the press by design, and is graded by
   *  the next two numbers instead. */
  maxLateRise: number;
  /** min over reveal beats: how much of the way from the press to the settled
   *  result shot (focus and zoom) the camera has covered ARRIVE_MS after it
   *  leaves (1 when there are none) */
  minRevealProgress: number;
  /** max px a pressed control's centre is outside the canvas at the press: the
   *  viewer must see what is clicked or typed into */
  maxPressOffscreenPx: number;
  /** max on-screen pan per output frame outside snaps: how far (canvas px)
   *  the content point under the screen centre travels between frames,
   *  scaled by zoom. Measured through cameraTransform, so a focus change
   *  while wide (which the framing ramp hides) counts as no motion. */
  maxPanPxPerFrame: number;
  /** smoothness: the largest change of on-screen velocity (px per frame, per
   *  frame) of any visible point of the page, outside cuts. A calm move stays
   *  near 1; a path that bends or reverses mid-move, which a viewer sees as
   *  the picture shaking, jumps past 5. */
  maxScreenAccelPx: number;
  /** smoothness: the longest detour of a visible point during one move, as a
   *  fraction of the move (0 = every point travels straight there) */
  maxDetour: number;
  /** max |Δz| per output frame over the final 300ms */
  tailMaxDzPerFrame: number;
  /** final camera z */
  finalZ: number;
  /** max z range across ONE output frame's shutter samples, a camera snap
   *  that lands mid-shutter motion-blurs the whole window across the jump
   *  (one smeared frame); a moving spring spans < 0.01 */
  maxIntraFrameDz: number;
  /** framing: max px of wallpaper exposed on one side of an axis while the
   *  content overflows the canvas on the OTHER side (the window shoved off
   *  one edge with a slab of background on the opposite edge) */
  maxOneSidedWallpaperPx: number;
  /** framing: max px of wallpaper visible on any edge of an axis while the
   *  zoomed content is big enough to cover that axis (z·content ≥ canvas) */
  maxUncoveredWhileCoverablePx: number;
}

export interface FramingMetrics {
  maxOneSidedWallpaperPx: number;
  maxUncoveredWhileCoverablePx: number;
}

/** score every shot the camera RESTS on (moves between shots pass through
 *  frames no shot is composed for) */
export function framingMetrics(plan: RenderPlan): FramingMetrics {
  const { canvasW: W, canvasH: H, content: C } = plan.layout;
  let oneSided = 0;
  let uncovered = 0;
  for (let f = 1; f < plan.frames; f++) {
    const i = f * SUBFRAMES * 3;
    const [z, offX, offY] = plan.camera.slice(i, i + 3) as [number, number, number];
    const p = i - SUBFRAMES * 3;
    const moved = Math.abs(plan.camera[p]! - z) * W + Math.abs(plan.camera[p + 1]! - offX) + Math.abs(plan.camera[p + 2]! - offY);
    if (moved > 0.02) continue;
    const axes: [number, number, number, number][] = [
      // [canvas size, content start, content size, offset]
      [W, C.x, C.w, offX],
      [H, C.y, C.h, offY],
    ];
    for (const [size, start, len, off] of axes) {
      const gapLo = z * start + off; // > 0 = wallpaper showing on that edge
      const gapHi = size - (z * (start + len) + off);
      if (gapLo > 0 && gapHi < 0) oneSided = Math.max(oneSided, gapLo);
      if (gapHi > 0 && gapLo < 0) oneSided = Math.max(oneSided, gapHi);
      if (z * len >= size + 1) uncovered = Math.max(uncovered, gapLo, gapHi);
    }
  }
  return { maxOneSidedWallpaperPx: oneSided, maxUncoveredWhileCoverablePx: uncovered };
}

/** how evenly the page moves on screen (see MotionMetrics) */
export function smoothness(plan: RenderPlan): { maxScreenAccelPx: number; maxDetour: number } {
  const { canvasW: W, canvasH: H, content: C } = plan.layout;
  const cam = (f: number) => plan.camera.slice(f * SUBFRAMES * 3, f * SUBFRAMES * 3 + 3) as [number, number, number];
  const points = [0.1, 0.5, 0.9].flatMap((u) => [0.1, 0.5, 0.9].map((v) => [C.x + u * C.w, C.y + v * C.h] as const));
  let maxScreenAccelPx = 0;
  let maxDetour = 0;
  for (const [px, py] of points) {
    const at = (f: number) => {
      const [z, ox, oy] = cam(f);
      return { z, x: z * px + ox, y: z * py + oy };
    };
    let a = at(0), b = at(1), start = b, path = 0;
    for (let f = 2; f < plan.frames; f++) {
      const c = at(f);
      const cut = Math.abs(c.z - b.z) >= SNAP_DZ || Math.abs(b.z - a.z) >= SNAP_DZ;
      const seen = [a, b, c].every((p) => p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H);
      if (!cut && seen) {
        maxScreenAccelPx = Math.max(maxScreenAccelPx, Math.hypot(c.x - 2 * b.x + a.x, c.y - 2 * b.y + a.y));
      }
      // a move runs between two rests; its path cannot be longer than the
      // straight line by more than rounding, unless it bends
      const step = Math.hypot(c.x - b.x, c.y - b.y);
      if (cut || step < 0.05) {
        const straight = Math.hypot(b.x - start.x, b.y - start.y);
        if (!cut && straight > 60) maxDetour = Math.max(maxDetour, path / straight - 1);
        path = 0;
        start = c;
      } else path += step;
      a = b;
      b = c;
    }
  }
  return { maxScreenAccelPx, maxDetour };
}

/** max on-screen pan per frame outside snaps (see MotionMetrics) */
export function maxPanPxPerFrame(plan: RenderPlan): number {
  const { canvasW: W, canvasH: H } = plan.layout;
  const at = (f: number) => {
    const i = f * SUBFRAMES * 3;
    const z = plan.camera[i]!, offX = plan.camera[i + 1]!, offY = plan.camera[i + 2]!;
    return { z, px: (W / 2 - offX) / z, py: (H / 2 - offY) / z };
  };
  let max = 0;
  let prev = at(0);
  for (let f = 1; f < plan.frames; f++) {
    const cur = at(f);
    if (Math.abs(cur.z - prev.z) < SNAP_DZ) {
      max = Math.max(max, cur.z * Math.hypot(cur.px - prev.px, cur.py - prev.py));
    }
    prev = cur;
  }
  return max;
}

/**
 * Source gaps that are page changes, from the log's evidence: a gap ≥
 * NAV_GAP_MS starting inside a later scene marker's window or a logged
 * navigation's window (the planner's own windows). An unexplained gap is a
 * page change only on a legacy take, and only from UNATTRIBUTED_GAP_MS; on a
 * navigation-logged take it is a stall on the same page, where the camera
 * must NOT cut.
 */
export function navGaps(frameIndex: FrameIndexEntry[], log?: EventLog): { tA: number; tB: number }[] {
  const events = log?.events ?? [];
  const markers = events.filter((e) => e.type === "scene").map((e) => e.t).slice(1);
  const navs = events.filter((e) => e.type === "navigation" && !(log && revealsFramedResult(log, e))).map((e) => e.t);
  const anchored = (tA: number) =>
    markers.some((m) => tA >= m - MARKER_GAP_BEFORE_MS && tA <= m + MARKER_GAP_AFTER_MS) ||
    navs.some((t) => tA >= t - NAV_EVENT_GAP_BEFORE_MS && tA <= t + NAV_EVENT_GAP_AFTER_MS);
  const gaps: { tA: number; tB: number }[] = [];
  for (let i = 1; i < frameIndex.length; i++) {
    const tA = frameIndex[i - 1]!.t_source;
    const tB = frameIndex[i]!.t_source;
    const len = tB - tA;
    if (len < NAV_GAP_MS) continue;
    if (anchored(tA) || (!log?.navigation_logged && len >= UNATTRIBUTED_GAP_MS)) gaps.push({ tA, tB });
  }
  return gaps;
}

export function motionMetrics(log: EventLog, frameIndex: FrameIndexEntry[], plan: RenderPlan): MotionMetrics {
  const frameMs = 1000 / plan.fps;
  const last = plan.frames - 1;
  const frameAt = (t: number) => Math.min(last, Math.max(0, Math.round(t / frameMs)));
  const zAtFrame = (f: number) => plan.camera[f * SUBFRAMES * 3]!;
  const zAt = (t: number) => zAtFrame(frameAt(t));

  const markers = log.events.filter((e) => e.type === "scene").map((e) => e.t);
  const gaps = navGaps(frameIndex, log);

  let maxZAtSceneMarker = 1;
  for (const m of markers.slice(1)) maxZAtSceneMarker = Math.max(maxZAtSceneMarker, zAt(m));

  // first output frame whose floor-held source is the post-gap frame
  const firstFrameShowing = (tB: number) => Math.min(last, Math.ceil(tB / frameMs - 1e-9));
  let maxZAfterNavGap = 1;
  for (const g of gaps) maxZAfterNavGap = Math.max(maxZAfterNavGap, zAtFrame(firstFrameShowing(g.tB)));
  // a logged action-triggered navigation that left no gap: the frame after
  // its commit already shows (or is about to show) the new page
  for (const e of log.events) {
    if (e.type === "navigation" && !revealsFramedResult(log, e)) maxZAfterNavGap = Math.max(maxZAfterNavGap, zAtFrame(Math.min(last, frameAt(e.t) + 1)));
  }

  // each scene's first NEW frame: the take head for scene 1; for later scenes
  // the first frame after the nav gap attributed to the marker (or the marker
  // itself when the scene change did not reload)
  const sceneStarts = markers.map((m, i) => {
    if (i === 0) return 0;
    const g = gaps.find((g) => g.tA >= m - MARKER_GAP_BEFORE_MS && g.tA <= m + MARKER_GAP_AFTER_MS);
    return g ? g.tB : m;
  });
  const wideRestMs = sceneStarts.map((s) => {
    let f = firstFrameShowing(s);
    const f0 = f;
    while (f <= last && zAtFrame(f) <= WIDE_Z) f++;
    return (f - f0) * frameMs;
  });

  const isBeat = (e: EventLog["events"][number]): e is Extract<EventLog["events"][number], { type: Beat }> =>
    e.type === "click" || e.type === "type" || e.type === "hover";
  const beatTimes = log.events.filter(isBeat).map((e) => e.t);
  const nextBeatAfter = (t: number) => beatTimes.find((b) => b > t) ?? Infinity;
  /** fraction of the punch done at the event, or null when it never punched */
  const arrival = (t: number): number | null => {
    const f = frameAt(t);
    // the punch's settled zoom: the peak within 1s after the event, but never
    // reaching into the NEXT beat's lead-in (that zoom is not ours)
    const windowEnd = Math.min(t + 1000, nextBeatAfter(t) - NEXT_LEAD_GUARD_MS);
    let target = zAtFrame(f);
    for (let g = f; g <= frameAt(windowEnd); g++) target = Math.max(target, zAtFrame(g));
    if (target - 1 < 0.02) return null; // never punched: skipped, reported by the plan
    return (zAtFrame(f) - 1) / (target - 1);
  };
  const reveals = new Set(planTake(log, frameIndex).diagnostics.beats.filter((b) => b.framed && b.reveal).map((b) => b.t));
  const arrivals = (kind: Beat) => log.events.filter((e) => e.type === kind).map((e) => (reveals.has(e.t) ? null : arrival(e.t)));
  const minOf = (a: (number | null)[]) => {
    const punched = a.filter((x): x is number => x !== null);
    return punched.length ? Math.min(...punched) : 1;
  };
  const clickArrival = arrivals("click");
  const typeArrival = arrivals("type");
  const hoverArrival = arrivals("hover");

  let maxLateRise = 0;
  for (const t of beatTimes) {
    if (reveals.has(t)) continue;
    const end = Math.min(t + 400, nextBeatAfter(t) - ZOOM_LEAD_MS, last * frameMs);
    if (end - t < 80) continue;
    maxLateRise = Math.max(maxLateRise, zAt(end) - zAt(t));
  }

  const { canvasW: W, canvasH: H, content: C } = plan.layout;
  const view = (f: number): [number, number, number] => {
    const i = f * SUBFRAMES * 3;
    return [plan.camera[i]!, plan.camera[i + 1]!, plan.camera[i + 2]!];
  };
  let minRevealProgress = 1;
  for (const t of reveals) {
    const settledAt = Math.min(t + 1700, nextBeatAfter(t) - ZOOM_LEAD_MS);
    if (settledAt < t + REVEAL_DELAY_MS + ARRIVE_MS) continue; // the next beat takes over first
    const state = (x: number) => {
      const [z, ox, oy] = view(frameAt(x));
      return [ox, oy, z * 1000] as const;
    };
    const [from, at, to] = [state(t), state(t + REVEAL_DELAY_MS + ARRIVE_MS), state(settledAt)];
    const dist = (a: readonly number[], b: readonly number[]) => Math.hypot(...a.map((v, i) => v - b[i]!));
    const whole = dist(from, to);
    if (whole > 20) minRevealProgress = Math.min(minRevealProgress, 1 - dist(at, to) / whole);
  }
  let maxPressOffscreenPx = 0;
  for (const e of log.events) {
    if (e.type !== "click" && e.type !== "type") continue;
    const [z, ox, oy] = view(frameAt(e.t));
    const s = C.w / log.viewport.width;
    const x = z * (C.x + (e.bbox[0] + e.bbox[2] / 2) * s) + ox;
    const y = z * (C.y + (e.bbox[1] + e.bbox[3] / 2) * s) + oy;
    maxPressOffscreenPx = Math.max(maxPressOffscreenPx, -x, x - W, -y, y - H);
  }

  let tailMaxDzPerFrame = 0;
  for (let f = Math.max(1, last - Math.round(300 / frameMs)); f <= last; f++) {
    tailMaxDzPerFrame = Math.max(tailMaxDzPerFrame, Math.abs(zAtFrame(f) - zAtFrame(f - 1)));
  }

  let maxIntraFrameDz = 0;
  for (let f = 0; f < plan.frames; f++) {
    let lo = Infinity, hi = -Infinity;
    for (let s = 0; s < SUBFRAMES; s++) {
      const z = plan.camera[(f * SUBFRAMES + s) * 3]!;
      lo = Math.min(lo, z);
      hi = Math.max(hi, z);
    }
    maxIntraFrameDz = Math.max(maxIntraFrameDz, hi - lo);
  }

  return {
    maxZAtSceneMarker,
    maxIntraFrameDz,
    maxZAfterNavGap,
    minWideRestMs: Math.min(...wideRestMs),
    wideRestMs,
    clickArrival,
    typeArrival,
    hoverArrival,
    minClickArrival: minOf(clickArrival),
    minTypeArrival: minOf(typeArrival),
    minHoverArrival: minOf(hoverArrival),
    maxLateRise,
    minRevealProgress,
    maxPressOffscreenPx,
    maxPanPxPerFrame: maxPanPxPerFrame(plan),
    ...smoothness(plan),
    tailMaxDzPerFrame,
    finalZ: zAtFrame(last),
    ...framingMetrics(plan),
  };
}

/** deterministic irregular source cadence: mean `intervalMs`, ±jitter */
export function sourceFrames(fromMs: number, toMs: number, intervalMs: number, seed = 7): FrameIndexEntry[] {
  let s = seed >>> 0 || 1;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const out: FrameIndexEntry[] = [];
  for (let t = fromMs; t <= toMs; t += intervalMs * (0.6 + rnd() * 0.8)) {
    out.push({ file: "", t_source: Math.round(t * 1000) / 1000 });
  }
  return out;
}

export function numberFrames(entries: FrameIndexEntry[]): FrameIndexEntry[] {
  return entries.map((e, i) => ({ ...e, file: `frames/${String(i).padStart(6, "0")}.jpg` }));
}
