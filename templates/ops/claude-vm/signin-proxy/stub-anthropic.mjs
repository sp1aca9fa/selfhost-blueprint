// A local stand-in for api.anthropic.com and platform.claude.com (plan section 7; no network, fake tokens).
// One TLS listener on 127.0.0.1; the host is told apart by SNI and the Host header. Certificates come from
// a CA made by `proxy.py ca` and leaves made by `proxy.py leaf` (the stub's own CA, not the kit CA).
// What it serves:
//   POST /v1/messages*        needs a valid real access token (or the real setup-token); replies "pong" (SSE if asked);
//                             a body with `echo_tool_input` gets it back as a tool_use input (model output a
//                             client can steer, for the inference-path rule); `echo_tool_input_b64` is decoded first
//                             (base64 JSON: a value packed the way Remote Control packs its credential, W107 R21);
//                             `reply_api_key` adds a top-level api_key to the reply (W107 C3: refused, 502)
//   GET  /v1/environments/env_1/work/poll  issues a session credential in a JSON reply (Remote Control's kind, D22;
//                             an RC path, W107 S6)
//   GET  /v1/environments/env_2/work/poll  the same, packed as base64 JSON under "secret" (Remote Control's work/poll, A96)
//   GET  /v1/environments/env_text/work/poll  the same, with text outside latin-1 beside the credential (A137 step 13)
//   GET  /v1/environments/env_deep/work/poll  a credential under 5000 nested lists (A140: refused, 502)
//   POST /v1/store            keeps the JSON body's "value" (a value the VM sent, W107 S6); 200 {}
//   GET  /v1/environments/env_echo/work/poll  that kept value under session_token (an echo on an RC path: never recorded)
//   GET  /v1/nested-cred      credential keys nested in a non-RC reply (a transcript, a tool input: passes, unrecorded)
//   GET  /v1/top-cred         a session_token at the top level of a non-RC reply (W107 S6: refused, 502)
//   GET  /v1/sessions/poll    needs that session credential as Authorization
//   GET  /v1/environments/bridge  an environment_secret in a JSON reply (Remote Control's key, A96)
//   GET  /v1/other-cred       a credential under a key outside the proxy's RC keys (api_key; W107 X1)
//   GET  /v1/echo-cred        a session_token whose value is the request's x-echo header (an echo, never recorded, W107)
//   GET  /v1/surprise-101     a raw 101 on a plain request, then the stream ends (W107 X7/R8)
//   GET  /api/oauth/account/settings  the Consumer Terms answer (st.grove 'answered' | 'never'; W173)
//   GET  /api/oauth/profile, /api/oauth/claude_cli/roles   200 JSON; POST /api/oauth/claude_cli/create_api_key
//                             a raw_key (the proxy refuses it before it gets here, W107 X1)
//   POST /v1/oauth/token      platform: a refresh that rotates the real pair (a refresh token works once, D14);
//                             st.mode 'reject' | 'forbidden' (403) | 'nonjson' | 'brotli' | 'empty' | 'gateway' (both after a rotation) changes the reply; st.delay holds it back
//   POST /v1/oauth/revoke     platform (also /v1/oauth/token/revoke): records the token it was given, replies {}
//                             (st.revokeReply [status, body] replaces the reply, W107 C4)
//   GET  /v1/echo-stream      SSE carrying st.echo (else the Authorization it got), sent in two writes split mid-value (W107 A10)
//   GET  /v1/live-stream      SSE that never ends by itself, an event every 200 ms with st.echo in it; st.live counts the open ones (2026-12-21)
//   GET  /v1/big-gzip         a gzip JSON reply past the proxy's 8 MiB scan cap, st.echo (else the Authorization) at its end
//   POST /v1/mcp/*            mcp-proxy.anthropic.com: needs a valid real access token; the reply carries a nested
//                             session_token key (connector output, never recorded by the proxy, W107); /v1/mcp/top-cred
//                             carries one at the top level (W107 C3: refused, 502)
//   st.usage {name: value or [values]}  added to the headers of every reply, whatever its host or path, and st.modelStatus
//                             (429) sent in place of a model reply (vm-usage-todos part 1)
//   a WebSocket upgrade       needs a valid real access token; then echoes every byte
// Every request is recorded in st.seen ({ host, method, path, headers, body }).
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { join } from 'node:path';

