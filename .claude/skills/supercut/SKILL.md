---
name: supercut
description: Film the user's own running web app into a cinematic launch video, with you (the coding agent) acting as the director. No LLM API key needed. Use when the user asks for a launch video, product demo video, or "supercut" of an app they are developing.
---

# supercut: you are the director

supercut films a real web app with a real browser and renders a cinematic video (camera moves, motion blur, music). Normally an LLM director writes the filming script. Here you write it yourself, so the user needs no API key.

The pipeline is: you write `recipe.json`, then `supercut record` films it, then `supercut render` produces `final.mp4`. Both commands are keyless and deterministic.

## Safety rules (read first)

1. Film a staging or local dev instance only. supercut performs real clicks and typing in the app. Never point it at production or at an app holding real customer data.
2. Never include destructive controls in the recipe. A control is destructive when its label contains any of these words or phrases, which is the same list `supercut generate` filters on: <!-- destructive-terms:start -->Delete, Remove, Erase, Wipe, Destroy, Purge, Drop, Discard, Clear all, Empty trash, Reset, Revert, Rollback, Archive, Regenerate, Deactivate, Disable, Suspend, Terminate, Revoke, Ban, Disconnect, Uninstall, Close account, Leave team, Log out, Sign out, Publish, Deploy, Merge, Approve, Restart, Pay, Payment, Payout, Buy, Sell, Purchase, Checkout, Subscribe, Upgrade, Downgrade, Donate, Refund, Charge, Withdraw, Transfer, Send money, Order now, Book now, Cancel order<!-- destructive-terms:end -->. View-only controls such as "Clear filters", "Reset view" and "Sort" are fine. Also leave out anything else that mutates data you cannot reset, and never set `submit: true` on a field whose form is submitted by one of these controls. If a moment needs one, leave it out.
3. Only type harmless sample text (for example `ada@example.com`). Never type real credentials or secrets.
4. Before running record, show the user the list of actions (each selector and each typed string) and the app URL, and wait for a yes. Skipping this is the one thing the user will not forgive.
5. Do not kill processes you did not start. If the port is taken, pick another one.

## Steps

### 1. Check the toolchain

```bash
npx @co-messi/supercut doctor
```

`@co-messi/supercut` is on npm, so `npx` fetches it on first use. To run a source checkout instead (to try an unreleased fix): `git clone https://github.com/Co-Messi/supercut`, then `npm ci && npm run build` inside it, and run `node <checkout>/dist/cli/index.js` wherever these steps say `npx @co-messi/supercut`.

It needs Node 20 or newer, `ffmpeg` on PATH, and Playwright's Chromium. Fix whatever it reports, using the exact command it prints: the Chromium command runs supercut's own copy of Playwright (`node "<its path>/cli.js" install chromium`). Do not substitute `npx playwright install chromium`: inside an app that has its own Playwright it installs that app's browser version, which supercut cannot use.

### 2. Make sure the app is running

Ask the user for the URL, or find the dev command in `package.json`. Confirm it answers:

```bash
curl -sS -o /dev/null -w "%{http_code}\n" http://localhost:3000/
```

Start the dev server in the background if it is not running, and stop only the process you started when you are done. Make sure the port belongs to this app and not to something else.

If the app needs a login, supercut sees only the sign-in page. Ask the user to save a session for a staging account with `npx playwright codegen --save-storage=auth.json <app url>` (they sign in, then close the window), and pass `--storage-state auth.json` to `record`. Never type real credentials into the app yourself, never read or print the file, and keep it out of git. `record` fails a scene whose entry page lands on another site, which is what a missing or expired session looks like.

### 3. Read the app

Work out what the product is and which 2 to 4 moments sell it.

- Read the source: routes and pages (`app/`, `pages/`, `src/routes/`, a router file), and the components behind the main flows. Look for the real selectors: `id`, `data-testid`, stable class names, `aria-label`.
- Open the live pages (curl the HTML, or use a browser tool if you have one) and confirm each selector you plan to use exists on the page where you will use it.
- Pick moments that show a result, not a landing page: type a query and frame the results, open a detail panel, flip a toggle and show the chart change. Prefer moments where the result appears on screen after the action.

### 4. Write recipe.json

