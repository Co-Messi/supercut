import { readFileSync } from "node:fs";
import { planTake } from "../src/render/plan.js";
import { motionMetrics } from "./helpers/motion-metrics.js";
for (const t of ["it", "demo2", "demo", "pulse"]) {
  const d = `../out/${t}/`;
  const log = JSON.parse(readFileSync(d + "events.json", "utf8")), idx = JSON.parse(readFileSync(d + "frames-index.json", "utf8"));
  const { plan, diagnostics } = planTake(log, idx);
  const m = motionMetrics(log, idx, plan);
  console.log(t, Object.entries(m).filter(([, v]) => typeof v === "number").map(([k, v]) => `${k}=${(v as number).toFixed(3)}`).join(" "));
  console.log("  ", diagnostics.beats.map((b) => `${b.type}@${Math.round(b.t)} ${b.framed ? b.z!.toFixed(2) + (b.reveal ? "R" : "") : b.reason}`).join(" | "));
}
