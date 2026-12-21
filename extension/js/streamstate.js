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
//   modelStatusInfo(models)    the modelStatus snapshot to { kind, model },
//                              or null when the payload is not a snapshot
//   modelStatusSignature(models) a stable signature of the model states
//   ModelStatusTracker         per-server snapshot acceptance: dedupe,
//                              malformed rejection and reconnect freshness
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

// The modelStatus snapshot to { kind, model }, or null for a non-array
// payload: malformed data must not read as an authoritative idle. Peer
// entries are not local processes. The displayed model is the first
// active one in sorted model-ID order, the entry /running lists first:
// starting is loading, stopping is unloading, ready is ready, none is
// idle.
export function modelStatusInfo(models) {
    if (!Array.isArray(models))
        return null;
    let best = null;
    for (const m of models) {
        if (!m || typeof m !== 'object' || m.peerID)
            continue;
        let kind = null;
        if (m.state === 'ready')
            kind = 'ready';
        else if (m.state === 'starting')
            kind = 'loading';
        else if (m.state === 'stopping')
            kind = 'unloading';
        if (!kind)
            continue;
        const id = typeof m.id === 'string' ? m.id : '';
        if (!best || id < best.id)
            best = { id, kind };
    }
    if (!best)
        return { kind: 'idle' };
    return { kind: best.kind, model: best.id };
}

// A stable signature of the local model IDs and states, for deduping
// repeat snapshots: uptime, progress and peer churn are not state
// changes, and stopping stays distinct from stopped. Sorted by model ID,
// independent of the wire order. null for a malformed payload.
export function modelStatusSignature(models) {
    if (!Array.isArray(models))
        return null;
    const entries = [];
    for (const m of models) {
        if (!m || typeof m !== 'object' || m.peerID)
            continue;
        entries.push([
            typeof m.id === 'string' ? m.id : '',
            typeof m.state === 'string' ? m.state : '',
        ]);
    }
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return JSON.stringify(entries);
}

// One server's snapshot acceptance. accept() yields the derived info when
// the model states changed, null for a repeat or malformed payload.
// reset() makes a (re)connect's initial snapshot apply even when it
// matches the last signature: a poll may have corrected the display to
// that state in between.
export class ModelStatusTracker {
    constructor() {
        this._lastSig = null;
    }

    reset() {
        this._lastSig = null;
    }

    accept(models) {
        const sig = modelStatusSignature(models);
        if (sig === null || sig === this._lastSig)
            return null;
        this._lastSig = sig;
        return modelStatusInfo(models);
    }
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

// The set of in-flight request IDs: upserts add, removals drop, a snapshot
// replaces.
export function inflightUpdate(ids, data) {
    const next = new Set(ids);
    if (!data || typeof data !== 'object')
        return next;
    if (data.operation === 'snapshot') {
        return new Set((Array.isArray(data.requests)
            ? data.requests : []).filter(r => r && r.id != null)
            .map(r => String(r.id)));
    }
    if (data.operation === 'upsert' && data.request?.id != null) {
        next.add(String(data.request.id));
        return next;
    }
    if (data.operation === 'remove' && data.id != null)
        next.delete(String(data.id));
    return next;
}
