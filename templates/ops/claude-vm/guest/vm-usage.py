#!/usr/bin/env python3
"""claude-usage.service: how much of the Claude plan's 5-hour and weekly windows is used, for the VM's sessions.

vm-usage [<seconds between asks, 60>]   SIGNIN_PROXY=<ip>:<port>|off and RUNTIME_DIRECTORY come from the unit

Every minute it asks the box's sign-in proxy (GET /claude-usage: the proxy reads the limit headers of the replies
it relays, so this asks Anthropic nothing) and writes <RUNTIME_DIRECTORY>/usage.json in the form tools/usage.mjs
reads. Unknown stays unknown, never 0: a window the proxy has not seen is left out; each window's seen_at is when
its headers passed the proxy, never when this file was written; a failed or odd answer leaves the file as it is, so
its ages go on counting. It starts with a file of no windows. No secret: root's, read by every session.
"""
import http.client, json, math, os, re, sys, time

LENGTH = {'five_hour': 18000, 'seven_day': 604800}    # tools/usage.mjs's windows, in seconds
NAME = r'anthropic-ratelimit-unified-[a-z0-9_-]{1,60}'
STATE = re.compile(rf'ok|none|unparsed: {NAME}(, {NAME})?')
MAX = 16384

def num(v, lo, hi):
    if type(v) not in (int, float) or not lo <= v <= hi: raise ValueError('a number out of range')    # NaN too
    return v

def ask(proxy):
    """(status, body) of the proxy's answer, never through a proxy of the environment."""
    c = http.client.HTTPConnection(*proxy.split(':'), timeout=5)
    try:
        c.request('GET', '/claude-usage')
        r = c.getresponse()
        return r.status, r.read(MAX + 1)
    finally: c.close()

def record(body, now):
    """usage.json's record from an answer asked for at now; ValueError when any part is not as the proxy writes it."""
    if len(body) > MAX: raise ValueError('too long')
    a = json.loads(body)
    if not isinstance(a, dict) or a.get('version') != 1: raise ValueError('not version 1')
    o = {'version': 1}
    for k, n in LENGTH.items():
        w = a.get(k)
        if w is None: continue
        if not isinstance(w, dict): raise ValueError('a window')
        # a reset already past stays: usage.mjs says "reset passed" and stale
        o[k] = {'used_percentage': num(w.get('used_percentage'), 0, 200), 'resets_at': num(w.get('resets_at'), 1e9, now + 2 * n),
                'seen_at': math.floor(now - num(w.get('age'), 0, 1e9))}
    if len(o) > 1: o['read_at'] = max(w['seen_at'] for w in list(o.values())[1:])
    h, names = a.get('headers'), a.get('names')
    if not isinstance(h, dict) or not all(isinstance(h.get(k), str) and STATE.fullmatch(h[k]) for k in LENGTH): raise ValueError('headers')
    if not isinstance(names, list) or len(names) > 10 or not all(isinstance(x, str) and re.fullmatch(NAME, x) for x in names): raise ValueError('names')
    return {**o, 'headers': {k: h[k] for k in LENGTH}, 'names': names}

def write(d, o):
    """Atomic: a reader sees the old file or the new one, whole."""
    t = os.path.join(d, '.usage.json.new')
    with open(t, 'w', encoding='utf-8') as f: f.write(json.dumps(o) + '\n')
    os.chmod(t, 0o644)
    os.replace(t, os.path.join(d, 'usage.json'))

def main():
    d, proxy = os.environ['RUNTIME_DIRECTORY'], os.environ.get('SIGNIN_PROXY', 'off')
    every, last = float(sys.argv[1]) if len(sys.argv) > 1 else 60, None
    write(d, {'version': 1})
    while True:
        try:
            now = time.time()    # before the ask: an age is never shown too young
            status, body = ask(proxy) if re.fullmatch(r'[0-9.]{7,15}:[0-9]{4,5}', proxy) else (None, b'')
            if status == 200:
                o = record(body, now)
                write(d, o)
                say = ', '.join(f'{k} {v}' for k, v in o['headers'].items())
            else: say = 'the sign-in proxy is off' if status is None else f'the proxy answered {status}'
        except (OSError, ValueError, http.client.HTTPException, RecursionError) as e: say = f'no usable answer ({type(e).__name__})'
        if say != last: print(f'vm-usage: {say}', flush=True)    # only a change, never a reading
        last = say
        time.sleep(every)

if __name__ == '__main__': main()
