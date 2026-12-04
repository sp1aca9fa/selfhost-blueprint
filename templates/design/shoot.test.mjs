// Tests for the fit check's pure parts (no browser).
import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, pageUrl, pageName, problemsOf, layoutWidth, isFontRequest, classifyEvent, eventLog, SIZES, FIT } from "./shoot.mjs";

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

test("pageName: the last two path parts, without .html, and a URL's query and hash as a slug", () => {
  assert.equal(pageName("/x/6-levels/saku/positions.html"), "saku-positions");
  assert.equal(pageName("http://localhost:3000/app/positions"), "app-positions");
  assert.equal(pageName("http://localhost:3000/app/positions?tab=1"), "app-positions-tab-1");
  assert.equal(pageName("http://localhost:3000/app/positions#tab=a"), "app-positions-tab-a");
  assert.equal(pageName("http://localhost:3000/"), "index");
});

test("pages with the same file name refuse; tabs in the hash get their own names", () => {
  // two tabs of one page: two names, both shot
  const a = parseArgs(["out", "http://h/app/positions#tab=a", "http://h/app/positions#tab=b"]);
  assert.equal(a.pages.length, 2);
  assert.notEqual(pageName(a.pages[0]), pageName(a.pages[1]));
  // the same name twice would overwrite one page's screenshots with the other's
  assert.throws(() => parseArgs(["out", "x/saku/positions.html", "y/saku/positions.html"]),
    /two pages share the file name "saku-positions": x\/saku\/positions\.html and y\/saku\/positions\.html/);
  assert.throws(() => parseArgs(["out", "a.html", "a.html"]), /two pages share the file name "a"/);
});

test("problemsOf: page scroll counts only at the desktop sizes, in layout px; sideways scroll at any size", () => {
  const fits = { sw: 1920, iw: 1920, sh: 942, ih: 940, z: 1 };
  assert.deepEqual(problemsOf("fhd", fits), []); // 2 px rounding allowed
  assert.deepEqual(problemsOf("fhd", { ...fits, sh: 1000 }), ["scrolls 60 layout px"]);
  // on the 4K the window px are twice the layout px: 120 window px are 60 layout px
  assert.deepEqual(problemsOf("4k", { sw: 3840, iw: 3840, sh: 2150, ih: 2030, z: 2 }), ["scrolls 60 layout px"]);
  // the half window on the 4K is the half layout: it may scroll (G28 rule 2 says desktop)
  assert.ok(!FIT.has("4khalf"));
  assert.deepEqual(problemsOf("4khalf", { sw: 1920, iw: 1920, sh: 2068, ih: 2030, z: 2 }), []);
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
  // a page zoomed where it should not be (full HD) is reported as zoomed too far, not "not enlarged"
  assert.deepEqual(problemsOf("fhd", { sw: 1920, iw: 1920, sh: 940, ih: 940, z: 2 }),
    ["zoomed too far: lays out 960 px wide, not 1920 (zoom 2; scale.js zooms only above full HD)"]);
  assert.deepEqual(problemsOf("4k", { ...k, z: 4 }),
    ["zoomed too far: lays out 960 px wide, not 1920 (zoom 4; scale.js zooms only above full HD)"]);
});

test("problemsOf: an unreadable zoom is reported, never taken as 1", () => {
  const k = { sw: 3840, iw: 3840, sh: 2030, ih: 2030 };
  for (const z of [NaN, undefined, 0]) {
    assert.deepEqual(problemsOf("4k", { ...k, z }), ["zoom unknown: could not read the zoom on <html>"], String(z));
  }
  // a scroll with no readable zoom stays in window px and says so
  assert.deepEqual(problemsOf("4k", { ...k, sh: 2150, z: NaN }),
    ["scrolls 120 window px", "zoom unknown: could not read the zoom on <html>"]);
});

