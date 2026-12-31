/**
 * On-screen copy: the analyze stage writes a hook, a caption per beat, a
 * product name and a tagline; this puts them on the recipe the script stage
 * wrote. Done in code, not by the script model, so the copy cannot cost a
 * retry and a recipe is never rejected over it.
 */
import {
  fitCopy,
  MAX_CAPTION,
  MAX_HOOK,
  MAX_NAME,
  MAX_TAGLINE,
  parseRecipe,
  type Recipe,
  type Titles,
} from "../schema/index.js";
import type { AppAnalysis } from "./analyze.js";

/** copy that fits, or undefined. Text the redactor touched is dropped: a
 *  placeholder on screen is worse than no line at all */
function usable(text: string | undefined, max: number): string | undefined {
  if (text && /\[REDACTED/i.test(text)) return undefined;
  return fitCopy(text, max);
}

/**
 * The recipe with its cards and captions. Each scene takes the caption of the
 * storyboard beat it films (matched by page and selector, in order, because a
 * degraded recipe may have dropped beats). Copy adds time: when the video
 * would pass the 60 second cap with it, captions go first, then the cards.
 */
export function addCopy(recipe: Recipe, analysis: AppAnalysis): { recipe: Recipe; note?: string } {
  const hook = usable(analysis.headline, MAX_HOOK);
  const name = usable(analysis.product_name, MAX_NAME);
  const tagline = usable(analysis.tagline, MAX_TAGLINE);
  const titles: Titles = {
    ...(hook ? { hook } : {}),
    ...(name ? { name, ...(tagline ? { tagline } : {}) } : {}),
  };

  let next = 0;
  const captioned = recipe.scenes.map((scene) => {
    const targets = new Set(
      [...scene.entry.prelude, ...scene.actions].flatMap((a) => [a.selector, a.focus_selector].filter((s): s is string => !!s)),
    );
    const beat = analysis.money_moments.findIndex(
      (m, i) => i >= next && m.page_url === scene.entry.url && m.elements.some((s) => targets.has(s)),
    );
    if (beat < 0) return scene;
    next = beat + 1;
    const caption = usable(analysis.money_moments[beat]!.caption, MAX_CAPTION);
    return caption ? { ...scene, caption } : scene;
  });

  const cards = Object.keys(titles).length > 0 ? { titles } : {};
  const tries: [Recipe, string | undefined][] = [
    [{ ...recipe, ...cards, scenes: captioned }, undefined],
    [{ ...recipe, ...cards }, "scene captions left out: the video would pass 60s with them"],
  ];
  for (const [candidate, note] of tries) {
    try {
      return { recipe: parseRecipe(candidate), ...(note ? { note } : {}) };
    } catch {
      /* over the length cap with this much copy: try with less */
    }
  }
  return { recipe, note: "on-screen text left out: the video would pass 60s with it" };
}
