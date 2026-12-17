/* claude-push approval page (W99; plan: .agent-runs/2026-12-14-w99-passkey-push/plan.md, 1.7 steps 1, 2 and 5).
   A root-owned static file served by `claude-push page`. It relays: the challenge, the RP ID and the key ids come
   from GET /api/view as the box wrote them, and the assertion goes back as the inbox message of plan 1.5. Nothing
   here computes a hash or decides anything; the box's verifier does. No HTML is parsed from data (the CSP requires
   Trusted Types): every text, the agent's above all, goes in as textContent. */
"use strict";

// Size by the monitor: templates/design/scale.js, copied (the page serves only its own files).
if (typeof document !== "undefined") (function () {
  var root = document.documentElement;
  function apply() {
    var w = (window.screen && screen.width) || 1920;
    var z = w >= 3200 ? 2 : w >= 2400 ? w / 1920 : 1;
    root.style.zoom = z === 1 ? "" : String(z);
    root.setAttribute("data-zoom", String(Math.round(z * 100) / 100));
    root.style.setProperty("--app-w", Math.floor(window.innerWidth / z) + "px");
    root.style.setProperty("--app-h", Math.floor(window.innerHeight / z) + "px");
  }
  apply();
  window.addEventListener("resize", apply);
})();

// The pure part (tested in node: templates/ops/claude-vm-pushgate-page.test.mjs).
const PG = {
  dec(s) { // base64url (no padding) to bytes
    const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    return Uint8Array.from(b, (c) => c.charCodeAt(0));
  },
  enc(buf) { // bytes (ArrayBuffer or a view) to base64url, no padding
    const u = ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
    let s = "";
    for (const c of u) s += String.fromCharCode(c);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  // Plan 1.7 step 1, exactly: the view's challenge bytes, its RP ID and its key ids; UV required; 120 s.
  options(view, req) {
    return { publicKey: { challenge: PG.dec(req.challenge), rpId: view.rp, userVerification: "required", timeout: 120000,
      allowCredentials: view.keys.map((id) => ({ type: "public-key", id: PG.dec(id) })) } };
  },
  // Plan 1.7 step 2 and 1.5: the inbox assert message, the browser's bytes as they came.
  message(id, cred) {
    const r = cred.response;
    return { id, credential: PG.enc(cred.rawId), clientDataJSON: PG.enc(r.clientDataJSON),
      authenticatorData: PG.enc(r.authenticatorData), signature: PG.enc(r.signature) };
  },
  hash(h) { return String(h).match(/.{1,10}/g) || []; }, // the full commit hash in groups of 10, to wrap on purpose
  clock(s) { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; },
  size(b) { return b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`; },
  ago(s) { return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; },
  plural(n, w) { return `${n} ${w}${n === 1 ? "" : "s"}`; },
  // The open requests, the one that expires soonest first (triage-2 fix 9); ties by creation, then id, so the order is stable.
  order(reqs) {
    return reqs.filter((r) => r.state === "open")
      .sort((a, b) => a.expires - b.expires || a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  },
  heading(n) { return n > 0 ? `${n} waiting` : "Waiting"; },
  base(b) { return b === "none" ? "new branch on GitHub" : `GitHub's branch is now at ${String(b).slice(0, 12)}`; },
  // The box keeps the first 200 KB of the commit text (claude-push-run.sh, head -c 200000), so the view can hold fewer
  // commits than the push. Said with the count, and that Approve pushes all of them. A count the view lacks says nothing.
  shown(n, count) {
    count = Number(count);
    if (!Number.isInteger(count) || n >= count) return null;
    return `The text of ${n} of ${count} commits is shown (the box keeps up to 200 KB). Approve pushes all ${count}.`;
  },
  scroll(n, count) { return n >= Number(count) ? `Scroll to read all ${PG.plural(n, "commit")}` : `Scroll to read all ${n} shown`; },
};
// The box's codes (claude-push.py, claude-push-run.sh) in plain words; any other is shown as it is.
const WHY = {
  expired: "not approved within 10 minutes", "denied on the page": "You denied it", cap: "over the hourly limit of requests",
  "trust-path": "it changes files only the PC may change", "not-ff": "GitHub's branch has other commits (not a fast-forward)",
  "nothing-new": "nothing new to push", "too-big": "too big to push", "bad-target": "that target is not allowed here",
  "bad-name": "a name the box does not accept", "moved-tip": "the branch changed in the VM after the request",
  "moved-target": "GitHub's branch changed after the request", "bad-signature": "the passkey's signature did not check",
  "unknown-key": "that passkey is not enrolled", "revoked-key": "that passkey was revoked", "no-keys": "no passkey is enrolled",
  "counter-back": "the passkey's counter went back (a cloned key?)", "serve-bad": "the box's check of this page failed",
  "serve-unchecked": "the box's check of this page is not running", "serve-was-bad": "made while the box's check of this page failed",
  "bad-slug": "the repo's GitHub address changed since the request", "clock-back": "the box's clock went back; the session must ask again",
  "enroll-port-taken": "the enroll port is held by another handler", "enroll-port-ours": "a leftover enroll mapping is still there",
  "enroll-port-ours-funnel": "a leftover enroll mapping is open to the internet",
  "push-failed": "GitHub refused the push", "found pushing: a run stopped mid-push": "the box stopped mid-push",
  "private-content": "it holds text from a private repo (push it from the PC if that is wrong)",
  "too-much-text": "too many new files for the private-content check (push it from the PC)",
};
const ERR = { "not-open": "the request is no longer open", "not-expired": "the request cannot be prepared again",
  "inbox-full": "the box is busy; try again in a minute", "no-view": "the box's list is not ready" };
const STATE = { pushed: ["Pushed", "good"], denied: ["Denied", ""], expired: ["Expired", "warn"], refused: ["Refused", "bad"],
  failed: ["Failed", "bad"], unknown: ["Unknown", "warn"], pushing: ["Pushing", "acc"], open: ["Open", "acc"] };

if (typeof document === "undefined") globalThis.PushPage = { ...PG, WHY };
else document.addEventListener("DOMContentLoaded", () => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text, ...kids) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    for (const k of kids) if (k) e.append(k);
    return e;
  };
  let view = null, skew = 0, fail = "", fastUntil = 0, closedSig = null;
  const cards = new Map(); // open request id -> its card's live parts
  const acted = new Set(); // ids approved or denied here: their row in Recent is marked
  const now = () => Date.now() / 1000 + skew;
  const why = (r) => { const t = r.reason || ""; return WHY[t] || WHY[t.split(" ")[0]] || t; };

  async function load() {
    try {
      const res = await fetch("/api/view", { cache: "no-store", credentials: "same-origin" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = Date.parse(res.headers.get("Date") || "");
      skew = Number.isNaN(d) ? 0 : d / 1000 - Date.now() / 1000;
      view = await res.json();
      fail = "";
    } catch (e) {
      fail = String(e && e.message || e);
    }
    render();
  }

  async function post(kind, id, body) {
    try {
      const res = await fetch(`/api/${kind}/${id}`, { method: "POST", cache: "no-store", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (res.status === 202) return "";
      let e = "";
      try { e = (await res.json()).error || ""; } catch { /* not JSON */ }
      return ERR[e] || e || `HTTP ${res.status}`;
    } catch {
      return "the box did not answer";
    }
  }
  const fast = () => { fastUntil = Date.now() + 120000; setTimeout(load, 1500); };

  function card(r) {
    const c = { left: el("span", "pill"), approve: el("button", "btn primary", "Approve with passkey"),
      deny: el("button", "link deny", "Deny"), note: el("p", "note"), busy: false };
    const f = r.facts || {};
    const paths = f.paths || [];
    // the box's facts only; the branch name is the agent's word, so it goes in the agent's part below
    const facts = el("dl", "facts");
    const row = (k, ...v) => facts.append(el("dt", "", k), el("dd", "", null, ...v));
    row("Push to", el("code", "", r.target), el("span", "muted", PG.base(r.base)));
    row("Last commit", el("code", "hash", null, ...PG.hash(r.tip).map((g) => el("span", "", g))));
    row("In all", document.createTextNode(`${PG.plural(f.count, "commit")}, ${PG.plural(f.files, "file")}, ${PG.size(f.bytes)}`));
    const files = el("details", "x files", null, el("summary", "", `Files (${f.files})`), el("ul", "", null, ...paths.map((p) => el("li", "", p))));
    if (f.files > paths.length) files.lastChild.append(el("li", "muted", `and ${f.files - paths.length} more`));
    files.open = f.files <= 10;
    row("", files);
    const commits = r.commits || [];
    const log = el("div", "log", null, el("pre", "", commits.map((x) => `${x.sha.slice(0, 12)}\n${x.text}`).join("\n\n") || "(no text)"));
    const scroll = el("p", "small more-n scroll-n", PG.scroll(commits.length, f.count));
    scroll.hidden = true;
    const shown = PG.shown(commits.length, f.count);
    const agent = el("div", "agent", null, el("p", "ah", null, el("b", "", "Written by the agent;"), document.createTextNode(" the box did not check these")),
      r.branch !== r.target ? el("p", "from", "From (named by the agent): ", el("code", "", r.branch)) : null, log, scroll,
      shown ? el("p", "small more-n", shown) : null);
    c.cue = () => { // the fade while more is below; the scroll line while the text does not fit its box
      const p = log.firstChild;
      log.classList.toggle("more", p.scrollTop + p.clientHeight < p.scrollHeight - 1);
      scroll.hidden = p.scrollHeight <= p.clientHeight + 1;
    };
    log.firstChild.addEventListener("scroll", c.cue, { passive: true });
    const node = el("article", "panel req", null,
      el("div", "hd", null, el("h3", "", r.repo, el("span", "muted", r.slug)), el("span", "sp"), c.left),
      el("div", "bd", null, facts, agent, el("div", "acts", null, c.approve, el("span", "sp"), c.deny), c.note));
    c.node = node;
    c.say = (t, cls = "") => { c.note.textContent = t; c.note.className = `note ${cls}`; };
    c.lock = (on) => { c.busy = on; c.approve.disabled = c.deny.disabled = on; };
    c.approve.addEventListener("click", () => approve(r, c));
    c.deny.addEventListener("click", async () => {
      c.lock(true);
      const e = await post("deny", r.id, { id: r.id });
      if (e) { c.lock(false); c.say(`Not denied: ${e}.`, "bad"); } else { acted.add(r.id); c.say("Denied. The session can read that."); fast(); }
    });
    return c;
  }

  async function approve(r, c) {
    if (!window.PublicKeyCredential || !navigator.credentials) return c.say("This browser cannot use a passkey here (it needs the page over HTTPS).", "bad");
    if (!view.keys.length) return c.say("No passkey is enrolled on the box, so nothing can be approved.", "bad");
    c.lock(true);
    c.say("Waiting for your passkey...");
    let cred;
    try {
      cred = await navigator.credentials.get(PG.options(view, r));
    } catch (e) {
      c.lock(false);
      return c.say(e && e.name === "NotAllowedError" ? "Cancelled or timed out: nothing was sent." : `The passkey prompt failed (${e && e.name || "error"}): nothing was sent.`, "bad");
    }
    const e = await post("approve", r.id, PG.message(r.id, cred));
    if (e) { c.lock(false); return c.say(`Not sent: ${e}.`, "bad"); }
    acted.add(r.id);
    c.say("Approval sent. The box checks it and pushes; the result shows under Recent within a minute.", "good");
    fast();
  }

  function render() {
    const bans = [];
    if (fail) bans.push(["bad", "Cannot reach the box.", `Retrying (${fail}).`]);
    if (view) {
      const age = now() - view.made;
      if (age > 180) bans.push(["warn", `Last updated ${PG.ago(age)}.`, "The box's push job may be stopped; nothing here is current."]);
      const code = view.check.replace(/^bad /, "");
      if (view.check !== "ok") bans.push(["bad", "Approvals are refused right now.", `The box's check of this page reports: ${WHY[code] || code}.`]);
      if (!view.keys.length) bans.push(["warn", "No passkey is enrolled.", "Approvals are refused until one is enrolled at the box."]);
    }
    $("banners").replaceChildren(...bans.map(([c, b, t]) => el("div", `ban ${c}`, null, el("b", "", b), el("span", "", t))));
    if (!view) return;
    const reqs = view.requests || [];
    const open = PG.order(reqs);
    for (const [id, c] of cards) if (!open.some((r) => r.id === id)) { c.node.remove(); cards.delete(id); }
    open.forEach((r, i) => {
      if (!cards.has(r.id)) cards.set(r.id, card(r));
      const box = $("open");
      if (box.children[i] !== cards.get(r.id).node) box.insertBefore(cards.get(r.id).node, box.children[i] || null);
    });
    $("open-h").textContent = PG.heading(open.length);
    $("title").title = `Your passkeys for this page are saved for the site ${view.rp}, each under the name given when it was added`;
    $("empty").hidden = open.length > 0;
    const closed = reqs.filter((r) => r.state !== "open");
    const sig = closed.map((r) => `${r.id}${r.state}${r.reason}`).join() + [...acted].join();
    if (sig !== closedSig) {
      closedSig = sig;
      const froms = new Set(reqs.map((r) => r.from));
      $("closed").replaceChildren(...(closed.length ? closed.map((r) => row(r, froms)) : [el("li", "none", "No requests yet.")]));
    }
    tick();
  }

  function row(r, froms) {
    const [label, cls] = STATE[r.state] || [r.state, ""];
    const li = el("li", acted.has(r.id) ? "fresh" : "", null, el("span", `pill ${cls}`, label),
      el("span", "what", `${r.repo || "?"} → ${r.target || "?"}`), el("span", "when", PG.ago(now() - r.created)));
    li.dataset.created = r.created;
    li.append(el("span", "why", r.state === "pushed" ? `${r.tip.slice(0, 12)} is on GitHub`
      : r.state === "unknown" ? `The push's result is unknown: check GitHub before asking again (${why(r)}).` : why(r)));
    if (r.state === "expired" && !froms.has(r.id)) {
      const b = el("button", "btn sm re", "Prepare again");
      b.title = "Runs the checks again and opens a new 10-minute approval";
      b.addEventListener("click", async () => {
        b.disabled = true;
        const e = await post("prepare", r.id, { id: r.id });
        b.textContent = e ? `Not sent: ${e}` : "Asked: the box checks it again";
        if (e) b.disabled = false; else fast();
      });
      li.append(b);
    }
    return li;
  }

  function tick() { // once a second: countdowns, the "updated" line
    if (!view) return;
    for (const r of view.requests || []) {
      const c = cards.get(r.id);
      if (!c) continue;
      const left = r.expires - now();
      c.left.textContent = left > 0 ? `${PG.clock(left)} min left` : "Expired";
      c.left.className = `pill ${left <= 0 ? "bad" : left < 120 ? "warn" : ""}`; // neutral; amber in the last 2 minutes
      c.cue();
      if (left <= 0 && !c.busy) { c.lock(true); c.say("Expired: it moves to Recent within a minute, where it can be prepared again."); }
    }
    for (const li of $("closed").children) if (li.dataset.created) li.querySelector(".when").textContent = PG.ago(now() - li.dataset.created);
    $("updated").textContent = `Updated ${PG.ago(Math.max(0, now() - view.made))}`;
  }

  setInterval(tick, 1000);
  let n = 0; // the view every 5 s while the page is shown; every 2 s for 2 minutes after an action
  setInterval(() => { n++; if (!document.hidden && n % (Date.now() < fastUntil ? 2 : 5) === 0) load(); }, 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  load();
});
