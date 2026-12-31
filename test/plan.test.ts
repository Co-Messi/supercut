import { describe, expect, it } from "vitest";
import { assessSkew, musicFilterChain } from "../src/render/index.js";
import { SETTLE_MS } from "../src/capture/executor.js";
import {
  buildRenderPlan,
  defaultLayout,
  FADE_IN_MS,
  FADE_OUT_MS,
  planTake,
  SPA_RESULT_WINDOW_MS,
  SUBFRAMES,
} from "../src/render/plan.js";
import type { EventLog } from "../src/schema/index.js";

const viewport = { width: 1920, height: 1080, dpr: 2 };

/** where a canvas point is on screen at a camera sample (an index into plan.camera) */
const onScreen = (plan: { camera: number[] }, i: number, p: { x: number; y: number }) => ({
  x: plan.camera[i]! * p.x + plan.camera[i + 1]!,
  y: plan.camera[i]! * p.y + plan.camera[i + 2]!,
});

function makeLog(events: EventLog["events"], extra: Partial<EventLog> = {}): EventLog {
  return { version: 0, viewport, fps: 60, events, ...extra };
}

const frameIndex = Array.from({ length: 100 }, (_, i) => ({
  file: `frames/${String(i).padStart(6, "0")}.png`,
  t_source: i * 33, // ~30fps source (damage-driven capture is irregular)
}));

const clickLog = makeLog([
  { t: 1000, type: "scene", name: "s1", priority: 1 },
  { t: 1500, type: "click", bbox: [600, 300, 200, 60], selector: "#cta", point: [700, 330] },
  {
    t: 0,
    type: "cursor_path",
    points: [
      [0, 960, 980],
      [1500, 700, 330],
    ],
  },
]);

