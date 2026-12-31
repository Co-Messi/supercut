import { describe, expect, it } from "vitest";
import { addCopy } from "../src/director/copy.js";
import type { AppAnalysis } from "../src/director/analyze.js";
import { defaultLayout, planTake, SUBFRAMES, type FrameIndexEntry } from "../src/render/plan.js";
import { addTitles, balanceLines, type TitledPlan } from "../src/render/titles.js";
import {
  END_CARD_MS,
  estimatedTakeMs,
  fitCopy,
  HOOK_CARD_MS,
  MAX_BUDGET_MS,
  parseEventLog,
  parseRecipe,
  type EventLog,
} from "../src/schema/index.js";

/** Cards and captions: what is on screen when, and that it never touches the app. */

const viewport = { width: 1280, height: 720, dpr: 3 };
const index = (toMs: number): FrameIndexEntry[] =>
  Array.from({ length: Math.ceil(toMs / 16.7) }, (_, i) => ({ file: `frames/${String(i).padStart(6, "0")}.jpg`, t_source: i * 16.7 }));

function twoScenes(extra: Partial<EventLog> = {}, captions: [string?, string?] = ["First line", "Second line"]): EventLog {
  return parseEventLog({
    version: 0, t_source_unified: true, navigation_logged: true, viewport, fps: 60,
    events: [
      { t: 1900, type: "scene", name: "a", priority: 1, ...(captions[0] ? { caption: captions[0] } : {}) },
      { t: 3400, type: "click", bbox: [600, 300, 120, 40], selector: "#a", point: [660, 320] },
      { t: 6500, type: "scene", name: "b", priority: 2, ...(captions[1] ? { caption: captions[1] } : {}) },
      { t: 9800, type: "click", bbox: [600, 300, 120, 40], selector: "#b", point: [660, 320] },
    ],
    ...extra,
  });
}

function titled(log: EventLog): { plan: TitledPlan; footage: number } {
  // scene b reloads: no frames between 6500 and 7100
  const idx = index(12_000).filter((e) => e.t_source <= 6500 || e.t_source >= 7100);
  const { plan, diagnostics } = planTake(log, idx);
  return { plan: addTitles(plan, log, diagnostics.boundaries.filter((b) => b.snap).map((b) => b.in)), footage: plan.frames };
}

const cards = { titles: { hook: "Stop guessing.", name: "Acme", tagline: "Know in seconds" } };

describe("cards", () => {
  it("adds its frames around the footage and keeps every lane the same length", () => {
    const { plan, footage } = titled(twoScenes(cards));
    const intro = Math.round((HOOK_CARD_MS / 1000) * 60);
    const outro = Math.round((END_CARD_MS / 1000) * 60);
    expect(plan.footageStart).toBe(intro);
    expect(plan.frames).toBe(intro + footage + outro);
    expect(plan.sourceByFrame).toHaveLength(plan.frames);
    expect(plan.blend).toHaveLength(plan.frames * 2);
    expect(plan.cursor).toHaveLength(plan.frames * 3);
    expect(plan.window).toHaveLength(plan.frames * 3);
    expect(plan.camera).toHaveLength(plan.frames * SUBFRAMES * 3);
    expect([...plan.camera, ...plan.window].every(Number.isFinite)).toBe(true);
  });

  it("opens on readable text, not on black, and ends on the closing card", () => {
    const { plan } = titled(twoScenes(cards));
    const hook = plan.overlays.find((o) => o.kind === "hook")!;
    expect(hook).toMatchObject({ start: 0, fadeIn: 0, text: "Stop guessing." });
    expect(plan.fade).toEqual({ inFrames: 0, outFrames: 0 });
    const end = plan.overlays.find((o) => o.kind === "end")!;
    expect(end).toMatchObject({ text: "Acme", sub: "Know in seconds", end: plan.frames, fadeOut: 0 });
  });

  it("the window is gone while a card is read, and fully there for the footage", () => {
    const { plan, footage } = titled(twoScenes(cards));
    const alpha = (f: number) => plan.window[f * 3]!;
    expect(alpha(0)).toBe(0);
    expect(alpha(plan.footageStart - 40)).toBe(0);
    expect(alpha(plan.footageStart + 60)).toBe(1);
    expect(plan.window[(plan.footageStart + 80) * 3 + 1]).toBeCloseTo(1, 5);
    expect(plan.window[(plan.footageStart + 80) * 3 + 2]).toBeCloseTo(0, 5);
    expect(alpha(plan.footageStart + footage)).toBeLessThan(0.02);
    expect(alpha(plan.frames - 1)).toBe(0);
  });

  it("text and the app window never share the screen, except a caption beside it", () => {
    const { plan } = titled(twoScenes(cards));
    for (const o of plan.overlays) {
      if (o.kind === "caption") continue;
      for (let f = o.start; f < o.end; f++) expect(plan.window[f * 3]!, `${o.kind} at frame ${f}`).toBeLessThan(0.01);
    }
  });

  it("a take without copy renders footage only, at its own length", () => {
    const { plan, footage } = titled(twoScenes({}, [undefined, undefined]));
    expect(plan.frames).toBe(footage);
    expect(plan.overlays).toEqual([]);
    expect(plan.fade.outFrames).toBeGreaterThan(0);
  });
});