Write it under `supercut-out/` (add that folder to the app's `.gitignore`; supercut avoids `out/`, which a Next.js static export owns). It must satisfy this schema (the real parser is `parseRecipe` in `src/schema/recipe.ts`):

```text
recipe: {
  version: 0,                      // literal 0
  app_url: "http://localhost:3000",// http or https only
  music_track: "pulse"|"daybreak"|"midnight"|"momentum"|"off",
  titles: {                        // optional cards, see "Write the on-screen text"
    hook: string,                  // opening card, at most 90 characters
    name: string,                  // closing card: the product name, at most 40
    tagline: string                // under the name, at most 90 (needs name)
  },
  scenes: Scene[]                  // at least 1
}
Scene: {
  name: string,                    // unique, kebab-case
  priority: int >= 1,              // 1 = most important
  entry: { url: string, prelude: [] },  // page this scene starts on
  depends_on: string[],            // names of EARLIER scenes, usually []
  actions: Action[],               // at least 1
  caption: string,                 // optional, at most 60: one line while the scene opens
  hold_ms: int >= 0                // extra hold on the final frame
}
Action: {
  kind: "click"|"type"|"hover"|"scroll"|"wait"|"goto",
  selector: string,                // required for click, type, hover
  text: string,                    // required for type
  submit: boolean,                 // type only: press Enter after typing
  url: string,                     // required for goto
  focus_selector: string,          // optional: the RESULT region the camera should frame
  duration_ms: int >= 200,
  zoom: [x, y, w, h]               // optional camera box in CSS px, rarely needed
}
```

Rules that make a recipe fail validation:

- Unknown fields are rejected (the schema is strict).
- The estimated video length must stay at or under 60 seconds: the sum of every `duration_ms` and `hold_ms`, plus 1000 ms, plus 2400 ms per scene after the first, plus an ending of 1000 to 4100 ms (the full 4100 ms when the last scene ends on a click or type, or on a hover with `focus_selector`, with no hold after it), plus 900 ms per scene with a `caption`, 2400 ms for a `hook` and 2800 ms for a `name`. `record` checks this before it opens a browser and prints the estimate when it is over. A `type` action counts as at least 820 ms plus 60 ms per character after the first (plus 350 ms with `submit`), even when its `duration_ms` is shorter, because that is how long typing it takes; typed text is at most 500 characters. A good launch video is 25 to 45 seconds with the cards, so aim for 3 to 4 scenes and 6 to 10 actions in total.
- Each scene must be independently reachable from its `entry.url`. Do not rely on typed text, filters or other page state left behind by an earlier scene: a scene reloads its `entry.url` unless the previous scene only hovered or waited on that same page, in which case it continues from there.
- An action's selector must be visible when the action runs. A control that appears only after another action (a form behind a "Get started" button) needs that action first, in the same scene.

Minimal valid example (this exact JSON is validated by the repo's tests):

```json
{
  "version": 0,
  "app_url": "http://localhost:3000",
  "music_track": "daybreak",
  "titles": { "hook": "Where did that report go?", "name": "Acme", "tagline": "Every report, one search away" },
  "scenes": [
    {
      "name": "search-and-results",
      "priority": 1,
      "entry": { "url": "http://localhost:3000/", "prelude": [] },
      "depends_on": [],
      "caption": "Find any report in seconds",
      "actions": [
        { "kind": "type", "selector": "#search", "text": "quarterly report", "submit": true, "focus_selector": "#results", "duration_ms": 2200 },
        { "kind": "hover", "selector": "#results li:first-child", "duration_ms": 1400 }
      ],
      "hold_ms": 1000
    }
  ]
}
```

Write the on-screen text:

- `hook` is the problem or the promise in the customer's words, and it is the first frame people see. Not a feature, not a greeting.
- Each `caption` says what the viewer gains in that scene ("Find any report in seconds"), never what the control is called ("Search bar"). It shows under the app window until the camera moves in.
- `name` is the product name exactly as the app writes it; `tagline` is one short line or the URL.
- State only what the app shows. Never invent a number, a customer or a claim. Plain words, no emoji.
- Everything is optional: leave the fields out for footage only. Text never covers the app.

Tips for a good take:

- The app is filmed at 1280x720 CSS pixels, a laptop-sized window, so check your selectors and layout at that width.
- Make every action change something visible, and give a scene a second change (another item, another value). A scene that only points at something says nothing.
- When a result appears away from its control, name it in `focus_selector`: the camera frames both when they fit, and otherwise shows the press, then the result. A result below the fold is scrolled into view.

- Use `focus_selector` on the action that produces the payoff, so the camera holds on the result and not on the button.
- Give typing 1500 to 2500 ms and clicks 1000 to 1600 ms. Longer is slower and calmer.
- Pick `music_track` to match the look: `pulse` for sleek dev tools, `daybreak` for bright consumer apps, `midnight` for dark data products, `momentum` for fast action-heavy apps, `off` for silence. `render` does not read the recipe, so pass the same name to it with `--music` (step 6).
- Use selectors that exist exactly once. A selector that matches nothing fails its scene.

### 5. Confirm with the user, then record

Show the actions list and the on-screen text, and get a yes (safety rule 4). Then:

```bash
npx @co-messi/supercut record --recipe supercut-out/recipe.json --out supercut-out/take
```

For an app behind a login, add `--storage-state auth.json` (step 2).

`record` exits nonzero if any scene failed, and prints which. A failed scene usually means a wrong selector, a wrong URL, or another app on that port. Fix the recipe and record again. Do not render a partial take unless the user agrees.

### 6. Render

```bash
npx @co-messi/supercut render --take supercut-out/take --out supercut-out/final.mp4 --music daybreak
```

Replace `daybreak` with the recipe's `music_track`. Without `--music` the video is silent. Optional: `--bg cobalt|glacier|sunrise|daydream|magenta|coral|lavender|aurora|midnight|dusk|paper` for the backdrop.

### 7. Look at it before you report

Make a contact sheet and view it with your image-reading tool:

```bash
ffmpeg -y -i supercut-out/final.mp4 -vf "fps=1/3,scale=480:-1,tile=4x3" -frames:v 1 supercut-out/contact.png
```

Check that the text reads well and is true, the cursor lands on the intended controls, the camera frames the result, no frame shows an error page or a blank screen, and nothing sensitive is on screen. If something is wrong, adjust the recipe and repeat from step 5.

Report the path of `supercut-out/final.mp4`, the scenes you filmed, and anything you noticed that the user might want changed. Do not claim the video looks good unless you actually looked at the contact sheet.
