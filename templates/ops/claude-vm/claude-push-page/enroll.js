/* claude-push enroll page (W99; plan: .agent-runs/2026-12-14-w99-passkey-push/plan.md, 1.9.1). A root-owned static
   file served by `claude-push enroll` for one window. It relays: the code goes to the box, the box's creation
   options go to navigator.credentials.create, the browser's bytes go back (getAuthenticatorData, getPublicKey,
   getPublicKeyAlgorithm: no CBOR here or on the box), then the box's second challenge goes to
   navigator.credentials.get with the new key alone. The box decides everything. Text goes in as textContent only. */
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

// The pure part (tested in node: templates/ops/claude-vm-pushgate-enroll.test.mjs).
const PE = {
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
  codeOk(s) { return /^[0-9]{8}$/.test(s); },
  // 1.9.1 (b): the box's options as they came, its three byte fields decoded. The owner's pick (triage-1 fix 28) only
  // adds where the browser looks: "platform" this device, "security-key" a roaming key (and the hint, so the browser
  // offers it first). The box's own fields (UV required, ES256, no attestation) stay as they are; the box checks them.
  createOptions(o, kind) {
    const p = o.publicKey;
    const out = { ...p, challenge: PE.dec(p.challenge), user: { ...p.user, id: PE.dec(p.user.id) },
      excludeCredentials: p.excludeCredentials.map((c) => ({ type: c.type, id: PE.dec(c.id) })) };
    if (kind === "platform") out.authenticatorSelection = { ...p.authenticatorSelection, authenticatorAttachment: "platform" };
    else if (kind === "security-key") {
      out.authenticatorSelection = { ...p.authenticatorSelection, authenticatorAttachment: "cross-platform" };
      out.hints = ["security-key"];
    }
    return { publicKey: out };
  },
  // 1.9.1 (c): the browser's bytes; a browser without the three getters cannot enroll (said, nothing sent)
  finishBody(token, cred) {
    const r = cred.response;
    if (typeof r.getPublicKey !== "function" || typeof r.getAuthenticatorData !== "function") throw new Error("old-browser");
    const pk = r.getPublicKey();
    if (!pk) throw new Error("no-key");
    return { token, rawId: PE.enc(cred.rawId), clientDataJSON: PE.enc(r.clientDataJSON),
      authenticatorData: PE.enc(r.getAuthenticatorData()), publicKey: PE.enc(pk), publicKeyAlgorithm: r.getPublicKeyAlgorithm() };
  },
  // 1.9.1 (d): the box's second challenge, the new key alone, UV required
  proveOptions(f) {
    return { publicKey: { challenge: PE.dec(f.challenge), rpId: f.rpId, userVerification: "required", timeout: 120000,
      allowCredentials: [{ type: "public-key", id: PE.dec(f.credential) }] } };
  },
  proveBody(token, cred) {
    const r = cred.response;
    return { token, assertion: { credential: PE.enc(cred.rawId), clientDataJSON: PE.enc(r.clientDataJSON),
      authenticatorData: PE.enc(r.authenticatorData), signature: PE.enc(r.signature) } };
  },
};

if (typeof document === "undefined") globalThis.PushEnroll = PE;
else document.addEventListener("DOMContentLoaded", () => {
  const $ = (id) => document.getElementById(id);
  const say = (t, cls = "") => { $("note").textContent = t; $("note").className = `note ${cls}`; };
  // step: code, create (options in hand), prove (the box's second challenge in hand), done, closed
  let step = "code", token = "", opts = null, fin = null;
  const KINDS = ["platform", "security-key"]; // the two buttons' ids
  const lock = (on) => KINDS.forEach((k) => { $(k).disabled = on; });
  const end = (t) => { step = "closed"; lock(true); $("code").disabled = true; say(t, "bad"); };

  async function post(path, body) { // {data} or {msg}; a refusal closes the window on the box (its message says so)
    try {
      const res = await fetch(path, { method: "POST", cache: "no-store", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      let d = null;
      try { d = await res.json(); } catch { /* not JSON */ }
      if (res.ok && d) return { data: d };
      return { msg: (d && d.message) || `The box refused (HTTP ${res.status}). Start a new window on the box.` };
    } catch {
      return { msg: "The box did not answer. If its window ran out, start a new one on the box." };
    }
  }
  const prompt = (e) => (e && e.name === "NotAllowedError" ? "Cancelled or timed out. Press a button to try again."
    : e && e.name === "InvalidStateError" ? "This authenticator already holds a passkey enrolled here."
    : `The passkey prompt failed (${e && e.name || "error"}). Press a button to try again.`);

  async function go(kind) {
    if (!window.PublicKeyCredential || !navigator.credentials) return end("This browser cannot make a passkey here.");
    lock(true);
    try {
      if (step === "code") {
        const c = $("code").value.trim();
        if (!PE.codeOk(c)) return say("The code is 8 digits.", "bad");
        say("Checking the code...");
        const r = await post("/options", { code: c });
        if (r.msg) return end(r.msg);
        token = r.data.token; opts = r.data.publicKey; step = "create";
        $("code").disabled = true;
        $("who").textContent = opts.user.name; $("who").hidden = false;
      }
      if (step === "create") {
        say("Prompt 1 of 2: make the passkey on your device.");
        let cred;
        try { cred = await navigator.credentials.create(PE.createOptions({ publicKey: opts }, kind)); } catch (e) { return say(prompt(e), "bad"); }
        let body;
        try { body = PE.finishBody(token, cred); } catch { return end("This browser does not give the new key's public part, so the box cannot check it. Try another browser."); }
        const r = await post("/finish", body);
        if (r.msg) return end(r.msg);
        fin = r.data; step = "prove";
      }
      if (step === "prove") {
        say("Prompt 2 of 2: use the new passkey once, to prove your device holds it.");
        let cred;
        try { cred = await navigator.credentials.get(PE.proveOptions(fin)); } catch (e) { return say(prompt(e), "bad"); }
        const r = await post("/prove", PE.proveBody(token, cred));
        if (r.msg) return end(r.msg);
        step = "done";
        KINDS.forEach((k) => { $(k).hidden = true; });
        say("Done here. Keep this page open; go back to the box's terminal (where you ran sudo claude-push enroll) for step 2: it shows this key and asks y/N.", "good");
      }
    } finally {
      if (step !== "closed" && step !== "done") lock(false);
    }
  }
  KINDS.forEach((k) => $(k).addEventListener("click", () => go(k)));
  $("code").addEventListener("keydown", (e) => { if (e.key === "Enter") say("Now pick: this device or a security key."); });
  $("code").focus();
});