describe("captions", () => {
  it("sit under the window, are readable, and are gone before the camera grows the window over them", () => {
    const { plan } = titled(twoScenes());
    const caps = plan.overlays.filter((o) => o.kind === "caption");
    expect(caps.map((c) => c.text)).toEqual(["First line", "Second line"]);
    for (const c of caps) {
      expect((c.end - c.start) / 60).toBeGreaterThan(1);
      for (let f = c.start; f < c.end; f++) expect(plan.camera[f * SUBFRAMES * 3]!).toBeLessThan(1.02);
    }
    const { content, canvasH } = plan.layout;
    expect(canvasH - (content.y + content.h)).toBeGreaterThan(120); // room for the line
    expect(content.y).toBeGreaterThan(20);
  });

  it("a later scene's caption waits for its own page", () => {
    const { plan } = titled(twoScenes());
    const second = plan.overlays.filter((o) => o.kind === "caption")[1]!;
    expect((second.start / 60) * 1000).toBeGreaterThanOrEqual(7090); // the reload ends at 7100
  });

  it("leaves out a caption the camera gives no time to read", () => {
    const log = twoScenes();
    const click = log.events.find((e) => e.type === "click" && e.selector === "#a")!;
    click.t = 1950; // the punch starts as soon as the establishing shot ends
    const { plan } = titled(log);
    expect(plan.overlays.map((o) => o.text)).toEqual(["Second line"]);
  });

  it("keeps the window centred when no scene has one", () => {
    expect(defaultLayout(viewport).content.y).toBeGreaterThan(defaultLayout(viewport, { captions: true }).content.y);
  });
});

describe("balanceLines", () => {
  const measure = (s: string) => Array.from(s).length * 10;
  it("evens out lines instead of leaving one word alone", () => {
    expect(balanceLines("Stop pasting secrets into random websites", 370, 3, measure)).toEqual(["Stop pasting secrets", "into random websites"]);
  });
  it("breaks text without spaces between characters", () => {
    const lines = balanceLines("数字が一目でわかるダッシュボード", 100, 3, measure)!;
    expect(lines.join("")).toBe("数字が一目でわかるダッシュボード");
    for (const l of lines) expect(measure(l)).toBeLessThanOrEqual(100);
  });
  it("says when text does not fit, so the caller can shrink it", () => {
    expect(balanceLines("one two three four", 50, 2, measure)).toBeNull();
  });
});

