// Design base: the fit check (docs/design.md). Screenshots pages at the design sizes, light and dark, and
// reports what breaks the size rule: a page taller than the window at the desktop sizes ("scrolls N
// layout px"), a page not laid out at its full HD width ("not enlarged" on a bigger monitor, "zoomed too
// far" when zoomed where it should not be), sideways page scroll at any size, console errors, failed
// requests (no answer, or HTTP 400 and up). A failed font request is a warning only (WARN line): the
// base loads no web font, so one comes from the project's own font files and the page still renders
// with the fallback.
// Generic version of the 6 Levels sample's shared/shoot.mjs. A project keeps it in scripts/, not in
// the static design/ folder (docs/design.md, "Using the base").
//
// Usage: node scripts/shoot.mjs <outdir> <page> [page ...] [--sizes=fhd,phone] [--themes=light] [--query=a=1&b=2]
//   <page>: a URL (http://localhost:3000/positions) or an .html file path.
//   Each page opens with ?theme=<light|dark> plus --query, and the browser's colour scheme set to match.
//   Writes <outdir>/<page name>-<size>-<theme>.png (full page); two pages with the same name refuse.
//   Last line: the verdict; exit 1 on problems (the fit check's FAIL counts as a CHECKS failure).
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
// Sizes where the main view must fit the window: the desktop layout, at full HD and on the full 4K
// window. G28 rule 2 says "on desktop"; the half layout (portrait, 4khalf) is its own layout and may
// scroll like the phone.
export const FIT = new Set(["fhd", "4k"]);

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
  if (!out || !pages.length) throw new Error("usage: node scripts/shoot.mjs <outdir> <page> [page ...] [--sizes=..] [--themes=..] [--query=..]");
  // Two pages that map to one file name would overwrite each other's screenshots: refuse.
  const seen = new Map();
  for (const p of pages) {
    const n = pageName(p);
    if (seen.has(n)) throw new Error(`two pages share the file name "${n}": ${seen.get(n)} and ${p}`);
    seen.set(n, p);
  }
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

// A file name for a page: its last two path parts ("saku/positions.html" -> "saku-positions"), and for
// a URL its query and hash as a slug ("/app/positions#tab=a" -> "app-positions-tab-a"), so page tabs
// get their own shots.
export function pageName(arg) {
  const isUrl = /^(https?|file):/.test(arg);
  const u = isUrl ? new URL(arg) : null;
  const p = isUrl ? u.pathname : arg;
  const parts = p.replace(/\.html?$/, "").split(/[\\/]/).filter(Boolean).slice(-2);
  const base = parts.join("-") || "index";
  const extra = isUrl ? (u.search + u.hash).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") : "";
  return extra ? `${base}-${extra}` : base;
}