describe("buildRenderPlan", () => {
  it("is deterministic: same inputs → identical plan", () => {
    const a = buildRenderPlan(clickLog, frameIndex);
    const b = buildRenderPlan(clickLog, frameIndex);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("maps output frames to source frames by floor-hold (previous frame held)", () => {
    const plan = buildRenderPlan(clickLog, frameIndex);
    // output frame at t=0 → source 0; t=100ms (frame 6) → source with t_source ≤ 100 → idx 3 (99ms)
    expect(plan.sourceByFrame[0]).toBe(0);
    expect(plan.sourceByFrame[6]).toBe(3);
    // never points past the last captured frame
    expect(Math.max(...plan.sourceByFrame)).toBeLessThanOrEqual(frameIndex.length - 1);
  });

  it("camera establishes at z=1, zooms toward the click, and returns to overview", () => {
    const plan = buildRenderPlan(clickLog, frameIndex);
    const zAt = (frame: number) => plan.camera[(frame * SUBFRAMES) * 3]!;
    // establishing shot: wide through the take's opening (t=300ms ≈ frame 18)
    expect(zAt(10)).toBeCloseTo(1, 1);
    // still ~wide when the punch window opens (establish ends at 900ms ≈ frame 54)
    expect(zAt(54)).toBeLessThan(1.1);
    // near full zoom once the punch has settled (t≈2100ms ≈ frame 126)
    expect(zAt(126)).toBeGreaterThan(1.4);
    // returned to overview by the end (dwell 1200 + settle)
    expect(zAt(plan.frames - 1)).toBeLessThan(1.08);
  });

  it("zoom focus lands near the click target, not canvas center", () => {
    const plan = buildRenderPlan(clickLog, frameIndex);
    const layout = defaultLayout(viewport);
    const s = layout.content.w / viewport.width;
    const expected = { x: layout.content.x + 700 * s, y: layout.content.y + 330 * s };
    const i = 126 * SUBFRAMES * 3; // punch settled (see camera test above)
    // as near the middle of the frame as the window's edges allow
    const at = onScreen(plan, i, expected);
    expect(Math.abs(at.x - 960)).toBeLessThan(200);
    expect(Math.abs(at.y - 540)).toBeLessThan(200);
  });

  it("interpolates the cursor between path points and pulses on click", () => {
    const plan = buildRenderPlan(clickLog, frameIndex);
    const layout = defaultLayout(viewport);
    const s = layout.content.w / viewport.width;
    // halfway through the move (t=750ms ≈ frame 45): between start and target
    const midX = plan.cursor[45 * 3]!;
    const startX = layout.content.x + 960 * s;
    const endX = layout.content.x + 700 * s;
    expect(midX).toBeLessThan(startX);
    expect(midX).toBeGreaterThan(endX);
    // pulse fires right after the click (t=1517ms ≈ frame 91) and decays
    // (window: 1500..1850ms; frame 112 = 1867ms is the first fully past it)
    expect(plan.cursor[91 * 3 + 2]!).toBeGreaterThan(0.8);
    expect(plan.cursor[112 * 3 + 2]!).toBe(0);
  });

  it("covers the full take: frames extend past the last event dwell", () => {
    const plan = buildRenderPlan(clickLog, frameIndex);
    // take runs to the last source frame (3267ms) + tail 600 → ≥ 216 frames,
    // comfortably past the click's dwell (ends 1500 + 1200)
    expect(plan.frames).toBeGreaterThanOrEqual(216);
  });

  it("rejects an empty frame index loudly", () => {
    expect(() => buildRenderPlan(clickLog, [])).toThrow(/empty frame index/);
  });
});

describe("frame-the-result (4b): camera prefers focus_bbox", () => {
  // a type into a tiny input at the top-right that PRODUCES a large central
  // result region, the camera must hold on the result, not the input box.
  const focusLog = makeLog([
    { t: 1000, type: "scene", name: "s1", priority: 1 },
    {
      t: 1500,
      type: "type",
      bbox: [1740, 40, 160, 40], // the input, top-right corner
      focus_bbox: [360, 240, 1200, 700], // the result region, center → (960, 590)
      selector: "#q",
      textLen: 4,
    },
    { t: 0, type: "cursor_path", points: [[0, 960, 980], [1500, 1820, 60]] },
  ]);

  it("frames the result region center, not the interaction bbox", () => {
    const plan = buildRenderPlan(focusLog, frameIndex);
    const layout = defaultLayout(viewport);
    const s = layout.content.w / viewport.width;
    // the input is out of the result's shot, so the camera leaves for the
    // result 120ms after typing ends (1500ms) and has settled by ~2800ms
    const i = 168 * SUBFRAMES * 3;
    // the whole result region is on screen
    const a = onScreen(plan, i, { x: layout.content.x + 360 * s, y: layout.content.y + 240 * s });
    const b = onScreen(plan, i, { x: layout.content.x + 1560 * s, y: layout.content.y + 940 * s });
    expect(Math.min(a.x, a.y)).toBeGreaterThanOrEqual(0);
    expect(b.x).toBeLessThanOrEqual(layout.canvasW);
    expect(b.y).toBeLessThanOrEqual(layout.canvasH);
  });

  const clickWith = (focus: [number, number, number, number], bbox: [number, number, number, number]) =>
    makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 1500, type: "click", bbox, focus_bbox: focus, selector: "#q", point: [bbox[0] + bbox[2] / 2, bbox[1] + bbox[3] / 2] },
    ]);

  it("fits a large region to the canvas: all of it on screen, filling most of the frame", () => {
    const layout = defaultLayout(viewport);
    const s = layout.content.w / viewport.width;
    const plan = buildRenderPlan(clickWith([160, 90, 1600, 900], [900, 300, 100, 40]), frameIndex);
    const z = plan.camera[150 * SUBFRAMES * 3]!;
    const fill = Math.max((z * 1600 * s) / layout.canvasW, (z * 900 * s) / layout.canvasH);
    expect(fill).toBeLessThanOrEqual(1);
    expect(fill).toBeGreaterThan(0.9);
  });

  it("pushes in on a result that fills the page: the window covers only part of the canvas at rest", () => {
    const { plan, diagnostics } = planTake(clickWith([0, 0, 1920, 1080], [900, 300, 100, 40]), frameIndex);
    expect(diagnostics.beats[0]).toMatchObject({ framed: true, target: "result" });
    expect(plan.camera[150 * SUBFRAMES * 3]!).toBeGreaterThan(1.1);
  });

  it("frames the on-screen part of a result taller than the page", () => {
    const { diagnostics } = planTake(clickWith([600, 640, 700, 4000], [900, 700, 100, 40]), frameIndex);
    expect(diagnostics.beats[0]).toMatchObject({ framed: true, target: "result" });
    expect(diagnostics.beats[0]!.z!).toBeGreaterThan(1.4);
  });

  it("holds on the payoff longer than a plain interaction (FOCUS_DWELL)", () => {
    const longIndex = Array.from({ length: 600 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: i * 16,
    }));
    const plan = buildRenderPlan(focusLog, longIndex);
    const zAt = (frame: number) => plan.camera[(frame * SUBFRAMES) * 3]!;
    // event t=1500ms ≈ frame 90; focus dwell 2400ms holds the payoff to ~3900ms.
    // ~1800ms after the event (frame 198) it's still framed, a plain dwell
    // (1200ms) would already be releasing by now.
    expect(zAt(198)).toBeGreaterThan(1.3);
    // and it has glided back to a relaxed overview by ~3000ms after (frame
    // 270): the closest result shot is tighter than a control's, so the same
    // spring needs a little longer to get back
    expect(zAt(270)).toBeLessThan(1.1);
  });
});