describe("copy", () => {
  it("fitCopy cuts at a word and trims loose punctuation", () => {
    expect(fitCopy("  See   every site,  ranked by revenue ", 60)).toBe("See every site, ranked by revenue");
    expect(fitCopy("See every site, ranked by revenue", 17)).toBe("See every site");
    expect(fitCopy("   ", 10)).toBeUndefined();
    expect(fitCopy("x".repeat(50), 10)!.length).toBeLessThanOrEqual(10);
  });

  const url = "http://127.0.0.1:9999/";
  const scene = (name: string, selector: string, duration_ms = 1500) => ({
    name, priority: 1, entry: { url, prelude: [] }, depends_on: [], actions: [{ kind: "click", selector, duration_ms }], hold_ms: 0,
  });
  const analysis = (over: Partial<AppAnalysis> = {}): AppAnalysis => ({
    product_summary: "a product that does things", product_name: "Acme", headline: "Stop guessing.", tagline: "Know in seconds", music_track: "pulse",
    money_moments: [
      { title: "one", why: "because", caption: "First gain", page_url: url, elements: ["#a"] },
      { title: "two", why: "because", caption: "Second gain", page_url: url, elements: ["#b"] },
      { title: "three", why: "because", caption: "Third gain", page_url: url, elements: ["#c"] },
    ],
    ...over,
  });
  const recipe = (...scenes: object[]) => parseRecipe({ version: 0, app_url: url, music_track: "pulse", scenes });

  it("gives each scene the caption of the beat it films, even when a beat was dropped", () => {
    const { recipe: r, note } = addCopy(recipe(scene("a", "#a"), scene("c", "#c")), analysis());
    expect(note).toBeUndefined();
    expect(r.scenes.map((s) => s.caption)).toEqual(["First gain", "Third gain"]);
    expect(r.titles).toEqual({ hook: "Stop guessing.", name: "Acme", tagline: "Know in seconds" });
  });

  it("never fails a run over copy: long lines are shortened, missing and redacted ones left out", () => {
    const { recipe: r } = addCopy(recipe(scene("a", "#a")), analysis({
      headline: "word ".repeat(80), product_name: undefined, tagline: "orphan",
      money_moments: [{ title: "one", why: "because", caption: "Mail [REDACTED_EMAIL] now", page_url: url, elements: ["#a"] }],
    }));
    expect(r.titles!.hook!.length).toBeLessThanOrEqual(90);
    expect(r.titles!.name).toBeUndefined();
    expect(r.titles!.tagline).toBeUndefined();
    expect(r.scenes[0]!.caption).toBeUndefined();
  });

  it("drops copy rather than pass the 60 second cap", () => {
    const long = recipe(scene("a", "#a", 26_000), scene("b", "#b", 25_500));
    expect(estimatedTakeMs(long)).toBeLessThanOrEqual(MAX_BUDGET_MS);
    const { recipe: r, note } = addCopy(long, analysis());
    expect(note).toMatch(/60s/);
    expect(estimatedTakeMs(r)).toBeLessThanOrEqual(MAX_BUDGET_MS);
  });

  it("counts cards and captions toward the video's length", () => {
    const bare = recipe(scene("a", "#a"));
    const { recipe: r } = addCopy(bare, analysis());
    expect(estimatedTakeMs(r)).toBeGreaterThanOrEqual(estimatedTakeMs(bare) + HOOK_CARD_MS + END_CARD_MS);
  });

  it("rejects blank and oversized lines in a hand-written recipe", () => {
    const raw = { version: 0, app_url: url, music_track: "pulse", scenes: [scene("a", "#a")] };
    expect(() => parseRecipe({ ...raw, titles: { hook: " " } })).toThrow(/blank/);
    expect(() => parseRecipe({ ...raw, titles: { hook: "x".repeat(91) } })).toThrow();
    expect(() => parseRecipe({ ...raw, titles: { tagline: "alone" } })).toThrow(/titles\.name/);
  });
});