test("isFontRequest: font files, font-type requests and font CDNs are fonts; other requests are not", () => {
  assert.ok(isFontRequest("https://fonts.googleapis.com/css2?family=Geist", "stylesheet"));
  assert.ok(isFontRequest("https://fonts.gstatic.com/s/geist/v1/x.woff2", "font"));
  assert.ok(isFontRequest("http://localhost:3000/design/fonts/Geist.woff2?v=2", "other"));
  assert.ok(isFontRequest("http://localhost:3000/x", "font"));
  assert.ok(!isFontRequest("http://localhost:3000/design/tokens.css", "stylesheet"));
  assert.ok(!isFontRequest("http://localhost:3000/api/positions", "fetch"));
  assert.ok(!isFontRequest("http://localhost:3000/woff2-report.json", "fetch"));
});

test("classifyEvent: a failed load is judged on its response or failure event; a font only warns", () => {
  const font = "http://localhost:3000/design/fonts/NotoSansJP.woff2";
  const data = "http://localhost:3000/api/positions";
  // Chromium's own console line for any failed load is dropped: the response or requestfailed event carries it.
  assert.equal(classifyEvent({ kind: "console", type: "error", text: "Failed to load resource: the server responded with a status of 404 (Not Found)" }), null);
  assert.equal(classifyEvent({ kind: "console", type: "error", text: "Failed to load resource: net::ERR_FILE_NOT_FOUND" }), null);
  assert.equal(classifyEvent({ kind: "console", type: "error", text: "TypeError: x is undefined" }), "err");
  assert.equal(classifyEvent({ kind: "console", type: "warning", text: "Failed to load resource: x" }), null);
  assert.equal(classifyEvent({ kind: "console", type: "log", text: "hello" }), null);
  assert.equal(classifyEvent({ kind: "pageerror" }), "err");
  assert.equal(classifyEvent({ kind: "response", status: 404, url: font, resourceType: "font" }), "warn");
  assert.equal(classifyEvent({ kind: "response", status: 404, url: data, resourceType: "fetch" }), "err");
  assert.equal(classifyEvent({ kind: "response", status: 500, url: "http://localhost:3000/design/tokens.css", resourceType: "stylesheet" }), "err");
  assert.equal(classifyEvent({ kind: "response", status: 400, url: data, resourceType: "fetch" }), "err");
  assert.equal(classifyEvent({ kind: "response", status: 399, url: data, resourceType: "fetch" }), null);
  assert.equal(classifyEvent({ kind: "response", status: 200, url: font, resourceType: "font" }), null);
  assert.equal(classifyEvent({ kind: "requestfailed", url: "file:///app/design/fonts/x.woff2", resourceType: "font" }), "warn");
  assert.equal(classifyEvent({ kind: "requestfailed", url: data, resourceType: "fetch" }), "err");
  assert.throws(() => classifyEvent({ kind: "dialog" }), /unknown event kind/);
});

test("eventLog: a font 404 that also fires requestfailed gives one warning; distinct URLs stay apart", () => {
  const font = "http://127.0.0.1:1/fonts/x.woff2", img = "http://127.0.0.1:1/missing.png";
  const { note, errs, warns } = eventLog();
  note({ kind: "response", status: 404, url: font, resourceType: "font" }, `HTTP 404: ${font}`);
  note({ kind: "requestfailed", url: font, resourceType: "font" }, `request failed: ${font}`);
  note({ kind: "response", status: 404, url: img, resourceType: "image" }, `HTTP 404: ${img}`);
  note({ kind: "requestfailed", url: img, resourceType: "image" }, `request failed: ${img}`);
  note({ kind: "pageerror" }, "TypeError: a");
  note({ kind: "pageerror" }, "TypeError: a");
  note({ kind: "pageerror" }, "TypeError: b");
  assert.deepEqual([...warns.values()], [`HTTP 404: ${font}`]);
  assert.deepEqual([...errs.values()], [`HTTP 404: ${img}`, "TypeError: a", "TypeError: b"]);
});
