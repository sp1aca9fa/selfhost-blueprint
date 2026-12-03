/* Design base: shared behaviour for every app and level: the shell (one sidebar), page tabs, tooltips and
   SVG charts. window.C. Levels are tokens only; nothing here branches on the level.
   Moved as is from the 6 Levels sample (docs/design.md). Sample parts a project replaces with its own:
   the app shells (APPS: Tora, Saku, hub nav read the sample's window.TORA / SAKU data), Saku's day banner
   and footer in shell(), the amounts eye's labels (TORA.app), C.vw (SAKU), and the sample switcher's
   names (.g7bar for --bar-h, the g7-level / g7-theme events, the g7-6-lang- storage key). */
(function () {
  var C = (window.C = {});
  var root = document.documentElement;
  /* full-page screenshots (?bar=0): the phone tab bar sits at the page end */
  if (/[?&]bar=0/.test(location.search)) root.classList.add("shot");

  /* ---------- small helpers ---------- */
  var esc = (C.esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  });
  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } }
  C.lang = +(store("g7-6-lang-" + (root.getAttribute("data-app") || "")) || 0);
  C.L = function (x) { if (x == null) return ""; if (typeof x === "string") return x; return x[C.lang] || x[0]; };
  /* Unknown stays unknown (docs/design.md, "Tables and numbers"): a value is known only when it is a
     finite number or a numeric string. null, undefined, "", NaN, Infinity and anything else format as
     "No data", never as 0, "NaN" or "∞". */
  var known = (C.known = function (v) {
    return (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && isFinite(Number(v));
  });
  C.n = function (v, d) { return !known(v) ? "No data" : Number(v).toLocaleString("en-US", { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }); };
  C.yen = function (v) { if (!known(v)) return "No data"; v = Number(v); return (v < 0 ? "-¥" : "¥") + C.n(Math.abs(v)); };
  C.usd = function (v) { if (!known(v)) return "No data"; v = Number(v); return (v < 0 ? "-$" : "$") + C.n(Math.abs(v), 2); };
  C.signedYen = function (v) { if (!known(v)) return "No data"; v = Number(v); return v >= 0 ? "▲ +¥" + C.n(v) : "▼ -¥" + C.n(-v); };
  C.pct = function (v, d) { if (!known(v)) return "No data"; v = Number(v); return (v > 0 ? "+" : v < 0 ? "-" : "") + Math.abs(v).toFixed(d == null ? 1 : d) + "%"; };
  C.tone = function (v) { return v > 0 ? "good" : v < 0 ? "bad" : ""; };
  /* amounts hidden by the eye (Tora) */
  C.amt = function (txt) { return '<span class="amt"><span>' + txt + "</span></span>"; };
  C.figYen = function (v, signed) {
    if (!known(v)) return "No data";
    v = Number(v);
    var s = signed ? (v >= 0 ? "+" : "-") : "";
    return C.amt(s + '<span class="cur">¥</span>' + C.n(Math.abs(v)));
  };
  C.tip = function (text, label) {
    return '<button type="button" class="i" data-tip="' + esc(text) + '" aria-label="' + esc(label || "About this") + '">i</button>';
  };
  C.vw = function (key) {
    var w = (window.SAKU && SAKU.valueWarnings[key]) || null; if (!w) return "";
    return '<span class="vw" tabindex="0" data-tip="' + esc(w.tip) + '">' + C.icon("alert") + esc(w.label) + "</span>";
  };
  C.pill = function (tone, text, dot) { return '<span class="pill ' + (tone || "") + '">' + (dot ? '<i class="dot ' + tone + '"></i>' : "") + esc(text) + "</span>"; };
  C.grade = function (g) {
    var t = { green: ["good", "Green"], yellow: ["warn", "Yellow"], red: ["bad", "Red"] }[g] || ["", "Not graded"];
    return '<span class="pill ' + t[0] + '"><i class="dot ' + g + '"></i>' + t[1] + "</span>";
  };

  /* ---------- icons (24 grid, stroke) ---------- */
  var P = {
    "layout-grid": '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    binoculars: '<circle cx="6.5" cy="15.5" r="3.5"/><circle cx="17.5" cy="15.5" r="3.5"/><path d="M10 15.5h4M5 12l2-7h3v10M19 12l-2-7h-3v10"/>',
    lightbulb: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>',
    store: '<path d="M4 9.5V20h16V9.5M3 4h18l-1 5.5a3 3 0 0 1-5.5 0 3 3 0 0 1-5 0 3 3 0 0 1-5.5 0z"/><path d="M10 20v-5h4v5"/>',
    "list-checks": '<path d="M3 6l1.8 1.8L8 4.5M3 13l1.8 1.8L8 11.5M12 6h9M12 13h9M12 20h9M4 20h3"/>',
    "plus-circle": '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
    inbox: '<path d="M3 13l2.5-8h13L21 13v6H3z"/><path d="M3 13h5l1.5 2.5h5L16 13h5"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3.1 14H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 3.1V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9h.1a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    "eye-off": '<path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
    logout: '<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 16l-4-4 4-4M6 12h10"/>',
    alert: '<path d="M12 3l9.5 17h-19z"/><path d="M12 10v4.5M12 17.5v.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.01"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    "chev-l": '<path d="M15 5l-7 7 7 7"/>', "chev-r": '<path d="M9 5l7 7-7 7"/>', "chev-d": '<path d="M6 9l6 6 6-6"/>',
    pause: '<path d="M8 5v14M16 5v14"/>', play: '<path d="M7 4.5v15l12-7.5z"/>',
    "step-b": '<path d="M18 5l-9 7 9 7zM6 5v14"/>', "step-f": '<path d="M6 5l9 7-9 7zM18 5v14"/>',
    card: '<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M9 7h6M9 17h3"/>',
    box: '<path d="M3 7.5L12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5l9 4.5 9-4.5M12 12v9"/>',
    disc: '<rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r=".8"/>',
    figure: '<circle cx="12" cy="6.5" r="3"/><path d="M8 20l1-8h6l1 8M6 20h12"/>',
    pad: '<path d="M7 7h10a4 4 0 0 1 4 4v3.5a3 3 0 0 1-5.3 1.9L14.5 15h-5l-1.2 1.4A3 3 0 0 1 3 14.5V11a4 4 0 0 1 4-4z"/><path d="M7.5 10v3M6 11.5h3M16 11h.01M18 13h.01"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 3 2.5 15 0 18M12 3c-2.5 3-2.5 15 0 18"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    tiger: '<path d="M5 5l3 3M19 5l-3 3M7 13h.01M17 13h.01M9 17.5c1.8 1 4.2 1 6 0M12 9v3"/><path d="M4 12a8 8 0 0 1 16 0c0 4.4-3.6 8-8 8s-8-3.6-8-8z"/>',
    sprout: '<path d="M12 21v-9M12 12c0-4 3-7 8-7 0 4-3 7-8 7zM12 14c0-3-2.5-5.5-7-5.5 0 3 2.5 5.5 7 5.5z"/>',
    home: '<path d="M4 10.5L12 4l8 6.5V20H4z"/><path d="M10 20v-5.5h4V20"/>',
    chart: '<path d="M4 4v16h16"/><path d="M7.5 15l3.5-4.5 3 2.5 4.5-6"/>',
    wallet: '<rect x="3" y="6" width="18" height="14" rx="2"/><path d="M3 10h18M16 15h.01M6 6l9-3 1.5 3"/>',
    pulse: '<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>',
    server: '<rect x="4" y="4" width="16" height="7" rx="1.5"/><rect x="4" y="13" width="16" height="7" rx="1.5"/><path d="M8 7.5h.01M8 16.5h.01"/>',
    heart: '<path d="M12 20s-7.5-4.5-7.5-10A4.5 4.5 0 0 1 12 7.5 4.5 4.5 0 0 1 19.5 10C19.5 15.5 12 20 12 20z"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.8-3.8"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 7l3 3M14 9l2 2"/>',
    power: '<path d="M12 3v8M6.4 6.6a8 8 0 1 0 11.2 0"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4"/>',
    hub: '<circle cx="12" cy="12" r="3"/><circle cx="5" cy="5" r="1.8"/><circle cx="19" cy="5" r="1.8"/><circle cx="12" cy="20" r="1.8"/><path d="M7 7l3 3M17 7l-3 3M12 15v3.2"/>'
  };
  C.icon = function (n, extra) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"' + (extra || "") + ">" + (P[n] || "") + "</svg>";
  };
  C.thumb = function (it, size) {
    var k = (it.kind || "").toLowerCase();
    var ic = k.indexOf("card") >= 0 ? "card" : k.indexOf("box") >= 0 || k.indexOf("pack") >= 0 ? "box" : k.indexOf("amiibo") >= 0 || k.indexOf("figure") >= 0 ? "figure" : k.indexOf("controller") >= 0 ? "pad" : "disc";
    return '<span class="th ' + (size || "") + '" style="--h:' + (it.hue || 220) + '" aria-hidden="true">' + C.icon(ic) + "</span>";
  };

  /* ---------- zoom and layout width ----------
     scale.js zooms <html> (2x on the 4K). In Chrome, clientX and getBoundingClientRect are in window px,
     while CSS lengths (fixed positions, SVG widths) are in layout px: divide by the zoom (tested). */
  C.z = function () { return parseFloat(getComputedStyle(root).zoom) || 1; };
  C.lw = function () { var h = document.getElementById("app"); return h && h.clientWidth ? h.clientWidth : Math.floor(window.innerWidth / C.z()); };
  /* layouts by layout width: s phone < 700, m half 700-1439, l desktop >= 1440 (the container queries use the same steps) */
  C.tier = function () { var w = C.lw(); return w < 700 ? "s" : w < 1440 ? "m" : "l"; };

  /* ---------- building blocks ---------- */
  C.panel = function (title, body, o) {
    o = o || {};
    return '<section class="panel ' + (o.cls || "") + '"' + (o.id ? ' id="' + o.id + '"' : "") + (o.style ? ' style="' + o.style + '"' : "") + ">" +
      (title != null ? '<div class="hd"><h2>' + title + "</h2>" + (o.cnt != null ? '<span class="cnt">' + o.cnt + "</span>" : "") + (o.tip ? C.tip(o.tip) : "") +
        '<span class="sp"></span>' + (o.right || "") + (o.desc ? '<p class="desc">' + o.desc + "</p>" : "") + "</div>" : "") +
      '<div class="bd ' + (o.flush ? "flush" : "") + '">' + body + "</div>" + (o.foot ? '<div class="ft">' + o.foot + "</div>" : "") + "</section>";
  };
  C.fold = function (title, sum, body, o) {
    o = o || {};
    return '<details class="fold ' + (o.cls || "") + '"' + (o.open ? " open" : "") + (o.id ? ' id="' + o.id + '"' : "") + "><summary><h2>" + title + "</h2>" + (o.tip ? C.tip(o.tip) : "") +
      '<span class="sp"></span>' + (sum ? '<span class="sum">' + sum + "</span>" : "") + '</summary><div class="fb' + (o.pad ? " pad" : "") + '">' + body + "</div></details>";
  };
  C.rows = function (items) {
    return '<div class="rows">' + items.map(function (r) {
      return '<div class="r ' + (r.cls || "") + '"><div class="r-top">' + r.top + "</div>" + (r.kv && r.kv.length ? '<div class="r-kv">' + r.kv.map(function (k) { return "<div><span>" + k[0] + "</span><b>" + k[1] + "</b></div>"; }).join("") + "</div>" : "") + (r.foot || "") + "</div>";
    }).join("") + "</div>";
  };
  C.figs = function (list, cls) {
    return '<div class="figs ' + (cls || "") + '" style="--n:' + list.length + '">' + list.map(function (f) {
      return '<div class="fig-c ' + (f.cc || "") + '"><div class="fig-l">' + f.l + (f.tip ? C.tip(f.tip) : "") + (f.badge || "") + '</div><div class="fig ' + (f.cls || "") + '">' + f.v + "</div>" +
        (f.sub ? '<div class="fig-sub">' + f.sub + "</div>" : "") + "</div>";
    }).join("") + "</div>";
  };
  C.table = function (cols, rows, cls) {
    return '<div class="tw"><table class="t ' + (cls || "") + '"><thead><tr>' + cols.map(function (c) {
      c = typeof c === "string" ? { t: c } : c;
      return "<th" + (c.n ? ' class="n"' : c.c ? ' class="c"' : "") + (c.tip ? ' data-tip="' + esc(c.tip) + '" tabindex="0"' : "") + (c.w ? ' style="width:' + c.w + '"' : "") + ">" + c.t + "</th>";
    }).join("") + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
  };
  C.howTo = function (text) {
    return '<details class="x howto"><summary>How to use this page</summary><div class="xb">' + text + "</div></details>";
  };

  /* ---------- page mount, tabs, re-render and actions ----------
     page = { app, active, head: fn -> {title, lead, acts, back}, tabs: [[id, label]] or fn, def: default tab id (else the first), render: fn(tab), draw: fn(tab) }
     The tab sits in the URL hash (#tab=signals) so a link or a reload opens it. */
  var page = null, lastTier = null, acts = {};
  C.on = function (name, fn) { acts[name] = fn; };
  C.tab = null;
  function tabList() { return page && page.tabs ? (typeof page.tabs === "function" ? page.tabs() : page.tabs) : []; }
  C.mount = function (p) {
    page = p;
    var m = /tab=([\w-]+)/.exec(location.hash), list = tabList();
    C.tab = m && list.some(function (t) { return t[0] === m[1]; }) ? m[1] : page.def || (list.length ? list[0][0] : null);
    C.ready(C.render);
  };
  C.render = function () {
    var focusId = document.activeElement && document.activeElement.id;
    var host = document.getElementById("app");
    if (!host) { host = document.createElement("div"); host.id = "app"; document.body.appendChild(host); }
    var bar = document.querySelector(".g7bar"); root.style.setProperty("--bar-h", (bar ? Math.ceil(bar.getBoundingClientRect().height / C.z()) : 0) + "px");
    lastTier = C.tier();
    var openIds = [].map.call(host.querySelectorAll("details[id][open]"), function (d) { return d.id; });
    var sc = {}; [].forEach.call(host.querySelectorAll("[data-keep-scroll]"), function (el) { sc[el.getAttribute("data-keep-scroll")] = el.scrollTop; });
    host.innerHTML = shell(page.render(C.tab));
    /* the selected page tab is always in view, even when the strip scrolls */
    var sel = host.querySelector('.ptabs [aria-selected="true"]'); if (sel && sel.parentNode.scrollWidth > sel.parentNode.clientWidth) sel.parentNode.scrollLeft = Math.max(0, sel.offsetLeft - sel.parentNode.offsetLeft - 40);
    openIds.forEach(function (id) { var d = document.getElementById(id); if (d) d.open = true; });
    [].forEach.call(host.querySelectorAll("[data-keep-scroll]"), function (el) { var k = el.getAttribute("data-keep-scroll"); if (sc[k]) el.scrollTop = sc[k]; });
    if (focusId) { var f = document.getElementById(focusId); if (f) f.focus({ preventScroll: true }); }
    C.draw();
  };
  /* sideways scrollers (page tabs, wide tables): a fade on the side that has more, so the cut reads as "scroll" */
  C.cues = function () {
    [].forEach.call(document.querySelectorAll(".ptabs, .tw, .tabs"), function (el) {
      var more = el.scrollWidth - el.clientWidth > 2;
      el.classList.toggle("cue-r", more && el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
      el.classList.toggle("cue-l", more && el.scrollLeft > 2);
    });
  };
  document.addEventListener("scroll", function (e) { var t = e.target; if (t.classList && (t.classList.contains("ptabs") || t.classList.contains("tw") || t.classList.contains("tabs"))) C.cues(); }, true);
  C.draw = function () {
    C.cues();
    if (!page || !page.draw) return;
    page.draw(C.tab);
    /* a fill chart measured its box before legends and fixed-height charts below it were drawn: draw once more at the settled size */
    var off = [].some.call(document.querySelectorAll(".chart-fill"), function (el) { var s = el.querySelector("svg"); return s && Math.abs(+s.getAttribute("height") - el.clientHeight) > 1; });
    if (off) page.draw(C.tab);
  };
  C.on("tab", function (el) {
    C.tab = el.getAttribute("data-tab");
    history.replaceState(null, "", location.pathname + location.search + "#tab=" + C.tab);
    C.render();
    var t = document.querySelector('.ptabs [data-tab="' + C.tab + '"]'); if (t) t.focus({ preventScroll: true });
  });
  var rt;
  window.addEventListener("resize", function () {
    clearTimeout(rt);
    rt = setTimeout(function () { if (C.tier() !== lastTier) C.render(); else C.draw(); }, 80);
  });
  /* web fonts arriving late change text widths, so wrapped lines and the height left for fill charts: redraw once they are in */
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { if (page) C.draw(); });
  /* a level changes sizes (rows, gaps): rebuild; a theme changes colours only: redraw the charts */
  document.addEventListener("g7-level", function () { C.render(); });
  document.addEventListener("g7-theme", function () { C.draw(); });
  document.addEventListener("click", function (e) {
    var t = e.target.closest("[data-act]");
    if (t && acts[t.getAttribute("data-act")]) { acts[t.getAttribute("data-act")](t, e); }
    var m = e.target.closest("[data-menu]");
    document.querySelectorAll(".menu-pop.open").forEach(function (p) { if (!m || p !== m.nextElementSibling) p.classList.remove("open"); });
    if (m) { var pop = m.nextElementSibling; pop.classList.toggle("open"); m.setAttribute("aria-expanded", pop.classList.contains("open")); }
    document.querySelectorAll("details.howto[open], details.pop[open]").forEach(function (d) { if (!d.contains(e.target)) d.open = false; });
  });
  document.addEventListener("change", function (e) {
    var t = e.target.closest("[data-change]");
    if (t && acts[t.getAttribute("data-change")]) acts[t.getAttribute("data-change")](t, e);
  });
  document.addEventListener("input", function (e) {
    var t = e.target.closest("[data-input]");
    if (t && acts[t.getAttribute("data-input")]) acts[t.getAttribute("data-input")](t, e);
  });
  document.addEventListener("keydown", function (e) {
    /* rows that select a thing: Enter or Space selects */
    if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-act][tabindex]") && e.target.tagName !== "BUTTON") { e.preventDefault(); e.target.click(); }
    /* page tabs: arrow keys move between them */
    if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && e.target.closest(".ptabs")) {
      var bs = [].slice.call(document.querySelectorAll(".ptabs [data-tab]")), i = bs.indexOf(e.target);
      if (i >= 0) { var nx = bs[(i + (e.key === "ArrowRight" ? 1 : bs.length - 1)) % bs.length]; nx.click(); }
    }
  });
  C.pick = function (el) {
    var g = el.closest("[data-group]");
    if (g) g.querySelectorAll("[aria-pressed]").forEach(function (b) { b.setAttribute("aria-pressed", b === el ? "true" : "false"); });
  };

  /* ---------- tooltip (zoom-safe: measured in window px, placed in layout px) ---------- */
  var tipEl, tipFor = null;
  function showTip(el) {
    if (!tipEl) { tipEl = document.createElement("div"); tipEl.id = "tip"; tipEl.setAttribute("role", "tooltip"); document.body.appendChild(tipEl); }
    if (el.classList.contains("rail-tip") && C.tier() !== "m") return;
    tipFor = el; tipEl.textContent = el.getAttribute("data-tip"); tipEl.classList.add("on");
    var z = C.z(), r = el.getBoundingClientRect(), tr = tipEl.getBoundingClientRect(), tw = tr.width, th = tr.height;
    var x = Math.min(Math.max(8 * z, r.left + r.width / 2 - tw / 2), window.innerWidth - tw - 8 * z);
    var y = r.top - th - 8 * z; if (y < 8 * z) y = r.bottom + 8 * z;
    tipEl.style.left = x / z + "px"; tipEl.style.top = y / z + "px";
  }
  function hideTip() { if (tipEl) tipEl.classList.remove("on"); tipFor = null; }
  document.addEventListener("mouseover", function (e) { var t = e.target.closest("[data-tip]"); if (t) showTip(t); });
  document.addEventListener("mouseout", function (e) { var t = e.target.closest("[data-tip]"); if (t && !t.contains(e.relatedTarget)) hideTip(); });
  document.addEventListener("focusin", function (e) { var t = e.target.closest("[data-tip]"); if (t) showTip(t); });
  document.addEventListener("focusout", hideTip);
  document.addEventListener("toggle", function (e) { if (e.target.tagName === "DETAILS" && e.target.open) C.draw(); }, true);
  document.addEventListener("click", function (e) { var t = e.target.closest(".i[data-tip]"); if (t) { if (t.closest("summary")) e.preventDefault(); if (tipFor === t) hideTip(); else showTip(t); } });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") { hideTip(); document.querySelectorAll(".menu-pop.open").forEach(function (p) { p.classList.remove("open"); }); document.querySelectorAll("details.howto[open], details.pop[open]").forEach(function (d) { d.open = false; }); } });
  document.addEventListener("scroll", hideTip, { passive: true, capture: true });

  /* ---------- language ---------- */
  C.on("lang", function (el) {
    C.lang = +el.getAttribute("data-v");
    store("g7-6-lang-" + root.getAttribute("data-app"), String(C.lang));
    C.render();
  });

  /* ---------- the shell: one sidebar for every app ---------- */
  function navItem(href, icon, label, cur, badge) {
    var inner = C.icon(icon) + '<span class="lbl">' + esc(label) + "</span>" + (badge ? '<span class="badge" aria-label="' + badge + ' open">' + badge + "</span>" : "");
    var attr = (cur ? ' aria-current="page"' : "") + ' class="rail-tip" data-tip="' + esc(label) + '"';
    return href ? '<a href="' + href + '"' + attr + ">" + inner + "</a>" : "<span" + attr + ' tabindex="0" role="link" aria-disabled="true">' + inner + "</span>";
  }
  function langSeg(list, map) {
    return '<div class="seg" role="group" aria-label="Language">' + list.map(function (l, i) {
      var v = map ? map(i) : i;
      return '<button type="button" data-act="lang" data-v="' + v + '" aria-pressed="' + (i === C.lang ? "true" : "false") + '">' + esc(l) + "</button>";
    }).join("") + "</div>";
  }
  /* the icon rail has no room for the language buttons: one button switches to the next language */
  function langOne(list) {
    var nx = (C.lang + 1) % Math.min(list.length, 2);
    return '<button type="button" class="btn ghost sm lang-1" data-act="lang" data-v="' + nx + '" data-tip="Language: ' + esc(list[C.lang]) + '" aria-label="Switch language">' + esc(String(list[C.lang]).slice(0, 2).toUpperCase()) + "</button>";
  }
  var APPS = {
    tora: function (active) {
      var LINKS = { portfolio: "home.html", wishlist: "watchlist.html", stores: "feed.html" };
      return {
        logo: '<a class="logo" href="home.html"><i>' + C.icon("tiger") + "</i><b>Tora</b></a>",
        nav: TORA.nav.map(function (n) { return navItem(LINKS[n.id], n.icon, C.L(n.label), n.id === active, n.badge); }).join(""),
        tabs: ["portfolio", "wishlist", "opportunities", "stores", "actions"].map(function (id) {
          var n = TORA.nav.filter(function (x) { return x.id === id; })[0];
          return [LINKS[id], n.icon, C.L(n.short || n.label), id === active, n.badge];
        }),
        foot: '<div class="row nw">' + langSeg(TORA.app.languages, function (i) { return i > 1 ? 0 : i; }) + langOne(TORA.app.languages) + '<span class="sp hide-m"></span>' + C.eyeBtn() + "</div>" +
          '<button type="button" class="btn ghost" data-tip="' + esc(C.L(TORA.app.logout)) + '">' + C.icon("logout") + '<span class="lbl">' + esc(C.L(TORA.app.logout)) + "</span></button>",
        topRight: C.eyeBtn() + langSeg(["EN", "JA"])
      };
    },
    saku: function (active) {
      var S = window.SAKU, LINKS = { dashboard: "dashboard.html", strategies: "strategies.html", positions: "positions.html", health: "health.html" };
      var ICON = { dashboard: "home", strategies: "chart", positions: "wallet", health: "pulse", settings: "settings" };
      var user = function (cls) {
        return '<div class="menu ' + (cls || "") + '"><button type="button" class="btn ghost" data-menu aria-haspopup="true" aria-expanded="false" data-tip="' + esc(S.app.user) + '"><span class="avatar">DA</span><span class="lbl uname">' + esc(S.app.user) + "</span></button>" +
          '<div class="menu-pop" role="menu"><span role="menuitem" tabindex="0">Settings</span><span role="menuitem" tabindex="0">Download my data</span><span role="menuitem" tabindex="0">Sign out</span></div></div>';
      };
      return {
        logo: '<a class="logo" href="dashboard.html"><i>' + C.icon("sprout") + "</i><b>Saku</b></a>",
        nav: S.nav.map(function (n) { return navItem(LINKS[n.id], ICON[n.id], C.lang ? n.ja : n.label, n.id === active); }).join(""),
        tabs: S.nav.map(function (n) { return [LINKS[n.id], ICON[n.id], C.lang ? n.ja : n.label.replace("Data health", "Health"), n.id === active]; }),
        foot: '<div class="small muted lbl" style="padding:0 6px">Last run ' + esc(S.app.lastRun) + "</div>" + langSeg(S.app.languages) + langOne(S.app.languages) + user(),
        topRight: langSeg(["EN", "日本語"]) + user()
      };
    },
    hub: function (active) {
      var items = [["overview", "overview.html", "home", "Overview"], ["health", "health.html", "server", "Mini PC"], ["life", "life.html", "heart", "Life"]];
      return {
        logo: '<a class="logo" href="overview.html"><i>' + C.icon("hub") + "</i><b>Hub</b></a>",
        nav: items.map(function (n) { return navItem(n[1], n[2], n[3], n[0] === active); }).join(""),
        tabs: items.map(function (n) { return [n[1], n[2], n[3], n[0] === active]; }),
        foot: "",
        topRight: ""
      };
    }
  };
  function shell(body) {
    var app = root.getAttribute("data-app") || page.app, A = APPS[page.app || app](page.active), h = page.head ? page.head(C.tab) : {};
    var tabs = tabList(), S = window.SAKU;
    var tabsHtml = tabs.length > 1 ? '<div class="ptabs" role="tablist" aria-label="Sections of this page">' + tabs.map(function (t) {
      if (t[2] === "na") return '<span class="na" aria-disabled="true" data-tip="Not in this sample">' + esc(t[1]) + "</span>";
      var on = t[0] === C.tab;
      return '<button type="button" role="tab" data-act="tab" data-tab="' + t[0] + '" id="tab-' + t[0] + '" aria-selected="' + on + '" tabindex="' + (on ? 0 : -1) + '">' + t[1] + "</button>";
    }).join("") + "</div>" : "";
    var day = "";
    if (page.app === "saku") {
      var d = S.dayStatus, tone = { yellow: "", green: "good", red: "bad" }[d.grade] || "";
      day = '<div class="dayban ' + tone + '" role="status">' + C.icon("alert") + "<b>" + esc(d.title) + '</b><span class="why">' + esc(d.reason) + "</span>" +
        (page.active === "health" ? "" : '<a href="health.html">Data health</a>') + "</div>";
    }
    var foot = "";
    if (page.app === "saku") {
      var f = S.footer;
      foot = '<footer class="sk-foot"><span>' + esc(f.disclaimer) + "</span><span>" + esc(f.fred) + "</span><span>" + esc(f.ecb) + "</span><span>" + C.icon("shield") + esc(f.chain) + "</span>" +
        (page.charts ? '<span><a href="' + f.chartsUrl + '" target="_blank" rel="noopener">' + esc(f.charts) + "</a> (drawn in SVG in this sample)</span>" : "") + "</footer>";
    }
    var ph = h.title ? '<header class="ph">' + (h.back ? '<a class="back" href="' + h.back[0] + '">' + C.icon("chev-l", ' style="width:12px;height:12px;vertical-align:-2px"') + esc(h.back[1]) + "</a>" : "") +
      "<h1>" + h.title + "</h1>" + (h.lead ? '<p class="lead">' + h.lead + "</p>" : '<span class="sp"></span>') + (h.acts ? '<div class="acts">' + h.acts + "</div>" : "") + "</header>" : "";
    var tb = A.tabs.map(function (t) { return navItem(t[0], t[1], t[2], t[3], t[4]); }).join("");
    return '<div class="app app-' + page.app + '">' +
      '<aside class="side" aria-label="Main">' + A.logo + '<nav class="nav" aria-label="Sections">' + A.nav + "</nav>" + (A.foot ? '<div class="foot">' + A.foot + "</div>" : "") + "</aside>" +
      '<div class="main">' +
      '<header class="mtop">' + A.logo + '<span class="sp"></span>' + A.topRight + "</header>" +
      day + ph + tabsHtml +
      '<main class="content ' + (page.cls || "") + (C.tab ? " t-" + C.tab : "") + '" id="main"' + (tabs.length > 1 ? ' role="tabpanel" aria-labelledby="tab-' + C.tab + '"' : "") + ">" + body + "</main>" +
      foot + "</div>" +
      '<nav class="tabbar" aria-label="Sections" style="--tn:' + A.tabs.length + '">' + tb + "</nav></div>";
  }

  /* ---------- Tora: the amounts eye ---------- */
  C.on("eye", function () {
    root.classList.toggle("hide-amt");
    document.querySelectorAll("[data-act=eye]").forEach(function (b) {
      var hid = root.classList.contains("hide-amt");
      b.setAttribute("aria-pressed", hid ? "false" : "true");
      b.setAttribute("aria-label", C.L(hid ? TORA.app.showAmounts : TORA.app.hideAmounts));
      b.setAttribute("data-tip", C.L(hid ? TORA.app.showAmounts : TORA.app.hideAmounts));
      b.innerHTML = C.icon(hid ? "eye-off" : "eye");
    });
    C.draw();
  });
  C.eyeBtn = function () {
    var hid = root.classList.contains("hide-amt"), t = C.L(hid ? TORA.app.showAmounts : TORA.app.hideAmounts);
    return '<button type="button" class="btn icon ghost" data-act="eye" aria-pressed="' + !hid + '" aria-label="' + esc(t) + '" data-tip="' + esc(t) + '">' + C.icon(hid ? "eye-off" : "eye") + "</button>";
  };

  /* ---------- charts (inline SVG) ---------- */
  function niceTicks(lo, hi, n) {
    if (lo === hi) { lo -= 1; hi += 1; }
    var span = hi - lo, step = Math.pow(10, Math.floor(Math.log10(span / n))), err = (span / n) / step;
    step *= err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1;
    var t = [], s = Math.ceil(lo / step) * step;
    for (var v = s; v <= hi + step * 1e-6; v += step) t.push(+v.toFixed(10));
    return { ticks: t, step: step };
  }
  var MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  C.dateLabel = function (s, long) {
    if (!s) return "";
    var p = String(s).split("-");
    if (p.length === 2) return MON[+p[1] - 1] + " " + p[0];
    return MON[+p[1] - 1] + " " + (+p[2]) + (long ? ", " + p[0] : "");
  };
  function svgEl(w, h, inner, label) {
    return '<svg width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + " " + h + '" role="img" aria-label="' + esc(label || "Chart") + '">' + inner + "</svg>";
  }
  /* Line chart. o: { x:[labels], series:[{name, values, color, dash, width, area, hidden, fmt}], h, yFmt, log, bands:[{from,to,color,label}],
     hlines:[{y,color,dash,label,out,bold}], right: px margin for out labels, series opacity, markers:[{i,label,color}], legend:el, end:index, yPad, areaBase, xTicks:'month'|'year'|'day', label } */
  C.line = function (el, o) {
    if (!el) return;
    var W = el.clientWidth; if (!W) return;
    /* .chart-fill: the chart takes the height its box gets from the layout (fills a panel); else o.h */
    var fill = el.classList.contains("chart-fill");
    var H = fill ? Math.max(100, el.clientHeight) : o.h || 240, n = o.x.length, end = o.end == null ? n - 1 : o.end;
    var vis = o.series.filter(function (s) { return !s.hidden; });
    /* On a log scale a value at or below 0 has no place: it is drawn as missing, like an unknown one. */
    var pk = o.log ? function (v) { return known(v) && +v > 0; } : known;
    var lo = Infinity, hi = -Infinity;
    /* A value is drawn only when known (C.known): null, undefined, NaN, Infinity and non-numeric strings are
       missing, never 0 and never a point (docs/design.md, "Tables and numbers"). */
    vis.forEach(function (s) { for (var i = 0; i <= end; i++) { var v = s.values[i]; if (pk(v)) { v = +v; if (v < lo) lo = v; if (v > hi) hi = v; } } });
    (o.hlines || []).forEach(function (l) { if (l.fit !== false && pk(l.y)) { lo = Math.min(lo, l.y); hi = Math.max(hi, l.y); } });
    (o.bands || []).forEach(function (b) { if (b.fit) { if (pk(b.from)) lo = Math.min(lo, b.from); if (pk(b.to)) hi = Math.max(hi, b.to); } });
    if (pk(o.yMin)) lo = Math.min(lo, o.yMin); if (pk(o.yMax)) hi = Math.max(hi, o.yMax);
    if (!isFinite(lo) || !isFinite(hi)) { lo = o.log ? 1 : 0; hi = o.log ? 10 : 1; }
    var tf = o.log ? Math.log : function (v) { return v; };
    var ticks;
    if (o.log) {
      ticks = []; var e0 = Math.floor(Math.log10(lo)), e1 = Math.ceil(Math.log10(hi));
      for (var e = e0; e <= e1; e++) [1, 2, 5].forEach(function (m) { var v = m * Math.pow(10, e); if (v >= lo * 0.9 && v <= hi * 1.1) ticks.push(v); });
      if (ticks.length > 6) ticks = ticks.filter(function (v) { return String(v)[0] === "1"; });
    } else {
      var pad = (hi - lo) * (o.yPad == null ? 0.08 : o.yPad);
      var nt = niceTicks(lo - (o.yMin != null && lo === o.yMin ? 0 : pad), hi + pad, H < 140 ? 3 : 4); ticks = nt.ticks;
      lo = Math.min(lo, ticks[0]); hi = Math.max(hi, ticks[ticks.length - 1]);
    }
    var yFmt = o.yFmt || function (v) { return C.n(v); };
    var labW = Math.max.apply(null, ticks.map(function (t) { return yFmt(t).length; })) * 6.4 + 10;
    var L = Math.max(34, labW), R = o.right || 8, T = 10, B = o.noX ? 8 : 26;
    var tlo = tf(lo), thi = tf(hi);
    function X(i) { return L + (n <= 1 ? 0 : i / (n - 1)) * (W - L - R); }
    function Y(v) { return T + (1 - (tf(v) - tlo) / (thi - tlo || 1)) * (H - T - B); }
    var g = "";
    (o.bands || []).forEach(function (b) {
      if (!(b.to > lo && b.from < hi)) return; /* outside the scale (on a log scale also a band at or below 0) */
      var y1 = Y(Math.min(b.to, hi)), y0 = Y(Math.max(b.from, lo));
      g += '<rect x="' + L + '" y="' + y1 + '" width="' + (W - L - R) + '" height="' + Math.max(0, y0 - y1) + '" style="fill:' + b.color + ';opacity:' + (b.opacity || 0.12) + '"/>';
    });
    ticks.forEach(function (t) {
      var y = Math.round(Y(t)) + 0.5;
      g += '<line class="grid-l" x1="' + L + '" x2="' + (W - R) + '" y1="' + y + '" y2="' + y + '"/><text x="' + (L - 8) + '" y="' + (y + 3.5) + '" text-anchor="end">' + esc(yFmt(t)) + "</text>";
    });
    // x ticks
    if (!o.noX) {
      var want = Math.max(2, Math.floor((W - L - R) / 110)), idx = [];
      var isMonth = String(o.x[0]).length === 7;
      if (isMonth) {
        var years = []; o.x.forEach(function (d, i) { if (d.slice(5) === "01") years.push(i); });
        var stepY = Math.ceil(years.length / want); years.forEach(function (i, k) { if (k % stepY === 0) idx.push(i); });
      } else {
        var mons = []; o.x.forEach(function (d, i) { if (i > 0 && d.slice(5, 7) !== o.x[i - 1].slice(5, 7)) mons.push(i); });
        var stepM = Math.ceil(mons.length / want); mons.forEach(function (i, k) { if (k % stepM === 0) idx.push(i); });
      }
      idx.forEach(function (i) {
        var d = o.x[i], lab = isMonth ? d.slice(0, 4) : MON[+d.slice(5, 7) - 1] + (d.slice(5, 7) === "01" ? " " + d.slice(0, 4) : "");
        g += '<text x="' + X(i) + '" y="' + (H - 8) + '" text-anchor="middle">' + lab + "</text>";
      });
    }
    /* l.out: the label sits outside the plot, in the right margin (o.right), so it never covers the data;
       labels that would touch are pushed apart, top to bottom */
    var outs = [];
    (o.hlines || []).forEach(function (l) {
      if (!pk(l.y)) return; /* a line at or below 0 has no place on a log scale */
      var y = Math.round(Y(l.y)) + 0.5;
      g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y + '" y2="' + y + '" style="stroke:' + l.color + ';stroke-width:' + (l.width || 1.25) + ';stroke-dasharray:' + (l.dash || "none") + '"/>';
      if (l.label && l.out) { outs.push({ y: y, l: l }); return; }
      if (l.label) g += '<text x="' + (l.right ? W - R - 4 : L + 6) + '" y="' + (l.below ? y + 13 : y - 5) + '" text-anchor="' + (l.right ? "end" : "start") + '" class="halo" style="fill:' + (l.text || l.color) + '">' + esc(l.label) + "</text>";
    });
    outs.sort(function (a, b) { return a.y - b.y; });
    var prevY = -1e9;
    outs.forEach(function (q) {
      var ty = Math.max(q.y + 4, prevY + 14); prevY = ty;
      g += '<text x="' + (W - R + 8) + '" y="' + ty + '" text-anchor="start" style="fill:' + (q.l.text || q.l.color) + (q.l.bold ? ";font-weight:600" : "") + '">' + esc(q.l.label) + "</text>";
    });
    vis.forEach(function (s) {
      var d = "", first = null, last = null, pen = false;
      for (var i = 0; i <= end; i++) {
        var v = s.values[i]; if (!pk(v)) { if (s.gaps) pen = false; continue; }
        d += (pen ? "L" : "M") + X(i).toFixed(1) + " " + Y(+v).toFixed(1); pen = true; if (first == null) first = i; last = i;
      }
      if (!d) return;
      if (s.area) {
        var base = s.areaBase != null && pk(s.areaBase) ? Y(+s.areaBase) : H - B; /* a base at or below 0 on a log scale: the axis */
        g += '<path d="' + d + "L" + X(last).toFixed(1) + " " + base + "L" + X(first).toFixed(1) + " " + base + 'Z" style="fill:' + s.color + ";opacity:" + (s.areaOpacity || "var(--fill-alpha)") + '"/>';
      }
      g += '<path d="' + d + '" style="fill:none;stroke:' + s.color + ";stroke-width:" + (s.width || 1.75) + ";stroke-dasharray:" + (s.dash || "none") + (s.opacity != null ? ";opacity:" + s.opacity : "") + ';stroke-linejoin:round;stroke-linecap:round"/>';
    });
    var lastLab = -1e9;
    (o.markers || []).forEach(function (m) {
      if (m.i > end) return;
      var s0 = vis[0], v = s0 && s0.values[m.i], x = X(m.i), y = pk(v) ? Y(+v) : T;
      g += '<line x1="' + x + '" x2="' + x + '" y1="' + T + '" y2="' + (H - B) + '" style="stroke:' + m.color + ';stroke-width:1;stroke-dasharray:2 3;opacity:.7"/>' +
        '<circle cx="' + x + '" cy="' + y + '" r="4.5" style="fill:var(--surface);stroke:' + m.color + ';stroke-width:2"><title>' + esc(m.label) + "</title></circle>";
      /* short labels: skipped when too close to the previous one; anchored left of the line near the right edge */
      if (m.short && x - lastLab > m.short.length * 6.2 + 14) {
        var nearR = x + m.short.length * 6.2 + 10 > W - R;
        g += '<text x="' + (nearR ? x - 6 : x + 6) + '" y="' + (T + 10) + '" text-anchor="' + (nearR ? "end" : "start") + '" class="halo" style="fill:' + m.color + '">' + esc(m.short) + "</text>";
        lastLab = nearR ? x : x + m.short.length * 6.2;
      }
    });
    g += '<g class="hov" style="display:none"><line class="xhair" y1="' + T + '" y2="' + (H - B) + '"/>' + vis.map(function (s) { return '<circle r="3.5" style="fill:' + s.color + ';stroke:var(--surface);stroke-width:2"/>'; }).join("") + "</g>";
    g += '<rect class="ov" x="' + L + '" y="0" width="' + (W - L - R) + '" height="' + H + '" fill="transparent"/>';
    if (!fill) el.style.height = H + "px";
    el.innerHTML = svgEl(W, H, g, o.label);
    // legend and hover
    var lg = o.legend;
    function legend(i) {
      if (!lg) return;
      var date = o.x[i];
      lg.innerHTML = '<span class="date">' + esc(o.dateFmt ? o.dateFmt(date) : C.dateLabel(date, true)) + "</span>" + vis.map(function (s) {
        var v = s.values[i];
        return '<span class="k"><i style="color:' + s.color + ';background:' + s.color + '"' + (s.dash ? ' class="dash"' : "") + "></i>" + esc(s.name) + " <b>" + (!pk(v) ? "No data" : (s.fmt || yFmt)(+v)) + "</b></span>";
      }).join("");
    }
    legend(end);
    var svg = el.querySelector("svg"), hov = svg.querySelector(".hov"), xl = hov.querySelector("line"), dots = hov.querySelectorAll("circle");
    function move(ev) {
      var r = svg.getBoundingClientRect(), px = (ev.clientX - r.left) * W / (r.width || W); /* window px to SVG px (zoom) */
      var i = Math.round((px - L) / (W - L - R) * (n - 1)); i = Math.max(0, Math.min(end, i));
      hov.style.display = ""; xl.setAttribute("x1", X(i)); xl.setAttribute("x2", X(i));
      vis.forEach(function (s, k) { var v = s.values[i]; dots[k].style.display = pk(v) ? "" : "none"; if (pk(v)) { dots[k].setAttribute("cx", X(i)); dots[k].setAttribute("cy", Y(+v)); } });
      legend(i);
    }
    svg.addEventListener("mousemove", move);
    svg.addEventListener("mouseleave", function () { hov.style.display = "none"; legend(end); });
    return { X: X, Y: Y };
  };

  /* vertical bars (histogram, crisis bars). o: {bins:[{label, v, color}], h, yFmt, refX:{at,label}}
     A bin with an unknown v (not C.known) keeps its slot and label but gets no bar and no title: never a
     0 bar or "label: null". With no known bin the scale is 0 to 1. */
  C.bars = function (el, o) {
    if (!el) return; var W = el.clientWidth; if (!W) return;
    var fill = el.classList.contains("chart-fill");
    var H = fill ? Math.max(100, el.clientHeight) : o.h || 180, n = o.bins.length, L = 30, R = 6, T = 14, B = 24;
    var vals = o.bins.filter(function (b) { return known(b.v); }).map(function (b) { return +b.v; });
    var hi = vals.length ? Math.max(0, Math.max.apply(null, vals)) : 1, lo = Math.min(0, Math.min.apply(null, vals));
    var nt = niceTicks(lo, hi, 3), tk = nt.ticks; hi = Math.max(hi, tk[tk.length - 1]); lo = Math.min(lo, tk[0]);
    function Y(v) { return T + (1 - (v - lo) / (hi - lo)) * (H - T - B); }
    var bw = (W - L - R) / n, g = "";
    tk.forEach(function (t) { var y = Math.round(Y(t)) + .5; g += '<line class="grid-l" x1="' + L + '" x2="' + (W - R) + '" y1="' + y + '" y2="' + y + '"/><text x="' + (L - 6) + '" y="' + (y + 3.5) + '" text-anchor="end">' + (o.yFmt ? o.yFmt(t) : t) + "</text>"; });
    o.bins.forEach(function (b, i) {
      var x = L + i * bw + bw * 0.12;
      if (known(b.v)) {
        var bv = +b.v, y0 = Y(Math.max(0, bv)), y1 = Y(Math.min(0, bv));
        g += '<rect x="' + x.toFixed(1) + '" y="' + y0.toFixed(1) + '" width="' + (bw * 0.76).toFixed(1) + '" height="' + Math.max(1, y1 - y0).toFixed(1) + '" rx="2" style="fill:' + b.color + '"><title>' + esc(b.title || b.label + ": " + bv) + "</title></rect>";
      }
      if (b.label && (o.every ? i % o.every === 0 : true)) g += '<text x="' + (L + i * bw + bw / 2) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(b.label) + "</text>";
    });
    if (o.ref) { var x = L + o.ref.at * bw; g += '<line x1="' + x + '" x2="' + x + '" y1="' + (T - 6) + '" y2="' + (H - B) + '" style="stroke:var(--ink);stroke-width:1.25;stroke-dasharray:4 3"/><text x="' + (x + 5) + '" y="' + (T + 2) + '" class="halo" style="fill:var(--ink)">' + esc(o.ref.label) + "</text>"; }
    if (!fill) el.style.height = H + "px";
    el.innerHTML = svgEl(W, H, g, o.label);
  };

  C.ready = function (fn) { if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn); else fn(); };
})();
