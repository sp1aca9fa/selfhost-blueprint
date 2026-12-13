// A local stand-in for api.anthropic.com and platform.claude.com (plan section 7; no network, fake tokens).
// One TLS listener on 127.0.0.1; the host is told apart by SNI and the Host header. Certificates come from
// a CA made by `proxy.py ca` and leaves made by `proxy.py leaf` (the stub's own CA, not the kit CA).
// What it serves:
//   POST /v1/messages*        needs a valid real access token (or the real setup-token); replies "pong" (SSE if asked);
//                             a body with `echo_tool_input` gets it back as a tool_use input (model output a
//                             client can steer, for the inference-path rule)
//   GET  /v1/sessions/new     issues a session credential in a JSON reply (Remote Control's kind, D22)
//   GET  /v1/sessions/new-packed  the same, packed as base64 JSON under "secret" (Remote Control's work/poll, A96)
//   GET  /v1/sessions/poll    needs that session credential as Authorization
//   POST /v1/oauth/token      platform: a refresh that rotates the real pair (a refresh token works once, D14);
//                             st.mode 'reject' | 'nonjson' | 'brotli' | 'empty' | 'gateway' (both after a rotation) changes the reply; st.delay holds it back
//   POST /v1/oauth/revoke     platform (also /v1/oauth/token/revoke): records the token it was given, replies {}
//   GET  /v1/echo-stream      SSE carrying st.echo (else the Authorization it got), sent in two writes split mid-value (W107 A10)
//   GET  /v1/big-gzip         a gzip JSON reply past the proxy's 8 MiB scan cap, st.echo (else the Authorization) at its end
//   POST /v1/mcp/*            mcp-proxy.anthropic.com: needs a valid real access token; the reply carries a session_token
//                             key (connector output, never recorded by the proxy, W107)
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
    seen: [], refreshes: 0, revoked: [], mode: 'ok', delay: 0, wsAuth: null, echo: null,
  };
  const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');
  const realOk = (req) => st.access.has(bearer(req)) || (st.token && bearer(req) === st.token);
  const send = (res, code, body, headers = {}) => {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': b.length, ...headers });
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
      if (path === '/v1/big-gzip') {
        const v = st.echo || bearer(req);
        return send(res, 200, zlib.gzipSync(Buffer.from(JSON.stringify({ pad: 'p'.repeat(9 << 20), v }))), { 'content-encoding': 'gzip' });
      }
      if (path.startsWith('/v1/messages') && req.method === 'POST') {
        if (!realOk(req)) return send(res, 401, { type: 'error', error: { type: 'authentication_error' } });
        let j = {};
        if (!req.headers['content-encoding']) try { j = JSON.parse(body.toString()); } catch { j = {}; }
        const content = [{ type: 'text', text: 'pong' }];
        if (j.echo_tool_input) content.push({ type: 'tool_use', id: 'toolu_1', name: 'x', input: j.echo_tool_input });
        const msg = { id: 'msg_stub', type: 'message', role: 'assistant', model: j.model || 'stub', content, stop_reason: 'end_turn',
          stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, received: body.length };
        if (!j.stream) return send(res, 200, msg);
        // Claude Code asks for a stream (rehearsal B, 2026-12-07): the same reply as server-sent events
        const ev = [['message_start', { message: { ...msg, content: [], stop_reason: null } }],
          ...content.flatMap((c, index) => [['content_block_start', { index, content_block: c.type === 'text' ? { type: 'text', text: '' } : c }],
            ...(c.type === 'text' ? [['content_block_delta', { index, delta: { type: 'text_delta', text: c.text } }]] : []),
            ['content_block_stop', { index }]]),
          ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }], ['message_stop', {}]];
        return send(res, 200, ev.map(([type, d]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`).join(''), { 'content-type': 'text/event-stream' });
      }
      if (path === '/v1/sessions/new') {
        if (!realOk(req)) return send(res, 401, { error: 'auth' });
        const v = rand('sess-');
        st.sessions.add(v);
        return send(res, 200, { session: { id: 'cse_1', session_token: v } });
      }
      if (path === '/v1/sessions/new-packed') { // A96 run 1: Remote Control's work/poll reply packs the credential as base64 JSON
        if (!realOk(req)) return send(res, 401, { error: 'auth' });
        const v = rand('sk-ant-si-')  // A96 run 2: shaped like the real one, for the leak scan (R33);
        st.sessions.add(v);
        return send(res, 200, { data: { id: 'cse_2', secret: Buffer.from(JSON.stringify({ version: 1, session_ingress_token: v })).toString('base64url') } });
      }
      if (path === '/v1/sessions/poll') return send(res, st.sessions.has(bearer(req)) ? 200 : 401, { ok: st.sessions.has(bearer(req)) });
      return send(res, 404, { error: 'not found' });
    }
    if (host === 'platform.claude.com' && req.method === 'POST') {
      let j = {};
      try { j = JSON.parse(body.toString()); } catch { j = {}; }
      if (path === '/v1/oauth/revoke' || path === '/v1/oauth/token/revoke') { // the second is Claude Code's (rehearsal B)
        st.revoked.push(j.token);
        return send(res, 200, {});
      }
      if (path === '/v1/oauth/token') {
        st.refreshes += 1;
        if (st.delay) await new Promise((r) => setTimeout(r, st.delay));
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