describe("framing: establishing shots, size-aware zoom, spatial merging", () => {
  it("opens each scene wide: z≈1 during the second scene's establishing window", () => {
    const log = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 1500, type: "click", bbox: [600, 300, 200, 60], selector: "#a", point: [700, 330] },
      { t: 8000, type: "scene", name: "s2", priority: 2 },
      { t: 9500, type: "click", bbox: [600, 300, 200, 60], selector: "#b", point: [700, 330] },
    ]);
    const idx = Array.from({ length: 700 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: i * 17,
    }));
    const plan = buildRenderPlan(log, idx);
    const zAt = (frame: number) => plan.camera[(frame * SUBFRAMES) * 3]!;
    // a scene change is a cut to a different page: the camera is fully wide
    // before it, never gliding at z=1.1 on scene 1's stale focus up to the
    // marker (a target that is about to disappear)
    expect(zAt(Math.round(6000 / (1000 / 60)))).toBeLessThan(1.02);
    expect(zAt(Math.round(8000 / (1000 / 60)))).toBeLessThan(1.02);
    // the second scene OPENS wide: midway through its establishing shot
    expect(zAt(Math.round(8450 / (1000 / 60)))).toBeLessThan(1.06);
    // then punches back in for its click
    expect(zAt(Math.round(10600 / (1000 / 60)))).toBeGreaterThan(1.4);
  });

  it("never punches 1.42 into a full-width hero: plain-bbox zoom is size-aware", () => {
    const hero = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 1500, type: "click", bbox: [0, 100, 1920, 600], selector: "#hero", point: [960, 400] },
    ]);
    const plan = buildRenderPlan(hero, frameIndex);
    const zAt = (frame: number) => plan.camera[(frame * SUBFRAMES) * 3]!;
    // a viewport-wide target fits at z ≤ 1 → stays at overview
    for (let f = 0; f < plan.frames; f += 10) expect(zAt(f)).toBeLessThan(1.05);
  });

  it("mid-size targets get a fitted punch between 1 and the max", () => {
    const mid = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 1500, type: "click", bbox: [400, 300, 1200, 400], selector: "#panel", point: [960, 500] },
    ]);
    const plan = buildRenderPlan(mid, frameIndex);
    const zAt = (frame: number) => plan.camera[(frame * SUBFRAMES) * 3]!;
    const z = zAt(150); // settled well after the punch opens
    expect(z).toBeGreaterThan(1.2);
    expect(z).toBeLessThan(1.42);
  });

  it("merges only nearby beats: far-apart targets widen out between punches", () => {
    const idx = Array.from({ length: 600 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: i * 17,
    }));
    const at = (bbox: [number, number, number, number], point: [number, number]) =>
      makeLog([
        { t: 0, type: "scene", name: "s1", priority: 1 },
        { t: 1500, type: "click", bbox: [50, 50, 100, 40], selector: "#a", point: [100, 70] },
        { t: 5500, type: "click", bbox, selector: "#b", point },
      ]);
    const near = buildRenderPlan(at([300, 200, 100, 40], [350, 220]), idx);
    const far = buildRenderPlan(at([1700, 900, 100, 40], [1750, 920]), idx);
    const zAt = (plan: typeof near, frame: number) => plan.camera[(frame * SUBFRAMES) * 3]!;
    // midpoint of the gap between the two punches (~4000ms ≈ frame 240)
    const zNear = zAt(near, 240);
    const zFar = zAt(far, 240);
    expect(zNear).toBeGreaterThan(1.35); // bridged: camera stays punched-in
    expect(zFar).toBeLessThan(1.3); // far: camera widens between beats
  });

  it("a long focus dwell overlapping a later far beat never drags the camera back", () => {
    // focus beat top-left at t=2000 (FOCUS_DWELL 2400 → would run to 4400)
    // overlaps a far plain click at t=4000 (dwell ends 5200): after beat 2's
    // dwell, the camera must settle out, not re-punch across the page to
    // beat 1's stale target
    const log = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      {
        t: 2000, type: "click", bbox: [60, 60, 120, 40], selector: "#a", point: [120, 80],
        focus_bbox: [40, 40, 400, 300],
      },
      { t: 4000, type: "click", bbox: [1700, 900, 120, 40], selector: "#b", point: [1760, 920] },
    ]);
    const idx = Array.from({ length: 600 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: i * 17,
    }));
    const plan = buildRenderPlan(log, idx);
    const layout = defaultLayout(viewport);
    const s = layout.content.w / viewport.width;
    const beat1 = { x: layout.content.x + 240 * s, y: layout.content.y + 100 * s };
    const beat2 = { x: layout.content.x + 1760 * s, y: layout.content.y + 920 * s };
    const camAt = (tMs: number) => {
      const f = Math.round(tMs / (1000 / 60));
      const i = f * SUBFRAMES * 3;
      return { z: plan.camera[i]!, beat1: onScreen(plan, i, beat1), beat2: onScreen(plan, i, beat2) };
    };
    // during beat 2 the camera is on beat 2's side of the page
    expect(camAt(5200).beat2.x).toBeLessThan(layout.canvasW);
    expect(camAt(5200).beat1.x).toBeLessThan(layout.canvasW / 4);
    // after beat 2's dwell: it settles (z falls) and NEVER pans back to beat 1
    for (let t = 5600; t <= 9000; t += 200) {
      expect(Math.abs(camAt(t).beat1.x - layout.canvasW / 2)).toBeGreaterThan(200);
    }
    expect(camAt(9000).z).toBeLessThan(1.1); // settling wide, not re-punched
  });
});

