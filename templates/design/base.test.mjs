// Tests for the design base's static files (no browser): levels.js's number helpers and tokens.css.
// They read the files next to this test; a project that keeps this test in scripts/ while design/ sits
// in its static files sets DESIGN_DIR to that folder (docs/design.md, "Using the base").
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const dir = process.env.DESIGN_DIR || path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");

// levels.js in a bare context: just enough of a page for its load-time code (listeners, the root element).
function loadC() {
  const noop = () => {};
  const document = { documentElement: { classList: { add: noop }, getAttribute: () => null },
    addEventListener: noop, readyState: "complete" };
  const window = { addEventListener: noop };
  const ctx = { window, document, location: { search: "" } };
  vm.createContext(ctx);
  vm.runInContext(read("levels.js"), ctx, { filename: "levels.js" });
  return window.C;
}

const UNKNOWN = [null, undefined, NaN, Infinity, -Infinity, "", "  ", "n/a", {}, [], true];

test("levels.js: an unknown value formats as \"No data\" in every number helper, never 0, NaN or ∞", () => {
  const C = loadC();
  for (const v of UNKNOWN) {
    const label = String(v);
    assert.equal(C.n(v), "No data", "n " + label);
    assert.equal(C.n(v, 2), "No data", "n,2 " + label);
    assert.equal(C.yen(v), "No data", "yen " + label);
    assert.equal(C.usd(v), "No data", "usd " + label);
    assert.equal(C.signedYen(v), "No data", "signedYen " + label);
    assert.equal(C.pct(v), "No data", "pct " + label);
    assert.equal(C.figYen(v), "No data", "figYen " + label);
    assert.equal(C.figYen(v, true), "No data", "figYen signed " + label);
  }
});

test("levels.js: known values keep their sign, currency and digits; 0 is a known value", () => {
  const C = loadC();
  assert.equal(C.n(1234.5), "1,235");
  assert.equal(C.n(1234.5, 2), "1,234.50");
  assert.equal(C.n("1234"), "1,234"); // a numeric string is a number
  assert.equal(C.yen(-1500), "-¥1,500");
  assert.equal(C.yen(0), "¥0");
  assert.equal(C.usd(12.3), "$12.30");
  assert.equal(C.signedYen(2000), "▲ +¥2,000");
  assert.equal(C.signedYen(-2000), "▼ -¥2,000");
  assert.equal(C.signedYen(0), "▲ +¥0");
  assert.equal(C.pct(3.14159), "+3.1%");
  assert.equal(C.pct(-2, 0), "-2%");
  assert.equal(C.pct(0), "0.0%");
  assert.equal(C.figYen(1500), '<span class="amt"><span><span class="cur">¥</span>1,500</span></span>');
  assert.equal(C.figYen(-1500, true), '<span class="amt"><span>-<span class="cur">¥</span>1,500</span></span>');
  assert.equal(C.figYen(0, true), '<span class="amt"><span>+<span class="cur">¥</span>0</span></span>');
});

// A chart box for C.line and C.bars: a fixed size, and the stubs their hover code asks of the drawn svg.
function chartBox() {
  const stub = () => ({ style: {}, setAttribute: () => {}, addEventListener: () => {}, getBoundingClientRect: () => ({ left: 0, width: 600 }),
    querySelector: () => stub(), querySelectorAll: () => [stub(), stub(), stub()] });
  return { clientWidth: 600, clientHeight: 240, classList: { contains: () => false }, style: {}, innerHTML: "",
    querySelector: () => stub() };
}
// The d of each drawn line (the stroked paths, not the area fills).
const linePaths = (html) => [...html.matchAll(/<path d="([^"]*)" style="fill:none/g)].map((m) => m[1]);

test("levels.js C.line: an unknown value is a missing point, never NaN in the path or a 0 point", () => {
  const C = loadC();
  const x = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05"];
  const draw = (values, gaps) => { const el = chartBox(); C.line(el, { x, series: [{ name: "a", values, color: "red", gaps }] }); return el.innerHTML; };
  const clean = draw([10, 20, null, 40, 50]);
  for (const v of [NaN, undefined, Infinity, "", "n/a"]) {
    const html = draw([10, 20, v, 40, 50]);
    assert.doesNotMatch(html, /NaN|Infinity/, String(v));
    assert.deepEqual(linePaths(html), linePaths(clean), String(v) + " is drawn like null");
    assert.equal(linePaths(html)[0].match(/[ML]/g).length, 4, String(v) + ": four points");
  }
  // with gaps the line breaks at the unknown value: two pieces
  assert.equal(linePaths(draw([10, 20, NaN, 40, 50], true))[0].match(/M/g).length, 2);
  // a numeric string is a number; an all-unknown series draws no line and no NaN axis
  assert.deepEqual(linePaths(draw([10, 20, "30", 40, 50])), linePaths(draw([10, 20, 30, 40, 50])));
  const none = draw([NaN, null, undefined, "", Infinity]);
  assert.equal(linePaths(none).length, 0);
  assert.doesNotMatch(none, /NaN|Infinity/);
});

