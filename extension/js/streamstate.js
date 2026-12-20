// Pure event-stream parsing and derivation for the llama-swap indicator.
// No shell imports, so the gjs harness exercises the parsing that stream.js
// (sockets and timers) depends on; the split mirrors pollstate.js.
//
// The llama-swap /api/events stream speaks server-sent events; each event
// carries one envelope whose `data` field is itself a JSON string (parsed
// twice, see parseEnvelope). Message types seen in the wild (v281):
// modelStatus, activity, inflight, uiConfig, profileChanged, pauseChanged.
//
// Functions:
//   splitSse(text, leftover)   wire bytes-as-text to complete data messages
//   parseEnvelope(dataText)    the envelope to { type, data } (data parsed)
//   modelStatusInfo(models)    the modelStatus payload to a poll info kind
//   backoffMs(retries)         the reconnect backoff schedule

// Split SSE wire text into complete event blocks and return their `data`
// payloads plus the partial leftover for the next chunk. A block is complete
// when a blank line closes it; comment and data-less lines are skipped;
// several `data:` lines in one block join with '\n' per the SSE spec. CRLF
// and LF both work.
export function splitSse(text, leftover) {
    const buf = (leftover || '') + (text || '');
    // Blocks end at a blank line; \r?\n\r?\n covers LF and CRLF.
    const parts = buf.split(/\r?\n\r?\n/);
    const rest = parts.pop();
    const messages = [];
    for (const block of parts) {
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
            if (!line || line.charAt(0) === ':')
                continue;
            if (line.indexOf('data:') === 0) {
                let value = line.slice(5);
                // One leading space after the colon is part of the framing.
                if (value.charAt(0) === ' ')
                    value = value.slice(1);
                dataLines.push(value);
            }
        }
        if (dataLines.length)
            messages.push(dataLines.join('\n'));
    }
    return { messages, leftover: rest };
}

// The envelope text to { type, data }, or null when it is not one. `data` is
// parsed from its JSON string form when possible (llama-swap double-encodes
// it); a data field that is not valid JSON is kept as the raw string rather
// than failing the whole envelope.
export function parseEnvelope(dataText) {
    if (typeof dataText !== 'string' || dataText === '')
        return null;
    let env = null;
    try {
        env = JSON.parse(dataText);
    } catch (e) {
        return null;
    }
    if (!env || typeof env !== 'object' || typeof env.type !== 'string')
        return null;
    let data = env.data;
    if (typeof data === 'string') {
        try {
            data = JSON.parse(data);
        } catch (e) {
            // keep the raw string; the caller decides what it can use
        }
    }
    return { type: env.type, data };
}

// The modelStatus payload to the same poll info shape runningInfo produces
// from /running: { kind, model }. A ready model wins over a starting one;
// anything else reads as idle. The stream carries no proxy, so the metrics
// fetch falls back to /running for it.
export function modelStatusInfo(models) {
    if (!Array.isArray(models))
        return { kind: 'idle' };
    let loading = null;
    for (const m of models) {
        if (!m || typeof m !== 'object')
            continue;
        const id = typeof m.id === 'string' ? m.id : '';
        if (m.state === 'ready')
            return { kind: 'ready', model: id };
        if (m.state === 'starting' && !loading)
            loading = { kind: 'loading', model: id };
    }
    return loading || { kind: 'idle' };
}

// The reconnect backoff: 1 s, 2 s, 4 s, ... capped. The llama-swap web UI
// uses the same shape (1 s doubling, capped); the cap here is a bit higher
// because a panel indicator tolerates a slower resync than a browser tab.
export function backoffMs(retries, base, cap) {
    const b = base || 1000;
    const c = cap || 15000;
    const n = Math.max(0, retries || 0);
    return Math.min(b * Math.pow(2, n), c);
}

// Bounded session lifetime for both stream connections: a silently dead TCP
// path (sleep, Wi-Fi handoff, NAT expiry) produces no error and no EOF, so
// without it the read hangs forever. libsoup cancels the whole message when
// the timeout elapses and the backoff reconnect resyncs the snapshot. 120 s:
// a healthy stream rebuilds rarely, a dead one is noticed within two minutes.
export const STREAM_SESSION_TIMEOUT_S = 120;

// Inflight upserts also carry response-byte and timing updates for requests
// already in flight. Only an unseen request ID starts a new request and
// invalidates the previous prefill/speed display.
export function inflightUpdate(ids, data) {
    const next = new Set(ids);
    if (!data || typeof data !== 'object')
        return { ids: next, started: false };
    if (data.operation === 'snapshot') {
        return { ids: new Set((Array.isArray(data.requests)
            ? data.requests : []).filter(r => r && r.id != null)
            .map(r => String(r.id))), started: false };
    }
    if (data.operation === 'upsert' && data.request?.id != null) {
        const id = String(data.request.id);
        const started = !next.has(id);
        next.add(id);
        return { ids: next, started };
    }
    if (data.operation === 'remove' && data.id != null)
        next.delete(String(data.id));
    return { ids: next, started: false };
}