describe("source mapping: floor-hold, never a double exposure", () => {
  // Two DIFFERENT source frames mixed at partial weight is a double exposure
  // (cross-blending every short gap ghosts a large share of a sub-60fps
  // take's frames; a crossfade at a navigation superimposes two pages). The
  // plan has no pixels to prove two frames near-identical, and blending
  // near-identical frames is a visual no-op, so every gap is floor-held and a
  // page change is a clean cut. The blend lane stays in the plan (all -1/0)
  // for the host page contract.
  const gapIndex = [
    ...Array.from({ length: 121 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: Math.round(i * (2000 / 120)),
    })),
    ...Array.from({ length: 60 }, (_, i) => ({
      file: `frames/${String(121 + i).padStart(6, "0")}.png`,
      t_source: 3000 + Math.round(i * (2000 / 120)),
    })),
  ];
  const frameMs = 1000 / 60;
  const at = (plan: ReturnType<typeof buildRenderPlan>, tMs: number) => {
    const f = Math.round(tMs / frameMs);
    return { src: plan.sourceByFrame[f]!, srcB: plan.blend[f * 2]!, k: plan.blend[f * 2 + 1]! };
  };

  it("holds the last frame across a short residual gap instead of dissolving", () => {
    const shortGapIndex = [
      ...gapIndex.slice(0, 121),
      ...Array.from({ length: 60 }, (_, i) => ({
        file: `frames/${String(121 + i).padStart(6, "0")}.png`,
        t_source: 2400 + Math.round(i * (2000 / 120)),
      })),
    ];
    const log = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 500, type: "click", bbox: [600, 300, 200, 60], selector: "#a", point: [700, 330] },
    ]);
    const plan = buildRenderPlan(log, shortGapIndex);
    for (const t of [2100, 2300]) {
      expect(at(plan, t)).toEqual({ src: 120, srcB: -1, k: 0 });
    }
    // the next source takes over exactly when it exists
    expect(at(plan, 2420).src).toBe(121);
  });

  it("a navigation gap holds the old page, then cuts cleanly to the new one", () => {
    const log = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 500, type: "click", bbox: [600, 300, 200, 60], selector: "#a", point: [700, 330] },
      { t: 1990, type: "scene", name: "s2", priority: 2 },
    ]);
    const plan = buildRenderPlan(log, gapIndex);
    for (const t of [2200, 2500, 2800, 2980]) expect(at(plan, t)).toEqual({ src: 120, srcB: -1, k: 0 });
    expect(at(plan, 3010).src).toBe(121);
  });

  it("an irregular sub-60fps source never blends", () => {
    const log = makeLog([{ t: 0, type: "scene", name: "s1", priority: 1 }]);
    const irregular = Array.from({ length: 200 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: Math.round(i * 25.6 + (i % 3) * 7),
    }));
    const plan = buildRenderPlan(log, irregular);
    for (let f = 0; f < plan.frames; f++) expect(plan.blend[f * 2]).toBe(-1);
  });

  it("dense 60fps capture (~17ms spacing) never blends", () => {
    const log = makeLog([{ t: 0, type: "scene", name: "s1", priority: 1 }]);
    const dense = Array.from({ length: 200 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: Math.round(i * 16.7),
    }));
    const plan = buildRenderPlan(log, dense);
    for (let f = 0; f < plan.frames; f++) expect(plan.blend[f * 2]).toBe(-1);
  });
});

