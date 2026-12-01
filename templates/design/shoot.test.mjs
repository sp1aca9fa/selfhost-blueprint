// Tests for the fit check's pure parts (no browser).
import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, pageUrl, pageName, problemsOf, SIZES } from "./shoot.mjs";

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
  const fits = { sw: 1920, iw: 1920, sh: 942, ih: 940 };
  assert.deepEqual(problemsOf("fhd", fits), []); // 2 px rounding allowed
  assert.deepEqual(problemsOf("fhd", { ...fits, sh: 1000 }), ["scrolls 60 px"]);
  assert.deepEqual(problemsOf("4k", { ...fits, sh: 1000 }), ["scrolls 60 px"]);
  assert.deepEqual(problemsOf("phone", { sw: 390, iw: 390, sh: 3000, ih: 844 }), []); // the phone scrolls
  assert.deepEqual(problemsOf("portrait", { sw: 1080, iw: 1080, sh: 2500, ih: 1790 }), []);
  assert.deepEqual(problemsOf("phone", { sw: 400, iw: 390, sh: 844, ih: 844 }), ["horizontal page scroll"]);
});
