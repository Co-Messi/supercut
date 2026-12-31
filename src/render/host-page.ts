/**
 * The render host page, a dumb, fast executor served on localhost
 * (WebCodecs needs a secure context; the headless SHELL has no WebCodecs at
 * all, so this page runs in full Chromium).
 *
 * It fetches the precomputed render-plan.json (all the smart math already
 * done in tested TS) and only does mechanical work per output frame:
 *
 *   background → [×8 subframes: camera transform → shadow → rounded clip →
 *   source frame → cursor] → VideoFrame → H.264 (annexb) → POST /result
 *
 * Plain JS in a template string: it is served as a real page, so no TS/esbuild
 * helper traps.
 */
/** configured encoder bitrate, exported so the orchestrator can verify the
 *  DELIVERED bitrate against it after the mux */
import { RESULT_ZOOM_MAX } from "./plan.js";
import { balanceLines } from "./titles.js";

export const ENCODER_BITRATE = 16_000_000;

/** in-page cap on buffered encoded output: a 60s 1080p60 take at 16 Mbps is
 *  ~120MB, so 512MB is generous headroom without risking an in-tab OOM */
export const MAX_ENCODED_BYTES = 512e6;

/** motion-blur pass caps per accumulator. float16 sums 1/n weights exactly
 *  (n is a power of two). An 8-bit buffer rounds every 1/n-weighted pass, so
 *  n passes can shift a channel by up to n/2 levels: 4 keeps it within 2. */
export const FLOAT_ACCUM_MAX_PASSES = 32;
export const BYTE_ACCUM_MAX_PASSES = 4;

/**
 * Motion-blur pass count for one output frame: enough shutter samples that
 * consecutive copies of the content window sit ≤ 1px apart at the corner that
 * moves the MOST (a zoom about a point near one corner barely moves that
 * corner while the opposite one sweeps tens of px, sizing from the top-left
 * alone left stepped "onion ring" ghosts on the far side). Rounded up to a
 * power of two: 1/n is then exact in the float16 accumulator, so the n
 * weights sum to exactly 1 (no dimming). `a`/`b` are the [z, offX, offY]
 * camera transforms at the shutter's open/close. Embedded verbatim into the
 * host page below (via toString), so the page runs exactly this code.
 */
export function blurPassCount(
  a: readonly number[],
  b: readonly number[],
  c: { x: number; y: number; w: number; h: number },
  cap: number,
): number {
  let disp = 0;
  const corners = [[c.x, c.y], [c.x + c.w, c.y], [c.x, c.y + c.h], [c.x + c.w, c.y + c.h]];
  for (const [px, py] of corners) {
    const dx = b[0]! * px! + b[1]! - (a[0]! * px! + a[1]!);
    const dy = b[0]! * py! + b[2]! - (a[0]! * py! + a[2]!);
    disp = Math.max(disp, Math.hypot(dx, dy));
  }
  let n = 1;
  while (n < disp && n < cap) n *= 2;
  return n;
}

export const HOST_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>supercut render host</title></head>
<body style="margin:0;background:#111;color:#9a9">
<script type="module">
const log = (m) => console.log("[render] " + m);
${blurPassCount.toString()}
${balanceLines.toString()}

