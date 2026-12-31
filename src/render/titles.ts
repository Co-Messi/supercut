/**
 * Titles: the opening card, scene captions and closing card, added to a
 * finished footage plan. The footage keeps its own timing; the cards are
 * frames placed before and after it.
 *
 *   hook card │ footage (caption under the window while each scene is wide) │ end card
 *
 * Text is only ever drawn on the stage around the window. A caption leaves as
 * the camera starts to move in, because the window then grows over its place,
 * so nothing is drawn over the app.
 */
import { END_CARD_MS, HOOK_CARD_MS, type EventLog } from "../schema/index.js";
import { SUBFRAMES, type RenderPlan } from "./plan.js";

export interface TextOverlay {
  kind: "hook" | "caption" | "end";
  text: string;
  /** second, smaller line (the end card's tagline) */
  sub?: string;
  /** output frames [start, end) it is on screen, fades included */
  start: number;
  end: number;
  fadeIn: number;
  fadeOut: number;
}

export interface TitledPlan extends RenderPlan {
  overlays: TextOverlay[];
  /** flattened [alpha, scale, tilt] of the app window per output frame; tilt
   *  is the angle in radians its top edge leans away from the viewer */
  window: number[];
  /** output frame showing the first footage frame (the opening card's length) */
  footageStart: number;
}

const HOOK_FADE_MS = 350;
/** the window appears over this long, once the hook has left: the two never
 *  share the screen, or the text would sit on top of the app */
const WINDOW_IN_MS = 1_100;
const WINDOW_OUT_MS = 550;
/** between two scenes the window leaves and the next one arrives */
const TURN_OUT_MS = 280;
const TURN_IN_MS = 750;
/** the window's pose before it arrives: smaller and leaning back */
const ENTER = { scale: 0.86, tilt: 0.42 };
const TURN = { scale: 0.95, tilt: 0.16 };
/** an arriving window is opaque after this share of its move, so what the
 *  viewer watches is the motion, not a dissolve */
const OPAQUE_BY = 0.28;
const CAPTION_IN_MS = 260;
const CAPTION_OUT_MS = 220;
/** the camera is moving in once it is past this zoom */
const CAPTION_CLEAR_Z = 1.012;
/** a caption on screen for less than this cannot be read: leave it out */
const CAPTION_MIN_MS = 1_000;

/** fast start, long settle */
const easeOut = (x: number): number => 1 - (1 - x) ** 4;
const smooth = (x: number): number => x * x * (3 - 2 * x);

/**
 * Add cards, captions and scene transitions to a footage plan. `cuts` are the
 * footage times (ms) where a new scene's page appears. A page change inside a
 * scene (a followed link) stays a plain cut: the camera may be close in, and
 * the click already explains it.
 */
