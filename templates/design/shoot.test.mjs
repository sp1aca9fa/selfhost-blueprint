// Tests for the fit check's pure parts (no browser).
import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, pageUrl, pageName, problemsOf, layoutWidth, SIZES } from "./shoot.mjs";

test("parseArgs: defaults are every size and both themes", () => {
  const a = parseArgs(["out", "a.html"]);
  assert.equal(a.out, "out");
  assert.deepEqual(a.pages, ["a.html"]);
  assert.equal(a.sizes.length, SIZES.length);
  assert.deepEqual(a.themes, ["light", "dark"]);
  assert.equal(a.query, "");
});

test("parseArgs: sizes, themes and query narrow the run; a leading ? is dropped", () => {
  const a = parseArgs(["out", "a.html", "--sizes=fhd,phone", "--themes=dark", "--query=?bar=0&level=pro"]);
  assert.deepEqual(a.sizes.map((s) => s[0]), ["phone", "fhd"]);
  assert.deepEqual(a.themes, ["dark"]);
  assert.equal(a.query, "bar=0&level=pro");
});

test("parseArgs: no page, an unknown size, theme or option, and an empty list all refuse", () => {
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(["out"]), /usage/);
  assert.throws(() => parseArgs(["out", "a.html", "--sizes=8k"]), /unknown size: 8k/);
  assert.throws(() => parseArgs(["out", "a.html", "--sizes="]), /unknown size/);
  assert.throws(() => parseArgs(["out", "a.html", "--themes=sepia"]), /unknown theme/);
  assert.throws(() => parseArgs(["out", "a.html", "--zoom=2"]), /unknown option/);
});

test("pageUrl: theme and query go on the URL; a file path becomes a file URL", () => {
  assert.equal(pageUrl("http://localhost:3000/positions?x=1", "dark", "bar=0"),
    "http://localhost:3000/positions?x=1&bar=0&theme=dark");
  const f = pageUrl("/tmp/s/saku/positions.html", "light", "");
  assert.match(f, /^file:\/\/\/tmp\/s\/saku\/positions\.html\?theme=light$/);
  // the tool's theme wins over one in --query
  assert.match(pageUrl("http://h/p", "dark", "theme=light"), /theme=dark$/);
});

test("pageName: the last two path parts, without .html", () => {
  assert.equal(pageName("/x/6-levels/saku/positions.html"), "saku-positions");
  assert.equal(pageName("http://localhost:3000/app/positions?tab=1"), "app-positions");
  assert.equal(pageName("http://localhost:3000/"), "index");
});

test("problemsOf: page scroll counts only at the fit sizes; sideways scroll at any size", () => {
  const fits = { sw: 1920, iw: 1920, sh: 942, ih: 940, z: 1 };
  assert.deepEqual(problemsOf("fhd", fits), []); // 2 px rounding allowed
  assert.deepEqual(problemsOf("fhd", { ...fits, sh: 1000 }), ["scrolls 60 px"]);
  assert.deepEqual(problemsOf("4k", { sw: 3840, iw: 3840, sh: 1000, ih: 940, z: 2 }), ["scrolls 60 px"]);
  assert.deepEqual(problemsOf("phone", { sw: 390, iw: 390, sh: 3000, ih: 844, z: 1 }), []); // the phone scrolls
  assert.deepEqual(problemsOf("portrait", { sw: 1080, iw: 1080, sh: 2500, ih: 1790, z: 1 }), []);
  assert.deepEqual(problemsOf("phone", { sw: 400, iw: 390, sh: 844, ih: 844, z: 1 }), ["horizontal page scroll"]);
});

test("the sizes are G28's layouts: phone, half (portrait and a half 4K window), full HD desktop, one 4K", () => {
  assert.deepEqual(SIZES.map((s) => s[0]), ["phone", "portrait", "fhd", "4khalf", "4k"]);
  // layout width bands of docs/design.md: phone < 700, half 700-1439, desktop >= 1440
  assert.ok(layoutWidth("phone") < 700);
  for (const h of ["portrait", "4khalf"]) assert.ok(layoutWidth(h) >= 700 && layoutWidth(h) < 1440, h);
  assert.equal(layoutWidth("fhd"), 1920);
  assert.equal(layoutWidth("4k"), 1920); // enlarged to the full HD layout, not relaid at 3840
  assert.equal(layoutWidth("4khalf"), 960);
  assert.throws(() => layoutWidth("8k"), /unknown size: 8k/);
});

test("problemsOf: a 4K shot not enlarged (zoom 1) is relaid and reported; zoom 2 passes", () => {
  const k = { sw: 3840, iw: 3840, sh: 2030, ih: 2030 };
  assert.deepEqual(problemsOf("4k", { ...k, z: 2 }), []);
  assert.deepEqual(problemsOf("4k", { ...k, z: 1 }),
    ["not enlarged: lays out 3840 px wide, not 1920 (load design/scale.js first)"]);
  assert.deepEqual(problemsOf("4khalf", { sw: 1920, iw: 1920, sh: 2030, ih: 2030, z: 1 }),
    ["not enlarged: lays out 1920 px wide, not 960 (load design/scale.js first)"]);
  // a page zoomed where it should not be (full HD) is reported too
  assert.deepEqual(problemsOf("fhd", { sw: 1920, iw: 1920, sh: 940, ih: 940, z: 2 }),
    ["not enlarged: lays out 960 px wide, not 1920 (load design/scale.js first)"]);
});

test("problemsOf: an unreadable zoom is reported, never taken as 1", () => {
  const k = { sw: 3840, iw: 3840, sh: 2030, ih: 2030 };
  for (const z of [NaN, undefined, 0]) {
    assert.deepEqual(problemsOf("4k", { ...k, z }), ["zoom unknown: could not read the zoom on <html>"], String(z));
  }
});
