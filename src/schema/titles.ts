import { z } from "zod";

/**
 * On-screen copy, shared by the recipe and the event log: the recorder copies
 * it from one to the other, so `render` needs nothing but the take. All of it
 * is optional; a take without any renders footage only.
 */

export const MAX_HOOK = 90;
export const MAX_NAME = 40;
export const MAX_TAGLINE = 90;
export const MAX_CAPTION = 60;

const line = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => s.trim().length > 0, { message: "on-screen text cannot be blank" });

export const titles = z
  .object({
    /** opening card: the problem or promise, before any footage */
    hook: line(MAX_HOOK).optional(),
    /** closing card: the product's name */
    name: line(MAX_NAME).optional(),
    /** under the name on the closing card (a promise, a URL) */
    tagline: line(MAX_TAGLINE).optional(),
  })
  .strict()
  .refine((t) => t.tagline === undefined || t.name !== undefined, {
    message: "titles.tagline sits under titles.name, so it needs one",
  });

export type Titles = z.infer<typeof titles>;

/** a scene's caption: shown under the app window while the scene opens */
export const caption = line(MAX_CAPTION);

/** the opening card's length before the first footage frame */
export const HOOK_CARD_MS = 2_400;
/** the closing card's length after the last footage frame */
export const END_CARD_MS = 2_800;
/** a captioned scene opens at rest this much longer, so the line can be read
 *  before the camera moves in */
export const CAPTION_READ_MS = 900;

/** time the cards add to a video */
export function cardsMs(t: Titles | undefined): number {
  return (t?.hook ? HOOK_CARD_MS : 0) + (t?.name ? END_CARD_MS : 0);
}

/**
 * Model-written copy made to fit: whitespace collapsed, then cut at the last
 * whole word inside `max`. Copy is never worth failing a run over. Returns
 * undefined for text with nothing left to show.
 */
export function fitCopy(text: string | undefined, max: number): string | undefined {
  const s = (text ?? "").replace(/\s+/g, " ").trim();
  if (s.length === 0) return undefined;
  if (s.length <= max) return s;
  const head = s.slice(0, max + 1);
  const cut = head.lastIndexOf(" ");
  // no usable word break (one long token, or a script without spaces)
  const kept = cut >= max * 0.5 ? head.slice(0, cut) : Array.from(s.slice(0, max)).slice(0, -1).join("");
  return kept.replace(/[\s,;:.\-]+$/, "") || undefined;
}