async function main() {
  const TOKEN = new URLSearchParams(location.search).get("t") || "";
  const authed = (u) => u + (u.includes("?") ? "&" : "?") + "t=" + encodeURIComponent(TOKEN);
  const fetchOk = async (u) => {
    const r = await fetch(authed(u));
    if (!r.ok) throw new Error("fetch " + u + " failed: HTTP " + r.status);
    return r;
  };

  if (typeof VideoEncoder === "undefined") {
    throw new Error("WebCodecs unavailable, render requires full Chromium on a secure (localhost) origin");
  }

  const plan = await (await fetchOk("/take/render-plan.json")).json();
  const { fps, frames, layout, background, fade, sourceByFrame, blend, camera, cursor, sourceFiles, overlays, window: win } = plan;
  const SUB = 8;
  const W = layout.canvasW, H = layout.canvasH;
  const C = layout.content;

  // bring-your-own-wallpaper mode: served by the orchestrator at /take/bg
  let bgImage = null;
  if (background.kind === "image") {
    bgImage = await createImageBitmap(await (await fetchOk("/take/bg")).blob());
  }

  // --- titles: measured once, drawn on the stage around the window ---
  const FAMILY = '"supercut title", system-ui, sans-serif';
  if (overlays.length > 0) {
    const face = new FontFace("supercut title", await (await fetchOk("/font")).arrayBuffer(), { weight: "100 900" });
    document.fonts.add(await face.load());
  }

  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext("2d");
  // motion-blur accumulator: 'lighter' (additive) at 1/n alpha per pass is a
  // TRUE average, n × src-over at 1/n alpha only reaches ~66% opacity and
  // washes the content dark. It accumulates in float16 where available: in
  // an 8-bit buffer every 1/n-weighted pass rounds, so many passes visibly
  // dim and band the picture during a zoom.
  const accumCanvas = new OffscreenCanvas(W, H);
  // ?accum=8bit forces the fallback (diagnostics and tests)
  const force8bit = new URLSearchParams(location.search).get("accum") === "8bit";
  let actx = force8bit ? null : accumCanvas.getContext("2d", { colorType: "float16" });
  const floatAccum = !!(actx && actx.getContextAttributes &&
    actx.getContextAttributes().colorType === "float16");
  if (!actx) actx = accumCanvas.getContext("2d");
  // 8-bit fallback: every pass adds round(v/n), so n passes can shift a
  // channel by up to n/2 levels; 4 passes keep that within 2 levels
  const MAX_PASSES = floatAccum ? ${FLOAT_ACCUM_MAX_PASSES} : ${BYTE_ACCUM_MAX_PASSES};
  // parsed by the orchestrator (<video>.report.json, CLI log)
  log("accumulator " + (floatAccum ? "float16" : "8bit") + " " + MAX_PASSES);
  // downscaling the 2x-DPR source with the default (low / bilinear) filter
  // aliased text into shimmering stair-steps; 'high' is a proper resampler
  for (const c of [ctx, actx]) {
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = "high";
  }

  // a wallpaper is a stage, not a picture: out of focus and a little darker,
  // so the window in front of it holds the eye. Prepared once, with room to
  // drift, and with fine grain so the soft gradients do not band in H.264.
  let stage = null;
  if (bgImage) {
    const over = 1.14;
    stage = new OffscreenCanvas(Math.round(W * over), Math.round(H * over));
    const sctx = stage.getContext("2d");
    const s = Math.max(stage.width / bgImage.width, stage.height / bgImage.height) * 1.08; // blur eats the rim
    const dw = bgImage.width * s, dh = bgImage.height * s;
    sctx.imageSmoothingQuality = "high";
    sctx.filter = "blur(30px) saturate(1.12) brightness(0.8)";
    sctx.drawImage(bgImage, (stage.width - dw) / 2, (stage.height - dh) / 2, dw, dh);
    sctx.filter = "none";
    const px = sctx.getImageData(0, 0, stage.width, stage.height);
    let seed = 1;
    for (let i = 0; i < px.data.length; i += 4) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const n = (seed >>> 24) / 255 * 5 - 2.5;
      px.data[i] += n; px.data[i + 1] += n; px.data[i + 2] += n;
    }
    sctx.putImageData(px, 0, 0);
  }

  // --- tilt: the finished window layer turned in perspective (WebGL, since a
  //     2D canvas has no perspective). Without WebGL the window stays flat. ---
  const layer = new OffscreenCanvas(W, H);
  const lctx = layer.getContext("2d");
  lctx.imageSmoothingEnabled = true;
  lctx.imageSmoothingQuality = "high";
  let tilted = null;
  if (win.some((v, i) => i % 3 === 2 && v !== 0)) {
    const glc = new OffscreenCanvas(W, H);
    const gl = glc.getContext("webgl2", { antialias: true, premultipliedAlpha: true, preserveDrawingBuffer: true });
    if (gl) {
      const shader = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
      const prog = gl.createProgram();
      gl.attachShader(prog, shader(gl.VERTEX_SHADER, [
        "#version 300 es",
        "in vec2 p; uniform float a; uniform float r; out vec2 uv;",
        // the plane turns about its horizontal middle; w carries the depth, so
        // the texture is perspective-correct
        "void main() { uv = p * 0.5 + 0.5; float d = 1.0 + p.y * sin(a) * r;",
        "  gl_Position = vec4(p.x, p.y * cos(a), 0.0, d); }",
      ].join("\\n")));
      gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, [
        "#version 300 es",
        "precision highp float; in vec2 uv; uniform sampler2D t; out vec4 c;",
        "void main() { c = texture(t, uv); }",
      ].join("\\n")));
      gl.linkProgram(prog);
      if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.useProgram(prog);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(prog, "p");
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
        if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.uniform1f(gl.getUniformLocation(prog, "r"), 0.42); // half height over viewing distance
        const angle = gl.getUniformLocation(prog, "a");
        tilted = (source, a) => {
          gl.viewport(0, 0, W, H);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
          gl.generateMipmap(gl.TEXTURE_2D);
          gl.uniform1f(angle, a);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          return glc;
        };
      }
    }
    if (!tilted) log("no WebGL2: the window enters without its tilt");
  }

  function drawStage(f) {
    ctx.globalAlpha = 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = background.base;
    ctx.fillRect(0, 0, W, H);
    if (stage) {
      // one slow drift over the whole video keeps the stage alive
      const t = f / fps;
      const s = 0.955 + 0.045 * Math.min(1, f / Math.max(1, frames - 1));
      const dw = stage.width * s, dh = stage.height * s;
      const roomX = (dw - W) / 2, roomY = (dh - H) / 2;
      ctx.drawImage(stage, -roomX + roomX * 0.8 * Math.sin(t * 0.19), -roomY + roomY * 0.8 * Math.cos(t * 0.15), dw, dh);
    } else {
      // procedural mesh: large soft color clouds with very slow drift
      // (the OpenAI-launch-video look, generated, no asset, no license)
      const t = (f * 1000) / fps;
      for (const b of background.blobs) {
        const bx = b.cx + Math.sin(t * 0.00045 + b.phase) * b.amp;
        const by = b.cy + Math.cos(t * 0.00032 + b.phase * 1.7) * b.amp;
        const bg = ctx.createRadialGradient(bx, by, 0, bx, by, b.r);
        bg.addColorStop(0, "rgba(" + b.color + ",0.6)");
        bg.addColorStop(0.65, "rgba(" + b.color + ",0.22)");
        bg.addColorStop(1, "rgba(" + b.color + ",0)");
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, W, H);
      }
      if (!background.light) {
        // dark stages get a soft key light from above
        const glow = ctx.createRadialGradient(W / 2, -H * 0.35, 60, W / 2, -H * 0.35, H * 1.15);
        glow.addColorStop(0, "rgba(122,150,255,0.14)");
        glow.addColorStop(1, "rgba(122,150,255,0)");
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, W, H);
      }
    }
  }

  // each block: lines of text at a size that fits, placed, with ink chosen
  // from the stage actually behind it
  const STYLE = {
    hook: { size: 116, min: 60, weight: 640, lines: 3, width: W * 0.8, track: -0.032, lead: 1.06 },
    end: { size: 150, min: 72, weight: 660, lines: 2, width: W * 0.84, track: -0.036, lead: 1.02 },
    sub: { size: 46, min: 30, weight: 450, lines: 2, width: W * 0.66, track: -0.012, lead: 1.25 },
    caption: { size: 54, min: 34, weight: 560, lines: 1, width: W * 0.84, track: -0.022, lead: 1.1 },
  };
  function setType(c, st, size) {
    c.font = st.weight + " " + size + "px " + FAMILY;
    c.letterSpacing = (st.track * size).toFixed(2) + "px";
  }
  function layoutText(text, st) {
    let size = st.size;
    for (;;) {
      setType(ctx, st, size);
      const lines = balanceLines(text, st.width, st.lines, (s) => ctx.measureText(s).width);
      if (lines || size <= st.min) {
        // at the smallest size, more lines rather than text off the canvas
        return { st, size, lines: lines || balanceLines(text, st.width, 99, (s) => ctx.measureText(s).width) || [text] };
      }
      size = Math.max(st.min, size - 4);
    }
  }
  const blockH = (b) => b.lines.length * b.size * b.st.lead;
  if (overlays.length > 0) drawStage(0);
  const texts = overlays.map((o) => {
    const main = layoutText(o.text, STYLE[o.kind]);
    const sub = o.sub ? layoutText(o.sub, STYLE.sub) : null;
    const gap = sub ? main.size * 0.3 : 0;
    const total = blockH(main) + gap + (sub ? blockH(sub) : 0);
    const bottom = C.y + C.h;
    const cy = o.kind === "caption" ? bottom + (H - bottom) / 2 : H / 2;
    const top = cy - total / 2;
    // WCAG-weighted brightness of the stage under the block
    const y0 = Math.max(0, Math.floor(top)), hh = Math.max(1, Math.min(H - y0, Math.ceil(total)));
    const px = ctx.getImageData(Math.floor(W * 0.2), y0, Math.floor(W * 0.6), hh).data;
    let sum = 0, n = 0;
    for (let i = 0; i < px.length; i += 4 * 97) { sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]; n++; }
    return { main, sub, gap, top, dark: sum / n > 165 };
  });
  function drawBlock(b, y, color) {
    setType(ctx, b.st, b.size);
    ctx.fillStyle = color;
    b.lines.forEach((l, i) => ctx.fillText(l, W / 2, y + (i + 0.5) * b.size * b.st.lead));
  }
  // the opening line is readable from the first frame, then lights up word by
  // word at reading pace
  function drawLitBlock(b, y, color, t) {
    setType(ctx, b.st, b.size);
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    const words = b.lines.map((l) => l.split(" "));
    const step = Math.min(0.14, 1.1 / words.flat().length);
    const alpha = ctx.globalAlpha;
    let n = 0;
    words.forEach((line, i) => {
      let x = W / 2 - ctx.measureText(b.lines[i]).width / 2;
      const gap = ctx.measureText(" ").width;
      for (const w of line) {
        const p = Math.max(0, Math.min(1, (t - 0.15 - n++ * step) / 0.45));
        ctx.globalAlpha = alpha * (0.34 + 0.66 * p * p * (3 - 2 * p));
        ctx.fillText(w, x, y + (i + 0.5) * b.size * b.st.lead);
        x += ctx.measureText(w).width + gap;
      }
    });
    ctx.globalAlpha = alpha;
    ctx.textAlign = "center";
  }
  function drawOverlays(f) {
    overlays.forEach((o, i) => {
      if (f < o.start || f >= o.end) return;
      const smooth = (x) => { const c = Math.max(0, Math.min(1, x)); return c * c * (3 - 2 * c); };
      let a = 1;
      if (o.fadeIn > 0) a = Math.min(a, smooth((f - o.start + 1) / o.fadeIn));
      if (o.fadeOut > 0) a = Math.min(a, smooth((o.end - f) / o.fadeOut));
      const t = texts[i];
      // the cards breathe: a slow push over their whole length
      const s = o.kind === "caption" ? 1 : 1 + 0.03 * ((f - o.start) / Math.max(1, o.end - o.start));
      ctx.save();
      ctx.globalAlpha = a;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.translate(W / 2, H / 2);
      ctx.scale(s, s);
      ctx.translate(-W / 2, -H / 2);
      const ink = t.dark ? "#14141a" : "#ffffff";
      if (o.kind !== "caption") {
        // a card is read against the whole stage, whose brightness varies
        // under the lines: even it out towards the ink's opposite
        ctx.fillStyle = t.dark ? "rgba(255,255,255,0.30)" : "rgba(4,6,24,0.30)";
        ctx.fillRect(-W, -H, 3 * W, 3 * H);
      }
      if (!t.dark) { ctx.shadowColor = "rgba(0,0,20,0.28)"; ctx.shadowBlur = 36; }
      // text comes into focus as it fades, instead of only fading
      if (a < 0.995) ctx.filter = "blur(" + ((1 - a) * (o.kind === "caption" ? 8 : 18)).toFixed(2) + "px)";
      if (o.kind === "hook") drawLitBlock(t.main, t.top, ink, (f - o.start) / fps);
      else drawBlock(t.main, t.top, ink);
      if (t.sub) {
        const late = smooth((f - o.start) / fps / 0.6 - 0.45);
        ctx.filter = late < 0.995 ? "blur(" + ((1 - late) * 12).toFixed(2) + "px)" : "none";
        ctx.globalAlpha = a * late * 0.82;
        drawBlock(t.sub, t.top + blockH(t.main) + t.gap, ink);
      }
      ctx.restore();
    });
  }

  // --- encoder: H.264 annexb so Node can mux the raw stream with ffmpeg -c copy ---
  const chunks = [];
  const ENCODED_BYTES_CAP = ${MAX_ENCODED_BYTES};
  let totalEncodedBytes = 0;
  let encodeError = null;
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      totalEncodedBytes += buf.length;
      if (totalEncodedBytes > ENCODED_BYTES_CAP) {
        // a throw here vanishes inside the codec callback and the truncated
        // stream would upload as a "success", surface it via encodeError,
        // which the encode loop checks every frame
        if (!encodeError) encodeError = new Error("encoded result exceeds " + ENCODED_BYTES_CAP + " byte cap");
        return;
      }
      chunks.push(buf);
    },
    error: (e) => { encodeError = e; },
  });
  const encoderConfig = {
    codec: "avc1.640028",
    width: W, height: H,
    framerate: fps,
    // a ceiling, not a floor: crisp thin strokes in 1080p60 text need well
    // over 10 Mbps when the camera moves, while the encoder buffers every
    // chunk in-page, so a much higher rate risks an in-tab OOM on long takes.
    // Static screens legitimately encode far below it.
    bitrate: ${ENCODER_BITRATE},
    bitrateMode: "constant",
    avc: { format: "annexb" },
  };
  // Probe BEFORE configuring: a clear one-line failure beats a cryptic
  // mid-render encoder error.
  const support = await VideoEncoder.isConfigSupported(encoderConfig);
  if (!support.supported) {
    throw new Error("H.264 (avc1.640028) encoding not supported by this Chromium, cannot render");
  }
  encoder.configure(encoderConfig);

  // --- sequential source-frame cache (frames are consumed in order; a blended
  //     frame needs its NEXT source too, so cache by index and prune anything
  //     behind the playhead, holds at most 2 decoded bitmaps) ---
  const bmpCache = new Map();
  async function sourceBitmap(idx) {
    let bmp = bmpCache.get(idx);
    if (bmp) return bmp;
    const resp = await fetchOk("/take/" + sourceFiles[idx]);
    const full = await createImageBitmap(await resp.blob());
    // pre-resample ONCE per source frame to the largest size it is ever drawn
    // at (content width × the closest zoom, with headroom): every blur pass then
    // draws a small downscale, which 'high' smoothing renders cleanly, instead
    // of resampling the full 3840px frame up to 32 times per output frame
    const maxW = Math.ceil(C.w * ${(RESULT_ZOOM_MAX * 1.05).toFixed(3)});
    if (full.width > maxW) {
      bmp = await createImageBitmap(full, {
        resizeWidth: maxW,
        resizeHeight: Math.round((full.height * maxW) / full.width),
        resizeQuality: "high",
      });
      full.close();
    } else {
      bmp = full;
    }
    bmpCache.set(idx, bmp);
    return bmp;
  }
  function pruneBitmaps(minIdx) {
    for (const [i, b] of bmpCache) {
      if (i < minIdx) { b.close(); bmpCache.delete(i); }
    }
  }

  function roundedPath(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  // macOS pointer with accurate proportions, rounded
  // joins, soft drop shadow, micro-squeeze on click. Tip at (0,0).
  function drawCursor(c, x, y, pulse) {
    c.save();
    c.translate(x, y);
    if (pulse > 0) {
      // understated click ring, expands and fades
      c.beginPath();
      c.arc(2, 2, 17 + 26 * (1 - pulse), 0, Math.PI * 2);
      c.strokeStyle = "rgba(120,150,255," + (0.35 * pulse).toFixed(3) + ")";
      c.lineWidth = 2;
      c.stroke();
    }
    const squeeze = 1 - 0.1 * pulse; // presses in slightly on click
    c.scale(1.75 * squeeze, 1.75 * squeeze);
    c.shadowColor = "rgba(0,0,0,0.38)";
    c.shadowBlur = 5;
    c.shadowOffsetY = 1.5;
    c.lineJoin = "round";
    c.beginPath();
    c.moveTo(0, 0);
    c.lineTo(0, 17.2);
    c.lineTo(4.1, 13.4);
    c.lineTo(7.0, 20.1);
    c.lineTo(9.7, 18.9);
    c.lineTo(6.9, 12.4);
    c.lineTo(12.4, 12.1);
    c.closePath();
    c.fillStyle = "#1a1a1f";
    c.fill();
    c.shadowColor = "transparent";
    c.strokeStyle = "rgba(255,255,255,.95)";
    c.lineWidth = 1.4;
    c.stroke();
    c.restore();
  }

  const t0 = performance.now();

  for (let f = 0; f < frames; f++) {
    pruneBitmaps(sourceByFrame[f]);
    const bmp = await sourceBitmap(sourceByFrame[f]);
    // temporal cross-blend: nav crossfades + gap smoothing from the plan
    const blendIdx = blend[f * 2];
    const blendK = blend[f * 2 + 1];
    const bmpB = blendIdx >= 0 && blendK > 0 ? await sourceBitmap(blendIdx) : null;

    // 1) motion-blur accumulation on the side canvas: additive 'lighter' at
    //    1/8 alpha per subframe = true average (full opacity where static,
    //    soft trails where the camera moves)
    actx.globalCompositeOperation = "source-over";
    actx.setTransform(1, 0, 0, 1, 0, 0);
    actx.clearRect(0, 0, W, H);

    // camera transform at fractional shutter position p ∈ [0,1], lerped
    // between the plan's subframe samples so pass count is decoupled from
    // sample count
    const camAt = (p) => {
      const fi = p * (SUB - 1);
      const i0 = Math.floor(fi), k = fi - i0;
      const a = (f * SUB + i0) * 3;
      const b = (f * SUB + Math.min(i0 + 1, SUB - 1)) * 3;
      const z = camera[a] + (camera[b] - camera[a]) * k;
      const offX = camera[a + 1] + (camera[b + 1] - camera[a + 1]) * k;
      const offY = camera[a + 2] + (camera[b + 2] - camera[a + 2]) * k;
      return [z, offX, offY];
    };

    // adaptive blur: pass count scales with the LARGEST corner displacement
    // across the shutter so ghost spacing stays ≤ 1px everywhere
    const passes = blurPassCount(camAt(0), camAt(1), C, MAX_PASSES);
    if (passes > 1) actx.globalCompositeOperation = "lighter";
    actx.globalAlpha = 1 / passes;

    const cur = cursor.slice(f * 3, f * 3 + 3);
    for (let s = 0; s < passes; s++) {
      const [z, offX, offY] = camAt(passes === 1 ? 0.5 : s / (passes - 1));
      actx.setTransform(z, 0, 0, z, offX, offY);
      actx.save();
      // content clipped to rounded window, NO shadow in the blur loop
      roundedPath(actx, C.x, C.y, C.w, C.h, layout.cornerRadius);
      actx.clip();
      if (bmpB) {
        // (1−k)·A + k·B per pass: under 'lighter' both terms scale by 1/passes
        // and sum to the true average; under single-pass source-over, drawing
        // A opaque then B at k composes to the exact same lerp
        actx.globalAlpha = passes > 1 ? (1 - blendK) / passes : 1;
        actx.drawImage(bmp, C.x, C.y, C.w, C.h);
        actx.globalAlpha = passes > 1 ? blendK / passes : blendK;
        actx.drawImage(bmpB, C.x, C.y, C.w, C.h);
      } else {
        actx.drawImage(bmp, C.x, C.y, C.w, C.h);
      }
      actx.restore();
    }

    // 2) final composite: stage, titles, then the averaged content layer.
    //    The window can be part-faded, small and tilted (entering, leaving,
    //    changing scene).
    drawStage(f);
    // vignette pulls the eye to the window and fades out as the camera zooms
    // in. It darkens the stage only: over the window it would grey a white app.
    const zNow = camera[(f * SUB + (SUB - 1)) * 3];
    const vigA = Math.max(0, Math.min(1, (1.55 - zNow) / 0.55)) * background.vignette;
    if (vigA > 0.01) {
      const vig = ctx.createRadialGradient(W / 2, H / 2, H * 0.55, W / 2, H / 2, H * 1.05);
      vig.addColorStop(0, "rgba(0,0,0,0)");
      vig.addColorStop(1, "rgba(0,0,0," + vigA.toFixed(3) + ")");
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, W, H);
    }
    const winA = win[f * 3], winS = win[f * 3 + 1], winT = win[f * 3 + 2];
    if (winA > 0.002) {
      const [z, offX, offY] = camAt(0.5);
      // the window layer: shadow, footage, edge and cursor as one object, so it
      // fades, scales and tilts as one
      lctx.setTransform(1, 0, 0, 1, 0, 0);
      lctx.clearRect(0, 0, W, H);
      // shadows: drawn ONCE per frame at mid-shutter. They are already soft,
      // so motion-blurring them is invisible, but stacking copies creates
      // concentric banding. A wide one for height, a tight one for contact.
      lctx.setTransform(z, 0, 0, z, offX, offY);
      roundedPath(lctx, C.x, C.y, C.w, C.h, layout.cornerRadius);
      lctx.fillStyle = "#000";
      for (const [blur, y, a] of background.light ? [[120, 56, 0.34], [26, 8, 0.16]] : [[120, 56, 0.62], [26, 8, 0.34]]) {
        lctx.shadowColor = "rgba(0,0,0," + a + ")";
        lctx.shadowBlur = blur;
        lctx.shadowOffsetY = y;
        lctx.fill();
      }
      lctx.shadowColor = "transparent";
      lctx.setTransform(1, 0, 0, 1, 0, 0);
      lctx.drawImage(accumCanvas, 0, 0);
      // a hairline of light on the window's edge, brightest at the top
      lctx.setTransform(z, 0, 0, z, offX, offY);
      const rim = lctx.createLinearGradient(0, C.y, 0, C.y + C.h);
      rim.addColorStop(0, "rgba(255,255,255,0.42)");
      rim.addColorStop(0.25, "rgba(255,255,255,0.14)");
      rim.addColorStop(1, "rgba(255,255,255,0.08)");
      lctx.strokeStyle = rim;
      lctx.lineWidth = 1.5 / z;
      lctx.stroke();
      // 3) cursor: drawn SHARP on the final composite (dark pixels vanish in the
      //    additive blur layer). It still tracks the camera, at mid-shutter like
      //    the shadow: the content is the shutter average, so an end-of-shutter
      //    cursor would lead its target by half a shutter during a fast zoom.
      lctx.setTransform(1, 0, 0, 1, z * cur[0] + offX, z * cur[1] + offY);
      // damped scale (sqrt z): full proportional growth distracts, but a
      // fixed-size cursor detaches from the content; sqrt keeps it cohesive
      // while barely growing (~1.2x at max zoom)
      const cs = Math.sqrt(z);
      lctx.scale(cs, cs);
      drawCursor(lctx, 0, 0, cur[2]);

      const source = tilted && Math.abs(winT) > 1e-4 ? tilted(layer, winT) : layer;
      ctx.globalAlpha = winA;
      ctx.drawImage(source, (W - W * winS) / 2, (H - H * winS) / 2, W * winS, H * winS);
      ctx.globalAlpha = 1;
    }

    // 4) cards and captions: on the stage, never over the window
    drawOverlays(f);

    // 5) picture fade from / to black, matching the music bed's afades
    {
      const ease = (x) => x * x * (3 - 2 * x);
      const fin = fade ? fade.inFrames : 0, fout = fade ? fade.outFrames : 0;
      let dark = 0;
      if (f < fin) dark = 1 - ease((f + 1) / (fin + 1));
      if (f >= frames - fout) dark = Math.max(dark, ease((f - (frames - fout) + 1) / fout));
      if (dark > 0.002) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = dark;
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, W, H);
        ctx.globalAlpha = 1;
      }
    }

    const vf = new VideoFrame(canvas, { timestamp: Math.round((f * 1e6) / fps) });
    encoder.encode(vf, { keyFrame: f % 120 === 0 });
    vf.close();
    if (encodeError) throw encodeError;
    // Real backpressure: drain the queue, do not nap once and hope.
    while (encoder.encodeQueueSize > 4) {
      await new Promise((r) => setTimeout(r, 8));
      if (encodeError) throw encodeError;
    }
    if (f % 120 === 0) log("frame " + f + "/" + frames);
  }

  await encoder.flush();
  if (encodeError) throw encodeError;
  encoder.close();
  for (const b of bmpCache.values()) b.close();
  bmpCache.clear();
  if (bgImage) bgImage.close();

  const total = chunks.reduce((a, c) => a + c.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  log("encoded " + frames + " frames, " + (total / 1048576).toFixed(1) + "MB in " +
      ((performance.now() - t0) / 1000).toFixed(1) + "s");

  const resp = await fetch("/result", {
    method: "POST",
    headers: { "x-render-token": TOKEN },
    body: out,
  });
  if (!resp.ok) throw new Error("result upload failed: " + resp.status);
  log("DONE");
}

main().catch((e) => console.log("[render] FATAL " + (e && e.message ? e.message : e)));
</script>
</body></html>`;