test("levels.js C.bars: an unknown bin gets no bar and no title; its label stays", () => {
  const C = loadC();
  const draw = (vs) => { const el = chartBox(); C.bars(el, { bins: vs.map((v, i) => ({ label: "b" + i, v, color: "red" })) }); return el.innerHTML; };
  for (const v of [null, undefined, NaN, Infinity, "", "n/a"]) {
    const html = draw([5, v, -3]);
    assert.equal((html.match(/<rect /g) || []).length, 2, String(v) + ": two bars");
    assert.doesNotMatch(html, /b1: /, String(v) + ": no title for the unknown bin");
    assert.match(html, />b1<\/text>/, String(v) + ": the label stays");
    assert.doesNotMatch(html, /NaN|Infinity|null|undefined/, String(v));
  }
  // all known bins negative, with or without a missing one: bars hang from a 0 line inside the chart
  for (const vs of [[-3, null], [-3, -1]]) {
    const html = draw(vs);
    const ys = [...html.matchAll(/<rect [^>]*\by="(-?[\d.]+)"/g)].map((m) => +m[1]);
    assert.ok(ys.length > 0 && ys.every((y) => y >= 14), JSON.stringify(vs) + ": bars start inside the chart, got " + ys);
    assert.match(html, />0<\/text>/, JSON.stringify(vs) + ": a 0 tick");
  }
  // 0 is a known value: a bar (1 px) with its title
  assert.match(draw([5, 0, -3]), /<title>b1: 0<\/title>/);
  // no known bin at all: no bar, a 0 to 1 scale, no NaN
  const none = draw([null, NaN]);
  assert.equal((none.match(/<rect /g) || []).length, 0);
  assert.doesNotMatch(none, /NaN|Infinity/);
});

// tokens.css as a list of [selector list, body] rules (comments dropped).
function rules(css) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m; (m = re.exec(css.replace(/\/\*[\s\S]*?\*\//g, ""))); ) {
    out.push([m[1].split(",").map((s) => s.trim().replace(/\s+/g, " ")), m[2]]);
  }
  return out;
}

test("tokens.css loads nothing from the network (no @import, no remote url)", () => {
  const css = read("tokens.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /@import/);
  assert.doesNotMatch(css, /url\(\s*["']?(https?:)?\/\//);
});

test("tokens.css: every Pro rule also covers a page with no data-level (Pro is the default level)", () => {
  const all = rules(read("tokens.css"));
  const pro = all.filter(([sels]) => sels.some((s) => s.includes('[data-level="pro"]')));
  assert.ok(pro.length >= 3, "the Pro blocks are found");
  for (const [sels] of pro) {
    for (const s of sels.filter((x) => x.includes('[data-level="pro"]'))) {
      const bare = s.replace('[data-level="pro"]', "");
      const not = s.replace('[data-level="pro"]', ":not([data-level])");
      // A level block may use the bare twin (the other levels' blocks are more specific and win). A rule
      // that also names [data-app] must use :not([data-level]): a bare twin would weigh the same as the
      // app accent rules and override Friendly's tint too.
      if (s.includes("[data-app]")) assert.ok(sels.includes(not), `${s} needs a ${not} twin`);
      else assert.ok(sels.includes(bare) || sels.includes(not), `${s} has no default (no data-level) twin`);
    }
  }
});

// A chart element stub: records the SVG and the legend text C.line writes.
function chartEl() {
  const noop = () => {};
  const node = () => ({ style: {}, setAttribute: noop, addEventListener: noop,
    querySelector: () => node(), querySelectorAll: () => [node(), node(), node()] });
  const el = { clientWidth: 600, clientHeight: 240, style: {}, classList: { contains: () => false },
    querySelector: () => node(), addEventListener: noop, html: "" };
  Object.defineProperty(el, "innerHTML", { set(v) { el.html = v; }, get() { return el.html; } });
  const legend = { html: "" };
  Object.defineProperty(legend, "innerHTML", { set(v) { legend.html = v; }, get() { return legend.html; } });
  return { el, legend };
}

test("levels.js C.line: on a log scale, values, lines and bands at or below 0 are missing, never NaN", () => {
  const C = loadC();
  const { el, legend } = chartEl();
  C.line(el, { x: ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"], log: true, legend,
    series: [{ name: "A", values: [10, 0, 100, -5], color: "#000" }],
    hlines: [{ y: 0, color: "#f00", label: "zero" }, { y: 50, color: "#0f0" }], bands: [{ from: -1, to: 0, color: "#00f", fit: true }] });
  assert.ok(el.html.length > 0, "drew something");
  assert.doesNotMatch(el.html, /NaN|Infinity/);
  assert.match(legend.html, /No data/, "the last value (-5) shows as No data");
  const { el: el2 } = chartEl();
  C.line(el2, { x: ["a", "b"], log: true, series: [{ name: "B", values: [0, -1], color: "#000" }] });
  assert.doesNotMatch(el2.html, /NaN|Infinity/, "no positive value at all");
  const { el: el3 } = chartEl();
  C.line(el3, { x: ["a", "b"], log: true, series: [{ name: "C", values: [1, 10], color: "#000", area: true, areaBase: 0 }] });
  assert.doesNotMatch(el3.html, /NaN|Infinity/, "an area based at 0 on a log scale");
});

test("levels.js C.line: a missing value's legend says No data (not No trade)", () => {
  const C = loadC();
  const { el, legend } = chartEl();
  C.line(el, { x: ["a", "b"], legend, series: [{ name: "A", values: [1, null], color: "#000" }] });
  assert.match(legend.html, /No data/);
  assert.doesNotMatch(legend.html, /No trade/);
});