// A failed request for a font (its type, a font file, or a font CDN): a warning, not a problem.
export function isFontRequest(url, type) {
  return type === "font" || /\.(woff2?|ttf|otf)([?#]|$)/i.test(url) || /^https?:\/\/fonts\.(googleapis|gstatic)\.com\//.test(url);
}

// What one browser event means for the check: "err" (a problem), "warn" (a font that did not load) or
// null (nothing). ev.kind: "console" { type, text }, "pageerror", "requestfailed" { url, resourceType }
// or "response" { status, url, resourceType }. Chromium also logs every failed load as a console error
// ("Failed to load resource: ..."), with no way to tell a font apart there; those are dropped, because
// the same load comes as a "response" (status 400 and up) or a "requestfailed" event, classified here.
export function classifyEvent(ev) {
  const failed = () => (isFontRequest(ev.url, ev.resourceType) ? "warn" : "err");
  switch (ev.kind) {
    case "console": return ev.type === "error" && !/^Failed to load resource\b/.test(ev.text) ? "err" : null;
    case "pageerror": return "err";
    case "requestfailed": return failed();
    case "response": return ev.status >= 400 ? failed() : null;
    default: throw new Error(`unknown event kind: ${ev.kind}`);
  }
}

// Collects one page's events: note(ev, line) classifies each; errs and warns keep one line per failed URL
// (Chromium fires both a 404 response and requestfailed for one font: two events, one problem) and
// one per distinct text otherwise.
export function eventLog() {
  const errs = new Map(), warns = new Map();
  const note = (ev, line) => {
    const c = classifyEvent(ev), key = ev.url || line;
    if (c === "err" && !errs.has(key)) errs.set(key, line); else if (c === "warn" && !warns.has(key)) warns.set(key, line);
  };
  return { note, errs, warns };
}

// The layout width a size must get: its window width scaled as on a full HD monitor (1920 on the 4K,
// 960 for the half window there), so a bigger monitor enlarges the page and never relays it.
export function layoutWidth(label) {
  const s = SIZES.find((x) => x[0] === label);
  if (!s) throw new Error(`unknown size: ${label}`);
  return Math.round(s[1] * 1920 / Math.max(s[3], 1920));
}

// What a measured page breaks. m: { sw, iw, sh, ih } (scroll and window width and height, window px) and
// z, the zoom on <html> as the browser computes it (1 when scale.js did not run). The scroll is reported
// in layout px (window px / zoom: 60 layout px on the 4K are 120 window px), the unit the page is built in;
// with no readable zoom it stays in window px, said so.
export function problemsOf(label, m) {
  const out = [];
  const z = m.z > 0 ? m.z : null;
  if (m.sw > m.iw + 1) out.push("horizontal page scroll");
  if (FIT.has(label) && m.sh > m.ih + 2) {
    out.push(z ? `scrolls ${Math.round((m.sh - m.ih) / z)} layout px` : `scrolls ${m.sh - m.ih} window px`);
  }
  if (!z) { out.push("zoom unknown: could not read the zoom on <html>"); return out; }
  const want = layoutWidth(label), got = Math.round(m.iw / z);
  if (got - want > 1) out.push(`not enlarged: lays out ${got} px wide, not ${want} (load design/scale.js first)`);
  else if (want - got > 1) out.push(`zoomed too far: lays out ${got} px wide, not ${want} (zoom ${z}; scale.js zooms only above full HD)`);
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
  let bad = 0, shots = 0, warned = 0;
  for (const p of a.pages) {
    if (!/^(https?|file):/.test(p) && !fs.existsSync(p)) { console.log(`MISSING ${p}`); bad++; continue; }
    for (const [label, w, h, sw, sh] of a.sizes) {
      for (const theme of a.themes) {
        const ctx = await browser.newContext({ viewport: { width: w, height: h }, screen: { width: sw, height: sh },
          deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
        const page = await ctx.newPage();
        const { note, errs, warns } = eventLog();
        page.on("console", (m) => note({ kind: "console", type: m.type(), text: m.text() }, m.text()));
        page.on("pageerror", (e) => note({ kind: "pageerror" }, String(e)));
        page.on("requestfailed", (r) => note({ kind: "requestfailed", url: r.url(), resourceType: r.resourceType() },
          `request failed: ${r.url()}`));
        page.on("response", (r) => note({ kind: "response", status: r.status(), url: r.url(), resourceType: r.request().resourceType() },
          `HTTP ${r.status()}: ${r.url()}`));
        await page.goto(pageUrl(p, theme, a.query), { waitUntil: "networkidle" });
        await page.waitForTimeout(400);
        const name = `${pageName(p)}-${label}-${theme}.png`;
        await page.screenshot({ path: path.join(a.out, name), fullPage: true });
        const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth,
          sh: document.documentElement.scrollHeight, ih: window.innerHeight,
          z: parseFloat(getComputedStyle(document.documentElement).zoom) }));
        const all = [...errs.values(), ...problemsOf(label, m)];
        shots++;
        if (warns.size) { warned++; console.log(`WARN ${name}: ${[...warns.values()].join(" | ")}`); }
        if (all.length) { bad++; console.log(`${name}: ${all.join(" | ")}`); }
        await ctx.close();
      }
    }
  }
  await browser.close();
  const w = warned ? ` (${warned} with font warnings)` : "";
  console.log(bad ? `FAIL: ${bad} of ${shots} shots with problems${w}` : `PASS: ${shots} shots clean${w}`);
  process.exit(bad ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