const rand = (p) => p + crypto.randomBytes(24).toString('hex');

// caDir: made by `proxy.py ca` with leaves for both hosts; real: { access, refresh, token } the stub accepts.
export async function startStub({ caDir, real }) {
  const key = fs.readFileSync(join(caDir, 'leaf.key'));
  const ctx = {};
  for (const h of ['api.anthropic.com', 'platform.claude.com', 'status.anthropic.com', 'mcp-proxy.anthropic.com']) {
    if (!fs.existsSync(join(caDir, 'leaves', `${h}.pem`))) continue; // the third: a host outside the swap list (tests only)
    ctx[h] = tls.createSecureContext({ key, cert: fs.readFileSync(join(caDir, 'leaves', `${h}.pem`)) });
  }
  const st = {
    access: new Set([real.access]), refresh: real.refresh, token: real.token, sessions: new Set(),
    issued: [real.access, real.refresh, real.token].filter(Boolean), // every real value, for leak checks
    seen: [], refreshes: 0, revoked: [], mode: 'ok', delay: 0, wsAuth: null, echo: null, stored: '', revokeReply: null, grove: 'answered', usage: {}, modelStatus: 0,
  };
  const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');
  const realOk = (req) => st.access.has(bearer(req)) || (st.token && bearer(req) === st.token);
  const send = (res, code, body, headers = {}) => {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': b.length, ...st.usage, ...headers });
    res.end(b);
  };

  const server = https.createServer(
    { key, cert: fs.readFileSync(join(caDir, 'leaves', 'api.anthropic.com.pem')), SNICallback: (n, cb) => cb(null, ctx[n]) },
    (req, res) => {
      const parts = [];
      req.on('data', (d) => parts.push(d));
      req.on('end', () => handle(req, res, Buffer.concat(parts)).catch((e) => send(res, 500, { error: String(e) })));
    },
  );

  async function handle(req, res, body) {
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    const path = req.url;
    st.seen.push({ host, method: req.method, path, headers: req.headers, body });
    if (host === 'status.anthropic.com') return send(res, 200, {});
    if (host === 'mcp-proxy.anthropic.com') {
      if (!realOk(req)) return send(res, 401, { error: 'auth' });
      if (path === '/v1/mcp/top-cred') return send(res, 200, { session_token: rand('conn-') });
      return send(res, 200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ok' }], session_token: rand('conn-') } });
    }
    if (host === 'api.anthropic.com') {
      // a reply header carrying the Authorization it got (the head scan, review fix 2)
      if (path === '/v1/echo-location') return send(res, 302, {}, { location: `https://x.example/?t=${bearer(req)}` });
      if (path === '/v1/echo-stream') {
        const v = st.echo || bearer(req);
        const half = Math.floor(v.length / 2);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: x\ndata: {"v":"${v.slice(0, half)}`);
        await new Promise((r) => setTimeout(r, 80));
        res.write(`${v.slice(half)}"}\n\n`);
        return res.end();
      }
      if (path === '/v1/live-stream') {
        st.live = (st.live || 0) + 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        let n = 0;
        const beat = () => res.write(`event: x\ndata: {"n":${n += 1},"v":"${st.echo || ''}"}\n\n`);
        beat();
        const timer = setInterval(beat, 200);
        res.on('close', () => { clearInterval(timer); st.live -= 1; });
        return undefined;
      }
      if (path === '/v1/big-gzip') {
        const v = st.echo || bearer(req);
        return send(res, 200, zlib.gzipSync(Buffer.from(JSON.stringify({ pad: 'p'.repeat(9 << 20), v }))), { 'content-encoding': 'gzip' });
      }
      if (path.startsWith('/v1/messages') && req.method === 'POST') {
        if (!realOk(req)) return send(res, 401, { type: 'error', error: { type: 'authentication_error' } });
        if (st.modelStatus) return send(res, st.modelStatus, { type: 'error', error: { type: 'rate_limit_error' } });
        let j = {};
        if (!req.headers['content-encoding']) try { j = JSON.parse(body.toString()); } catch { j = {}; }
        const content = [{ type: 'text', text: 'pong' }];
        if (j.echo_tool_input_b64) try { j.echo_tool_input = JSON.parse(Buffer.from(j.echo_tool_input_b64, 'base64').toString()); } catch { /* left out */ }
        if (j.echo_tool_input) content.push({ type: 'tool_use', id: 'toolu_1', name: 'x', input: j.echo_tool_input });
        const msg = { id: 'msg_stub', type: 'message', role: 'assistant', model: j.model || 'stub', content, stop_reason: 'end_turn',
          stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, received: body.length };
        if (j.reply_api_key) msg.api_key = rand('sk-ant-api03-');
        if (!j.stream) return send(res, 200, msg);
        // Claude Code asks for a stream (rehearsal B, 2026-12-07): the same reply as server-sent events
        const ev = [['message_start', { message: { ...msg, content: [], stop_reason: null } }],
          ...content.flatMap((c, index) => [['content_block_start', { index, content_block: c.type === 'text' ? { type: 'text', text: '' } : c }],
            ...(c.type === 'text' ? [['content_block_delta', { index, delta: { type: 'text_delta', text: c.text } }]] : []),
            ['content_block_stop', { index }]]),
          ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }], ['message_stop', {}]];
        return send(res, 200, ev.map(([type, d]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`).join(''), { 'content-type': 'text/event-stream' });
      }
      if (path === '/v1/environments/env_1/work/poll') {
        if (!realOk(req)) return send(res, 401, { error: 'auth' });
        const v = rand('sess-');
        st.sessions.add(v);
        return send(res, 200, { session: { id: 'cse_1', session_token: v } });
      }
      if (path === '/v1/environments/env_text/work/poll') { // A137 step 13: the packed JSON also holds text no header can carry
        if (!realOk(req)) return send(res, 401, { error: 'auth' });
        const v = rand('sk-ant-si-'); st.sessions.add(v);
        const packed = { title: 'run the to-do check \u2026 \u65e5\u672c\u8a9e', broken: 'half a pair \ud83d here', session_ingress_token: v };
        return send(res, 200, { data: { id: 'cse_4', title: 'plain \u2026 text', secret: Buffer.from(JSON.stringify(packed)).toString('base64url') } });
      }
      if (path === '/v1/environments/env_jwt/work/poll') { // A140 verify: the real session token is of three parts joined by dots
        if (!realOk(req)) return send(res, 401, { error: 'auth' });
        const part = (n) => crypto.randomBytes(n).toString('base64url');
        const v = `sk-ant-si-${part(60)}.${part(600)}.${part(64)}`; st.sessions.add(v);
        return send(res, 200, { data: { id: 'cse_5', secret: Buffer.from(JSON.stringify({ version: 1, session_ingress_token: v })).toString('base64url') } });
      }
      if (path === '/v1/environments/env_deep/work/poll') { // A140: deeper than the proxy's walk, not than its parser
        const deep = JSON.stringify({ session_token: rand('sess-') });
        return send(res, 200, `{"data":${'['.repeat(5000)}${deep}${']'.repeat(5000)}}`);
      }
      if (path === '/v1/environments/env_2/work/poll') { // A96 run 1: Remote Control's work/poll reply packs the credential as base64 JSON
        if (!realOk(req)) return send(res, 401, { error: 'auth' });
        const v = rand('sk-ant-si-')  // A96 run 2: shaped like the real one, for the leak scan (R33);
        st.sessions.add(v);
        return send(res, 200, { data: { id: 'cse_2', secret: Buffer.from(JSON.stringify({ version: 1, session_ingress_token: v })).toString('base64url') } });
      }
      if (path === '/v1/environments/bridge') {
        if (!realOk(req)) return send(res, 401, { error: 'auth' });
        const v = rand('env-sec-');
        st.issued.push(v);
        return send(res, 200, { environment_id: 'env_1', environment_secret: v });
      }
      if (path === '/v1/other-cred') {
        const v = rand('sk-ant-api03-');
        st.issued.push(v);
        return send(res, 200, { api_key: v });
      }
      if (path === '/v1/store' && req.method === 'POST') {
        try { st.stored = String(JSON.parse(body.toString()).value || ''); } catch { st.stored = ''; }
        return send(res, 200, {});
      }
      if (path === '/v1/environments/env_echo/work/poll') return send(res, 200, { data: { id: 'cse_3', session_token: st.stored } });
      if (path === '/v1/nested-cred') {
        return send(res, 200, { messages: [{ role: 'user', content: [{ type: 'tool_use', input: { api_key: rand('sk-ant-api03-'), session_token: rand('t-') } }] }] });
      }
      if (path === '/v1/top-cred') return send(res, 200, { session_token: rand('sess-') });
      if (path === '/v1/echo-cred') return send(res, 200, { session_token: String(req.headers['x-echo'] || '') });
      if (path === '/v1/surprise-101') {
        res.socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        return undefined;
      }
      if (path === '/api/oauth/profile' || path === '/api/oauth/claude_cli/roles') return send(res, 200, { account: { uuid: 'u-1' }, ok: true });
      // W173: the account's Consumer Terms (Grove) answer, read at an interactive start; st.grove 'answered' (default) or
      // 'never' (an account that never answered); any query is answered the same (the proxy forwards the bare path)
      if (path.split('?')[0] === '/api/oauth/account/settings' && req.method === 'GET') {
        if (!realOk(req)) return send(res, 401, { error: 'auth' });
        return send(res, 200, st.grove === 'never' ? { grove_enabled: null, grove_notice_viewed_at: null }
          : { grove_enabled: true, grove_notice_viewed_at: '2025-10-01T00:00:00.000Z' });
      }
      if (path === '/api/oauth/claude_cli/create_api_key') return send(res, 200, { raw_key: rand('sk-ant-api03-') });
      if (path === '/v1/sessions/poll') return send(res, st.sessions.has(bearer(req)) ? 200 : 401, { ok: st.sessions.has(bearer(req)) });
      return send(res, 404, { error: 'not found' });
    }
    if (host === 'platform.claude.com' && req.method === 'POST') {
      let j = {};
      try { j = JSON.parse(body.toString()); } catch { j = {}; }
      if (path === '/v1/oauth/revoke' || path === '/v1/oauth/token/revoke') { // the second is Claude Code's (rehearsal B)
        st.revoked.push(j.token);
        if (st.revokeReply) return send(res, st.revokeReply[0], st.revokeReply[1]);
        return send(res, 200, {});
      }
      if (path === '/v1/oauth/token') {
        st.refreshes += 1;
        if (st.delay) await new Promise((r) => setTimeout(r, st.delay));
        if (st.mode === 'forbidden') return send(res, 403, { error: 'forbidden' });
        if (st.mode === 'reject' || j.refresh_token !== st.refresh) return send(res, 400, { error: 'invalid_grant' });
        const access = rand('sk-ant-oat01-');
        const refresh = rand('sk-ant-ort01-');
        st.access.add(access);
        st.refresh = refresh;
        st.issued.push(access, refresh);
        const reply = { token_type: 'Bearer', access_token: access, refresh_token: refresh, expires_in: 28800, scope: 'user:inference' };
        if (st.mode === 'nonjson') return send(res, 200, `access_token=${access}&refresh_token=${refresh}`, { 'content-type': 'text/plain' });
        if (st.mode === 'brotli') return send(res, 200, zlib.brotliCompressSync(JSON.stringify(reply)), { 'content-encoding': 'br' });
        if (st.mode === 'empty') return send(res, 200, '');
        if (st.mode === 'gateway') return send(res, 504, 'gateway timeout', { 'content-type': 'text/plain' });
        return send(res, 200, reply);
      }
    }
    return send(res, 404, { error: 'not found' });
  }

  server.on('upgrade', (req, sock) => {
    st.seen.push({ host: req.headers.host, method: req.method, path: req.url, headers: req.headers, body: Buffer.alloc(0) });
    st.wsAuth = req.headers.authorization || null;
    if (!realOk(req)) return sock.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    sock.pipe(sock);
  });

  const socks = new Set(); // upgraded sockets too, so close() never waits on an echo
  server.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    st,
    close: () => new Promise((r) => { for (const s of socks) s.destroy(); server.close(() => r()); }),
  };
}
