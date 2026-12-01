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