describe("scene boundaries: cuts, snaps, tail and fades", () => {
  const frameMs = 1000 / 60;
  const zAtT = (plan: ReturnType<typeof buildRenderPlan>, t: number) =>
    plan.camera[Math.round(t / frameMs) * SUBFRAMES * 3]!;
  const idxWithGap = (gapFrom: number, gapTo: number, end: number) =>
    Array.from({ length: Math.ceil(end / 17) }, (_, i) => i * 17)
      .filter((t) => t <= gapFrom || t >= gapTo)
      .map((t, i) => ({ file: `frames/${String(i).padStart(6, "0")}.jpg`, t_source: t }));

  it("never bridges a punch across a click-triggered navigation gap", () => {
    // two nearby small targets 2.5s apart would bridge into one held zoom,
    // but a source gap (the page reloaded) lies between them. The recorder
    // logs the navigation; its 400ms gap is then the cut (an UNLOGGED gap
    // this short would be a capture hiccup, see the stall test below)
    const log = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 1600, type: "click", bbox: [600, 300, 120, 40], selector: "#a", point: [660, 320] },
      { t: 2450, type: "navigation" },
      { t: 4400, type: "click", bbox: [640, 320, 120, 40], selector: "#b", point: [700, 340] },
    ]);
    const plan = buildRenderPlan(log, idxWithGap(2500, 2900, 7000));
    // camera wide on the first new-page frame and through its establishing read
    expect(zAtT(plan, 2910)).toBeLessThan(1.02);
    expect(zAtT(plan, 3300)).toBeLessThan(1.02);
    // and still punches for the click on the new page, arriving on time
    expect(zAtT(plan, 4400)).toBeGreaterThan(1.3);
  });

  it("cuts wide at a click-triggered navigation even when capture never paused", () => {
    // a fast local navigation keeps frames flowing (paint holding), no source
    // gap to detect. The recorder logs the page change; the camera must not
    // zoom into the old page's link and carry that zoom onto the new page.
    const log = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 2000, type: "click", bbox: [1700, 20, 120, 30], selector: "#nav", point: [1760, 35] },
      { t: 2110, type: "navigation" },
      { t: 4400, type: "click", bbox: [600, 300, 120, 40], selector: "#b", point: [660, 320] },
    ]);
    const plan = buildRenderPlan(log, idxWithGap(99999, 99999, 7000));
    // no punch on the navigating click: wide from before it through the new
    // page's establishing read
    for (let t = 1000; t <= 2110 + 800; t += 50) expect(zAtT(plan, t)).toBeLessThan(1.02);
    // the new page's first click still gets its punch, on time
    expect(zAtT(plan, 4400)).toBeGreaterThan(1.3);
  });

  it("a short capture stall is not a page change: no snap, the punch is kept", () => {
    // a 300ms hiccup mid-shot on a slow machine, with no scene marker and no
    // logged navigation: the same page is still showing, so a snap to wide
    // would be exactly the jump this planner exists to avoid
    const log = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 2000, type: "click", bbox: [600, 300, 120, 40], selector: "#a", point: [660, 320] },
      { t: 3300, type: "click", bbox: [640, 320, 120, 40], selector: "#b", point: [700, 340] },
    ]);
    const plan = buildRenderPlan(log, idxWithGap(2300, 2600, 6000));
    const z = (f: number) => plan.camera[f * SUBFRAMES * 3]!;
    // no discontinuity anywhere in the camera track
    for (let f = 1; f < plan.frames; f++) expect(Math.abs(z(f) - z(f - 1))).toBeLessThan(0.05);
    // held punched-in through the stall and on for the second click
    expect(zAtT(plan, 2450)).toBeGreaterThan(1.3);
    expect(zAtT(plan, 3300)).toBeGreaterThan(1.3);
  });

  describe("navigation_logged takes: only logged page changes cut", () => {
    // a click whose app then runs a 600ms main-thread task (chart layout,
    // results render): rAF stops, so does the screencast. Same page, a long
    // frame gap, no navigation logged.
    const stallLog = (extra: Partial<EventLog>) =>
      makeLog(
        [
          { t: 0, type: "scene", name: "s1", priority: 1 },
          {
            t: 3000, type: "click", bbox: [920, 500, 90, 40], selector: "#run", point: [965, 520],
            focus_bbox: [400, 300, 1100, 500], focus_source: "llm",
          },
        ],
        extra,
      );
    const stallIdx = idxWithGap(3000, 3600, 7000);

    it("a 600ms same-page stall after a focused click keeps the payoff punch", () => {
      const plan = buildRenderPlan(stallLog({ navigation_logged: true }), stallIdx);
      // arrived by the click, held through the stall and the payoff dwell
      expect(zAtT(plan, 3000)).toBeGreaterThan(1.35);
      expect(zAtT(plan, 3300)).toBeGreaterThan(1.35);
      expect(zAtT(plan, 3700)).toBeGreaterThan(1.35);
      expect(zAtT(plan, 5000)).toBeGreaterThan(1.35);
      // no snap anywhere: the camera track is continuous
      const z = (f: number) => plan.camera[f * SUBFRAMES * 3]!;
      for (let f = 1; f < plan.frames; f++) expect(Math.abs(z(f) - z(f - 1))).toBeLessThan(0.05);
      // the frame before the stall is held until the next one exists
      const held = plan.sourceByFrame[Math.round(3300 / frameMs)]!;
      expect(stallIdx[held]!.t_source).toBeLessThanOrEqual(3000);
    });

    it("the same log without the declaration keeps the legacy gap inference (a cut, no punch)", () => {
      const plan = buildRenderPlan(stallLog({}), stallIdx);
      for (let t = 2000; t <= 5000; t += 100) expect(zAtT(plan, t)).toBeLessThan(1.02);
    });

    it("a stall inside a same-URL scene's opening window is not that scene's reload", () => {
      // scene 2 enters on the same URL (no reload, no gap at its marker); its
      // payoff click stalls the page 1.7s later, well inside the window where
      // a marker's reload gap may start. The executor reloads BEFORE a scene's
      // first action, so a gap after that action cannot be the reload.
      const log = makeLog(
        [
          { t: 0, type: "scene", name: "s1", priority: 1 },
          { t: 4000, type: "scene", name: "s2", priority: 2 },
          {
            t: 5600, type: "click", bbox: [920, 500, 90, 40], selector: "#run", point: [965, 520],
            focus_bbox: [400, 300, 1100, 500], focus_source: "llm",
          },
        ],
        { navigation_logged: true },
      );
      const plan = buildRenderPlan(log, idxWithGap(5700, 6300, 9000));
      expect(zAtT(plan, 5600)).toBeGreaterThan(1.35);
      expect(zAtT(plan, 6400)).toBeGreaterThan(1.35);
      const z = (f: number) => plan.camera[f * SUBFRAMES * 3]!;
      for (let f = 1; f < plan.frames; f++) expect(Math.abs(z(f) - z(f - 1))).toBeLessThan(0.05);
    });

    it("a logged navigation that left a gap still cuts", () => {
      const log = makeLog(
        [
          { t: 0, type: "scene", name: "s1", priority: 1 },
          { t: 1600, type: "click", bbox: [600, 300, 120, 40], selector: "#a", point: [660, 320] },
          { t: 2450, type: "navigation" },
          { t: 4400, type: "click", bbox: [640, 320, 120, 40], selector: "#b", point: [700, 340] },
        ],
        { navigation_logged: true },
      );
      const plan = buildRenderPlan(log, idxWithGap(2500, 2900, 7000));
      expect(zAtT(plan, 2910)).toBeLessThan(1.02);
      expect(zAtT(plan, 3300)).toBeLessThan(1.02);
      expect(zAtT(plan, 4400)).toBeGreaterThan(1.3);
    });

    it("a scene reload gap still cuts", () => {
      const log = makeLog(
        [
          { t: 0, type: "scene", name: "s1", priority: 1 },
          { t: 1500, type: "click", bbox: [600, 300, 120, 40], selector: "#a", point: [660, 320] },
          { t: 4000, type: "scene", name: "s2", priority: 2 },
        ],
        { navigation_logged: true },
      );
      const plan = buildRenderPlan(log, idxWithGap(4000, 4400, 7000));
      expect(zAtT(plan, 4000)).toBeLessThan(1.02);
      expect(zAtT(plan, 4450)).toBeLessThan(1.02);
    });
  });

  it("an SPA route change (kind spa) is a page change: wide at the change, no punch dwelling on the old route", () => {
    for (const extra of [{}, { navigation_logged: true }]) {
      const log = makeLog(
        [
          { t: 0, type: "scene", name: "s1", priority: 1 },
          { t: 2000, type: "click", bbox: [600, 300, 120, 40], selector: "#tab", point: [660, 320] },
          { t: 2350, type: "navigation", kind: "spa" },
          { t: 4600, type: "click", bbox: [600, 300, 120, 40], selector: "#b", point: [660, 320] },
        ],
        extra,
      );
      const plan = buildRenderPlan(log, idxWithGap(99999, 99999, 7500));
      // the route's first frame and its establishing read are wide
      for (let t = 2350 + frameMs; t <= 2350 + 800; t += 50) expect(zAtT(plan, t)).toBeLessThan(1.02);
      // the new route's own beat still punches
      expect(zAtT(plan, 4600)).toBeGreaterThan(1.3);
    }
  });

  it("an SPA route change that reveals its beat's framed result keeps the payoff punch", () => {
    // a list item opens its detail route: the recorder read the beat's result
    // region after the route changed, so the punch frames the new route's
    // result instead of cutting wide and dropping the payoff
    for (const extra of [{}, { navigation_logged: true }]) {
      for (const navAt of [2010, 2060, 2000 + SPA_RESULT_WINDOW_MS]) {
        const log = makeLog(
          [
            { t: 0, type: "scene", name: "s1", priority: 1 },
            { t: 2000, type: "click", bbox: [100, 300, 200, 40], selector: "#item-2", point: [200, 320], focus_bbox: [700, 200, 600, 500] },
            { t: navAt, type: "navigation", kind: "spa" },
          ],
          extra,
        );
        const { plan, diagnostics } = planTake(log, idxWithGap(99999, 99999, 7000));
        expect(diagnostics.beats[0]).toMatchObject({ framed: true, target: "result" });
        expect(diagnostics.boundaries).toEqual([]);
        // framed through the route change and its dwell
        for (const t of [navAt + frameMs, 3000, 4000]) expect(zAtT(plan, t)).toBeGreaterThan(1.3);
      }
    }
    // later than the result was read, or after a beat that frames only its
    // control (or a full page load): the route change still cuts wide
    const cases: [number, Record<string, unknown>, "spa" | "document"][] = [
      [2000 + SPA_RESULT_WINDOW_MS + 50, { focus_bbox: [700, 200, 600, 500] }, "spa"],
      [2060, {}, "spa"],
      [2060, { focus_bbox: [700, 200, 600, 500] }, "document"],
      // the recorder's changed-region guess is read on its own clock, maybe
      // before the route changed
      [2060, { focus_bbox: [700, 200, 600, 500], focus_source: "mutation" }, "spa"],
    ];
    for (const [navAt, focus, kind] of cases) {
      const log = makeLog([
        { t: 0, type: "scene", name: "s1", priority: 1 },
        { t: 2000, type: "click", bbox: [100, 300, 200, 40], selector: "#item-2", point: [200, 320], ...focus },
        { t: navAt, type: "navigation", kind },
      ]);
      const { plan, diagnostics } = planTake(log, idxWithGap(99999, 99999, 7000));
      expect(diagnostics.boundaries.map((b) => b.source)).toEqual(["navigation"]);
      expect(zAtT(plan, navAt + frameMs)).toBeLessThan(1.02);
    }
  });

  it("the SPA result window matches when the recorder reads a beat's result", () => {
    // the recorder settles SETTLE_MS after an action before it reads the
    // focus_selector region, so a route change inside the window came first
    expect(SPA_RESULT_WINDOW_MS).toBe(SETTLE_MS);
  });

  it("skips a punch that could only land after the click", () => {
    // a click 500ms into a new page: the establishing shot owns the opening,
    // so there is no time to arrive, no late zoom chasing the click
    const log = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 500, type: "click", bbox: [600, 300, 120, 40], selector: "#a", point: [660, 320] },
    ]);
    const plan = buildRenderPlan(log, idxWithGap(99999, 99999, 3000));
    for (let t = 0; t < 3000; t += 50) expect(zAtT(plan, t)).toBeLessThan(1.02);
  });

  it("extends the take until the camera has settled, with at least 1s of tail", () => {
    const log = makeLog([
      { t: 0, type: "scene", name: "s1", priority: 1 },
      { t: 1600, type: "click", bbox: [600, 300, 120, 40], selector: "#a", point: [660, 320] },
    ]);
    const idx = idxWithGap(99999, 99999, 2000); // footage ends right after the click
    const plan = buildRenderPlan(log, idx);
    const endMs = plan.frames * frameMs;
    expect(endMs).toBeGreaterThanOrEqual(1600 + 1200 + 1000);
    const z = (f: number) => plan.camera[f * SUBFRAMES * 3]!;
    for (let f = plan.frames - 18; f < plan.frames; f++) {
      expect(Math.abs(z(f) - z(f - 1))).toBeLessThan(1e-4);
    }
  });

  it("declares picture fades that match the music fades", () => {
    const long = Array.from({ length: 600 }, (_, i) => ({ file: `frames/${String(i).padStart(6, "0")}.jpg`, t_source: i * 17 }));
    const plan = buildRenderPlan(clickLog, long);
    expect(plan.fade).toEqual({ inFrames: Math.round(FADE_IN_MS / frameMs), outFrames: Math.round(FADE_OUT_MS / frameMs) });
    expect(musicFilterChain(10)).toContain(`afade=t=in:st=0:d=${FADE_IN_MS / 1000}`);
    expect(musicFilterChain(10)).toContain(`d=${FADE_OUT_MS / 1000}`);
  });
});

