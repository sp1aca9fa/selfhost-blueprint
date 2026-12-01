// Design base: the fit check (docs/design.md). Screenshots pages at the design sizes, light and dark, and
// reports what breaks the size rule: a page taller than the window at desktop sizes ("scrolls N px"),
// a page on the 4K not enlarged to the full HD layout ("not enlarged"), sideways page scroll at any
// size, console errors, failed requests.
// Generic version of the 6 Levels sample's shared/shoot.mjs.
//
// Usage: node design/shoot.mjs <outdir> <page> [page ...] [--sizes=fhd,phone] [--themes=light] [--query=a=1&b=2]
//   <page>: a URL (http://localhost:3000/positions) or an .html file path.
//   Each page opens with ?theme=<light|dark> plus --query, and the browser's colour scheme set to match.
//   Writes <outdir>/<page name>-<size>-<theme>.png (full page). Last line: the verdict; exit 1 on problems.
// Playwright comes from the project (playwright or playwright-core in node_modules), nothing is downloaded.
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";

// [label, viewport w, h, screen w, h]. The layouts of the size rule (the owner, G28, 2026-11-29):
// phone; half (a portrait full HD screen, and a half window on a 4K at Windows 100%); desktop at full HD
// (1920x940 window); and one full 4K window to check the page is enlarged, not relaid. scale.js zooms
// by screen width, so the 4K sizes lay out at half their pixels.
export const SIZES = [
  ["phone", 390, 844, 390, 844],
  ["portrait", 1080, 1790, 1080, 1920],
  ["fhd", 1920, 940, 1920, 1080],
  ["4khalf", 1920, 2030, 3840, 2160],
  ["4k", 3840, 2030, 3840, 2160],
];
export const THEMES = ["light", "dark"];
// Sizes where the main view must fit the window (the desktop and half layouts on the full HD and 4K).
export const FIT = new Set(["fhd", "4khalf", "4k"]);

export function parseArgs(argv) {
  const opt = { sizes: SIZES, themes: THEMES, query: "" };
  const rest = [];
  for (const a of argv) {
    const m = /^--(\w+)=(.*)$/.exec(a);
    if (!m) { rest.push(a); continue; }
    const [, k, v] = m;
    if (k === "sizes") {
      const want = v.split(",").filter(Boolean);
      const bad = want.filter((w) => !SIZES.some((s) => s[0] === w));
      if (bad.length || !want.length) throw new Error(`unknown size: ${bad.join(",") || "(none)"}`);
      opt.sizes = SIZES.filter((s) => want.includes(s[0]));
    } else if (k === "themes") {
      const want = v.split(",").filter(Boolean);
      if (!want.length || want.some((t) => !THEMES.includes(t))) throw new Error(`unknown theme in: ${v}`);
      opt.themes = want;
    } else if (k === "query") opt.query = v.replace(/^\?/, "");
    else throw new Error(`unknown option: --${k}`);
  }
  const [out, ...pages] = rest;
  if (!out || !pages.length) throw new Error("usage: node design/shoot.mjs <outdir> <page> [page ...] [--sizes=..] [--themes=..] [--query=..]");
  return { out, pages, ...opt };
}

// A URL for a page argument: http(s) and file URLs as given, anything else a file path.
export function pageUrl(arg, theme, query) {
  const base = /^(https?|file):/.test(arg) ? arg : pathToFileURL(path.resolve(arg)).href;
  const u = new URL(base);
  for (const [k, v] of new URLSearchParams(query)) u.searchParams.set(k, v);
  u.searchParams.set("theme", theme);
  return u.href;
}

// A file name for a page: its last two path parts ("saku/positions.html" -> "saku-positions").
export function pageName(arg) {
  const p = /^(https?|file):/.test(arg) ? new URL(arg).pathname : arg;
  const parts = p.replace(/\.html?$/, "").split(/[\\/]/).filter(Boolean).slice(-2);
  return parts.join("-") || "index";
}

// The layout width a size must get: its window width scaled as on a full HD monitor (1920 on the 4K,
// 960 for the half window there), so a bigger monitor enlarges the page and never relays it.
export function layoutWidth(label) {
  const s = SIZES.find((x) => x[0] === label);
  if (!s) throw new Error(`unknown size: ${label}`);
  return Math.round(s[1] * 1920 / Math.max(s[3], 1920));
}

// What a measured page breaks. m: { sw, iw, sh, ih } (scroll and window width and height, CSS px) and
// z, the zoom on <html> as the browser computes it (1 when scale.js did not run).
export function problemsOf(label, m) {
  const out = [];
  if (m.sw > m.iw + 1) out.push("horizontal page scroll");
  if (FIT.has(label) && m.sh > m.ih + 2) out.push(`scrolls ${m.sh - m.ih} px`);
  const want = layoutWidth(label), got = Math.round(m.iw / m.z);
  if (!(m.z > 0)) out.push("zoom unknown: could not read the zoom on <html>");
  else if (Math.abs(got - want) > 1) out.push(`not enlarged: lays out ${got} px wide, not ${want} (load design/scale.js first)`);
  return out;
}

function loadPlaywright() {
  const req = createRequire(path.join(process.cwd(), "package.json"));
  for (const name of ["playwright", "playwright-core"]) {
    try { return req(name); } catch { /* try the next */ }
  }
  throw new Error("Playwright not found: run from a project with playwright or playwright-core installed");
}

async function main() {
  let a;
  try { a = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  const { chromium } = loadPlaywright();
  fs.mkdirSync(a.out, { recursive: true });
  const browser = await chromium.launch();
  let bad = 0, shots = 0;
  for (const p of a.pages) {
    if (!/^(https?|file):/.test(p) && !fs.existsSync(p)) { console.log(`MISSING ${p}`); bad++; continue; }
    for (const [label, w, h, sw, sh] of a.sizes) {
      for (const theme of a.themes) {
        const ctx = await browser.newContext({ viewport: { width: w, height: h }, screen: { width: sw, height: sh },
          deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
        const page = await ctx.newPage();
        const errs = [];
        page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
        page.on("pageerror", (e) => errs.push(String(e)));
        page.on("requestfailed", (r) => errs.push("request failed: " + r.url()));
        await page.goto(pageUrl(p, theme, a.query), { waitUntil: "networkidle" });
        await page.waitForTimeout(400);
        const name = `${pageName(p)}-${label}-${theme}.png`;
        await page.screenshot({ path: path.join(a.out, name), fullPage: true });
        const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth,
          sh: document.documentElement.scrollHeight, ih: window.innerHeight,
          z: parseFloat(getComputedStyle(document.documentElement).zoom) }));
        const all = [...new Set(errs), ...problemsOf(label, m)];
        shots++;
        if (all.length) { bad++; console.log(`${name}: ${all.join(" | ")}`); }
        await ctx.close();
      }
    }
  }
  await browser.close();
  console.log(bad ? `FAIL: ${bad} of ${shots} shots with problems` : `PASS: ${shots} shots clean`);
  process.exit(bad ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