export function addTitles(plan: RenderPlan, log: EventLog, cuts: number[]): TitledPlan {
  const fr = (ms: number): number => Math.round((ms / 1000) * plan.fps);
  const { hook, name, tagline } = log.titles ?? {};
  const intro = hook ? fr(HOOK_CARD_MS) : 0;
  const outro = name ? fr(END_CARD_MS) : 0;
  const footage = plan.frames;
  const frames = intro + footage + outro;

  // footage lanes, held still under the cards
  const pad = <T>(lane: T[], stride: number, freeze: (v: T, i: number) => T = (v) => v): T[] => {
    const first = lane.slice(0, stride);
    const last = lane.slice(-stride);
    const out: T[] = [];
    for (let i = 0; i < intro; i++) for (let k = 0; k < stride; k++) out.push(freeze(first[k]!, k));
    for (const v of lane) out.push(v);
    for (let i = 0; i < outro; i++) for (let k = 0; k < stride; k++) out.push(freeze(last[k]!, k));
    return out;
  };

  const overlays: TextOverlay[] = [];
  if (hook) overlays.push({ kind: "hook", text: hook, start: 0, end: intro, fadeIn: 0, fadeOut: fr(HOOK_FADE_MS) });

  const scenes = log.events.filter((e) => e.type === "scene");
  const zAt = (f: number): number => plan.camera[f * SUBFRAMES * 3]!;
  scenes.forEach((s, i) => {
    if (s.type !== "scene" || !s.caption) return;
    // the caption belongs to the new page: after a reload it waits for the cut
    const nextT = scenes[i + 1]?.t ?? Infinity;
    const cut = i === 0 ? undefined : cuts.find((c) => c >= s.t && c < nextT);
    // the first scene's page is on screen from the first footage frame, its
    // marker comes only after the pre-roll
    const from = i === 0 ? 0 : Math.min(footage - 1, fr(cut ?? s.t));
    const limit = Math.min(footage, Number.isFinite(nextT) ? fr(nextT) : footage);
    let to = from;
    while (to < limit && zAt(to) <= CAPTION_CLEAR_Z) to++;
    // it arrives with the window, not before it
    const shown = from + fr((i === 0 ? WINDOW_IN_MS : TURN_IN_MS) * 0.4);
    if (to - shown < fr(CAPTION_MIN_MS)) return;
    overlays.push({
      kind: "caption", text: s.caption,
      start: intro + shown, end: intro + to,
      fadeIn: fr(CAPTION_IN_MS), fadeOut: fr(CAPTION_OUT_MS),
    });
  });

  // the window: swings up out of the stage as the hook leaves, changes over
  // between scenes, sinks back for the end card
  const inFrames = fr(WINDOW_IN_MS);
  const inStart = intro;
  const outFrames = fr(WINDOW_OUT_MS);
  const outStart = intro + footage - outFrames;
  const cutFrames = cuts.map((c) => intro + Math.ceil((c / 1000) * plan.fps));
  const turnOut = fr(TURN_OUT_MS);
  const turnIn = fr(TURN_IN_MS);
  const clamp = (x: number): number => Math.max(0, Math.min(1, x));
  /** [alpha, scale, tilt] at progress p of an arrival from `pose` */
  const arrive = (p: number, pose: { scale: number; tilt: number }): [number, number, number] => {
    const k = easeOut(p);
    return [smooth(clamp(p / OPAQUE_BY)), pose.scale + (1 - pose.scale) * k, pose.tilt * (1 - k)];
  };
  /** the same for a departure: it leans the other way and gathers speed */
  const leave = (p: number, pose: { scale: number; tilt: number }): [number, number, number] => {
    const k = p * p;
    return [1 - smooth(p), 1 - (1 - pose.scale) * k, -pose.tilt * 0.6 * k];
  };
  const window: number[] = [];
  for (let f = 0; f < frames; f++) {
    let state: [number, number, number] = f < inStart ? [0, ENTER.scale, ENTER.tilt] : arrive(clamp((f - inStart + 1) / inFrames), ENTER);
    for (const c of cutFrames) {
      if (f >= c - turnOut && f < c) state = leave((f - (c - turnOut) + 1) / turnOut, TURN);
      else if (f >= c && f < c + turnIn) state = arrive((f - c + 1) / turnIn, TURN);
    }
    if (name && f >= outStart) state = leave(clamp((f - outStart + 1) / outFrames), TURN);
    window.push(...state);
  }

  if (name) {
    overlays.push({
      kind: "end", text: name, ...(tagline ? { sub: tagline } : {}),
      start: outStart + outFrames, end: frames, fadeIn: fr(400), fadeOut: 0,
    });
  }

  return {
    ...plan,
    frames,
    sourceByFrame: pad(plan.sourceByFrame, 1),
    blend: pad(plan.blend, 2),
    camera: pad(plan.camera, SUBFRAMES * 3),
    cursor: pad(plan.cursor, 3, (v, k) => (k === 2 ? 0 : v)),
    // the stage is the opening picture, and the end card the closing one: a
    // video never opens on black, and one with an end card never ends on it
    fade: { inFrames: 0, outFrames: name ? 0 : plan.fade.outFrames },
    overlays,
    window,
    footageStart: intro,
  };
}

/**
 * Break `text` into at most `maxLines` lines no wider than `maxWidth`, as even
 * as the words allow; null when it does not fit at this size. Text without
 * spaces (or one very long word) breaks between characters. Embedded verbatim
 * into the host page (via toString), so the body uses nothing from outside.
 */
export function balanceLines(
  text: string,
  maxWidth: number,
  maxLines: number,
  measure: (s: string) => number,
): string[] | null {
  const words: { t: string; gap: string }[] = [];
  for (const w of text.trim().split(/\s+/)) {
    if (measure(w) <= maxWidth) words.push({ t: w, gap: " " });
    else Array.from(w).forEach((ch, i) => words.push({ t: ch, gap: i === 0 ? " " : "" }));
  }
  const fill = (width: number): string[] | null => {
    const lines: string[] = [];
    let cur = "";
    for (const w of words) {
      const next = cur === "" ? w.t : cur + w.gap + w.t;
      if (measure(next) <= width) {
        cur = next;
        continue;
      }
      if (cur === "" || lines.length === maxLines - 1) return null;
      lines.push(cur);
      cur = w.t;
    }
    lines.push(cur);
    return lines;
  };
  let best = fill(maxWidth);
  if (!best) return null;
  // the narrowest width that keeps the same number of lines evens them out
  const count = best.length;
  let lo = 0;
  let hi = maxWidth;
  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) / 2;
    const tried = fill(mid);
    if (tried && tried.length === count) {
      best = tried;
      hi = mid;
    } else lo = mid;
  }
  return best;
}