describe("plan input bounds", () => {
  it("throws on a corrupt huge timestamp instead of allocating the moon", () => {
    const evil = makeLog([
      { t: 99_999_999, type: "scene", name: "x", priority: 1 },
    ]);
    expect(() => buildRenderPlan(evil, frameIndex)).toThrow(/cap/);
  });

  it("throws on a non-monotonic frame index", () => {
    const bad = [
      { file: "frames/000000.png", t_source: 0 },
      { file: "frames/000001.png", t_source: 500 },
      { file: "frames/000002.png", t_source: 100 },
    ];
    expect(() => buildRenderPlan(clickLog, bad)).toThrow(/monotonic/);
  });

  it("throws on malformed frame-index entries", () => {
    const bad = [{ file: "", t_source: 0 }];
    expect(() => buildRenderPlan(clickLog, bad)).toThrow(/malformed/);
  });

  it("constrains frame files to the frames/ namespace", () => {
    // the host page fetches /take/<file>, a hand-edited index must not be
    // able to point the fetch at other take artifacts
    for (const file of ["render-plan.json", "../events.json", "frames/../events.json", "frames/a/b.png"]) {
      expect(() => buildRenderPlan(clickLog, [{ file, t_source: 0 }])).toThrow(/frames\//);
    }
    expect(() => buildRenderPlan(clickLog, [{ file: "frames/000000.png", t_source: 0 }])).not.toThrow();
  });

  it("accepts a clamped index (capture clamps jittered stamps to t_source 0)", () => {
    // CDP delivery jitter can stamp a frame before the first-processed one;
    // the executor clamps those to 0, so duplicates at 0 are a legal index
    const clamped = [
      { file: "frames/000000.png", t_source: 0 },
      { file: "frames/000001.png", t_source: 0 },
      ...frameIndex.slice(1).map((e, i) => ({ file: `frames/${String(i + 2).padStart(6, "0")}.png`, t_source: e.t_source })),
    ];
    expect(() => buildRenderPlan(clickLog, clamped)).not.toThrow();
  });

  it("skew gate: unified-clock takes (declared in the log) fail hard past 250ms", () => {
    const dense = Array.from({ length: 300 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: Math.round(i * 16.7),
    }));
    const lastFrameT = dense[dense.length - 1]!.t_source;
    const ok = makeLog([{ t: lastFrameT + 200, type: "scene", name: "s", priority: 1 }], { t_source_unified: true });
    expect(assessSkew(ok, dense).action).toBe("ok");
    const broken = makeLog([{ t: lastFrameT + 400, type: "scene", name: "s", priority: 1 }], { t_source_unified: true });
    expect(assessSkew(broken, dense).action).toBe("fail");
  });

  it("skew gate: a sparse take that DECLARES the unified clock still fails, a starved capture can't reclassify itself as legacy", () => {
    // legacy-ness comes from the schema declaration only: inferred from fps,
    // 12 frames over 40s would read as "legacy" and downgrade the fail to a
    // warning
    const starved = Array.from({ length: 12 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: i * 100,
    }));
    const lastFrameT = starved[starved.length - 1]!.t_source;
    const skewed = makeLog([{ t: lastFrameT + 3000, type: "scene", name: "s", priority: 1 }], { t_source_unified: true });
    expect(assessSkew(skewed, starved).action).toBe("fail");
  });

  it("skew gate: legacy takes (no clock declaration) only warn, back-compat", () => {
    // pre-unified-clock recorders stamped events on a separate wall
    // accumulator: events routinely outrun the footage, warn is correct
    const sparse = Array.from({ length: 25 }, (_, i) => ({
      file: `frames/${String(i).padStart(6, "0")}.png`,
      t_source: i * 200,
    }));
    const lastFrameT = sparse[sparse.length - 1]!.t_source;
    const skewed = makeLog([{ t: lastFrameT + 3000, type: "scene", name: "s", priority: 1 }]);
    const verdict = assessSkew(skewed, sparse);
    expect(verdict.action).toBe("warn"); // renderable, never fatal
    expect(verdict.skewMs).toBe(3000);
    const mild = makeLog([{ t: lastFrameT + 400, type: "scene", name: "s", priority: 1 }]);
    expect(assessSkew(mild, sparse).action).toBe("ok"); // old 500ms threshold
  });

  it("merges multiple cursor_path events in time order", () => {
    const twoPaths = makeLog([
      { t: 500, type: "cursor_path", points: [[600, 500, 500], [900, 700, 700]] },
      { t: 0, type: "cursor_path", points: [[0, 100, 100], [400, 400, 400]] },
    ]);
    const plan = buildRenderPlan(twoPaths, frameIndex);
    // frame at t≈500ms must sit between the two segments' positions (~500-700 css px mapped)
    const x30 = plan.cursor[30 * 3]!;
    const x50 = plan.cursor[50 * 3]!;
    expect(x50).toBeGreaterThan(x30); // continues along the merged, sorted track
  });
});
