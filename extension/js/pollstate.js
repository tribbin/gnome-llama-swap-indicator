// Pure poll-state derivation for the llama-swap indicator: plain data in,
// plain data out, no shell imports, so the gjs harness exercises it directly.
// extension.js keeps the IO, timers, widgets, and keyring, and delegates all
// derivation and text to this module.
//
// API:
//   runningInfo(body)   /running JSON to { kind, model, proxy }; null when
//                       unparseable (the caller maps that to idle)
//   httpStatusInfo(status)   an HTTP status to { kind: 'auth' } for
//                       401/403, null for 2xx (the body decides), else
//                       { kind: 'error', status }
//   metricsInfo(text)   metrics text to the counter numbers; null when
//                       unreachable
//   nextStatus(prev, info, nowSec)   the status object, carrying the
//                       activity tracker
//   nextStreamStatus(prev, info, nowSec)   the status for one applied
//                       stream snapshot
//   statusRows(status, name, live)   the render: name row, status row, icon,
//                       unloadable, session rows
//   idleText(lastActive, nowSec)     the "idle (5m)" phrasing
//   touch(status, nowSec)            a copy with a fresh "now", for the
//                       no-network repaint
//   pollIntervalSec(...)             the poll interval decision, as data
//   PollGate              generation tags arbitrating stream and poll writes
//
// The poll result ("info") is one of: { kind: 'unconfigured' },
// { kind: 'bad-url' }, { kind: 'down', url }, { kind: 'auth' },
// { kind: 'error', status }, { kind: 'idle' }, { kind: 'loading', model },
// { kind: 'unloading', model },
// { kind: 'ready', model, proxy, metrics } (metrics null when unreachable).

// The /running response body to { kind, model, proxy }, or null when it does
// not parse. An empty or missing running array is idle; the first entry
// decides loading, unloading or ready. Model and proxy normalise to strings
// so a malformed entry cannot throw further down the poll chain.
export function runningInfo(body) {
    // Guard before parsing: JSON.parse(null) would coerce to the string
    // "null" and parse, which is not a real response body.
    if (typeof body !== 'string')
        return null;
    let data = null;
    try {
        data = JSON.parse(body);
    } catch (e) {
        return null;
    }
    const running = (data && Array.isArray(data.running)) ? data.running : [];
    if (!running.length)
        return { kind: 'idle' };
    const m = running[0] || {};
    const model = typeof m.model === 'string' ? m.model : '';
    if (m.state === 'stopping')
        return { kind: 'unloading', model };
    if (m.state !== 'ready')
        return { kind: 'loading', model };
    const proxy = typeof m.proxy === 'string' ? m.proxy : '';
    return { kind: 'ready', model, proxy };
}

// An HTTP response status to the poll info it dictates: 401 and 403 are
// auth failures; 2xx returns null so the body decides as before; every
// other status is a server error carrying the code.
export function httpStatusInfo(status) {
    if (status === 401 || status === 403)
        return { kind: 'auth' };
    if (status >= 200 && status < 300)
        return null;
    return { kind: 'error', status };
}

// The metrics response body to the counters the rows are built from, or
// null when metrics are unreachable (null in, null out). Missing lines read
// as 0. A metric is a line starting with the metric name, a space, and the
// number.
export function metricsInfo(text) {
    if (text === null || text === undefined)
        return null;
    const grab = name => {
        const mm = String(text).match(new RegExp('^' + name + ' ([0-9.]+)', 'm'));
        return mm ? parseFloat(mm[1]) : 0;
    };
    return {
        processing: grab('llamacpp:requests_processing'),
        deferred: grab('llamacpp:requests_deferred'),
        tokensPredicted: grab('llamacpp:tokens_predicted_total'),
        promptTokens: grab('llamacpp:prompt_tokens_total'),
        // Cumulative seconds spent generating. Advances only while tokens are
        // being predicted, so the ratio of two deltas is the true tok/s even
        // when polls are spaced apart.
        predictedSeconds: grab('llamacpp:tokens_predicted_seconds_total'),
    };
}

// The status object for one poll, given the previous status and the poll
// result. The activity tracker (counter model, last counter total, last
// observed growth) lives on the status object, carried forward through prev.
//
// Gap handling: any poll that cannot attribute activity precisely (down,
// auth failure, no model, loading, ready with metrics unreachable) resets
// the tracker, so counters that grew during the gap are not stamped "last
// activity just now"; the first readable poll after the gap starts fresh.
export function nextStatus(prev, info, nowSec) {
    const p = prev || {};
    const status = {
        kind: info.kind,
        model: info.model !== undefined ? info.model : null,
        url: info.url !== undefined ? info.url : null,
        // the HTTP code for an error status, null for every other kind
        httpStatus: info.kind === 'error' && info.status !== undefined
            ? info.status : null,
        metrics: null,
        busy: false,
        phase: null,
        rate: null,
        rateAt: null,
        // activity tracker, carried forward from prev:
        counterModel: null,
        counter: null,
        lastActive: null,
        now: nowSec,
    };
    if (info.kind !== 'ready')
        return status;
    status.metrics = info.metrics || null;
    if (!status.metrics)
        return status;   // metrics unreachable: tracker reset (the gap case)
    const m = status.metrics;
    status.busy = m.processing > 0 || m.deferred > 0;
    if (status.busy) {
        // A new busy period starts in prefill. The first generation counter
        // increase switches to decode. Never compare across a model change,
        // a counter reset or an unreadable metrics gap.
        const sameRequest = p.kind === 'ready' && p.busy
            && p.model === info.model && p.metrics;
        status.phase = sameRequest ? p.phase
            : m.processing > 0 ? 'prefill' : 'waiting';
        if (sameRequest && m.tokensPredicted < p.metrics.tokensPredicted) {
            // A backend reset under the same model: discard the old rate.
            status.phase = m.processing > 0 ? 'prefill' : 'waiting';
        } else if (sameRequest && m.tokensPredicted > p.metrics.tokensPredicted) {
            status.phase = 'generating';
            const seconds = m.predictedSeconds - p.metrics.predictedSeconds;
            if (seconds > 0 && m.predictedSeconds >= p.metrics.predictedSeconds) {
                status.rate = (m.tokensPredicted - p.metrics.tokensPredicted) / seconds;
                status.rateAt = nowSec;
            }
        } else if (sameRequest && p.phase === 'generating'
                   && p.rateAt !== null && nowSec - p.rateAt < 10) {
            status.rate = p.rate;
            status.rateAt = p.rateAt;
        }
    }
    const activity = m.tokensPredicted + m.promptTokens;
    if (p.counterModel !== info.model
            || (p.counter !== null && p.counter !== undefined
                && activity < p.counter)) {
        // New model (or first readable poll), or a counter regression under
        // the same model: a backend restart resets llama.cpp's cumulative
        // counters, and keeping the old lastActive would age a stale value
        // past a fresh generation. Start the tracker here.
        status.counter = activity;
        status.lastActive = null;
    } else if (p.counter !== null && p.counter !== undefined
               && activity > p.counter) {
        // Same model and the counters grew: activity happened just now.
        status.counter = activity;
        status.lastActive = nowSec;
    } else {
        // Same model, no growth: keep whatever was known.
        status.counter = activity;
        status.lastActive = p.lastActive !== undefined ? p.lastActive : null;
    }
    status.counterModel = info.model;
    return status;
}

// A copy of the status with `now` refreshed and nothing else touched, for
// the repaint timer that ages the "last activity" text between polls.
// Null passes through.
export function touch(status, nowSec) {
    if (!status)
        return status;
    return Object.assign({}, status, { now: nowSec });
}

// The status for one applied stream snapshot. The snapshot carries no
// metrics or proxy: repeating the displayed ready model keeps that
// model's metrics, busy state and tracker, so a repeat cannot blank live
// figures; anything else starts fresh under nextStatus's gap rules.
export function nextStreamStatus(prev, info, nowSec) {
    const p = prev || {};
    if (info.kind === 'ready' && p.kind === 'ready'
            && p.model === info.model)
        return nextStatus(p, {
            kind: 'ready', model: info.model, metrics: p.metrics,
        }, nowSec);
    return nextStatus(p, info, nowSec);
}

// The poll interval for one heartbeat tick: 3 s while busy or unloading,
// a 60 s backstop while the event stream is healthy, 30 s during a fail
// streak, else the configured interval. The unloading poll covers a
// stopped event the stream never delivered.
export function pollIntervalSec(busy, streamOk, failStreak, pollSeconds,
        unloading) {
    if (busy || unloading)
        return 3;
    if (streamOk)
        return 60;
    if (failStreak > 0)
        return 30;
    return pollSeconds;
}

// Generation tags arbitrating stream and poll writes: begin() claims a
// generation for a new poll attempt, invalidate() supersedes every
// in-flight attempt, and current() tells a completing callback whether
// its attempt is still the latest. A superseded attempt's late reply
// never applies, so an older HTTP result cannot overwrite a newer
// snapshot.
export class PollGate {
    constructor() {
        this._gen = 0;
    }

    begin() {
        return ++this._gen;
    }

    invalidate() {
        this._gen++;
    }

    current(gen) {
        return gen === this._gen;
    }
}

// The idle phrasing for a ready server with no work in flight: bare "idle"
// until a minute has passed, then "idle (5m)", "idle (2h)".
export function idleText(lastActive, nowSec) {
    if (lastActive === null || lastActive === undefined)
        return 'idle';
    const s = Math.max(0, Math.round(nowSec - lastActive));
    if (s < 60)
        return 'idle';
    if (s < 3600)
        return `idle (${Math.floor(s / 60)}m)`;
    return `idle (${Math.floor(s / 3600)}h)`;
}

function rows(nameLine, statusLine, icon, unloadable, sessionRows = null) {
    return { nameLine, statusLine, icon, unloadable, sessionRows };
}

// One menu row's text for a single live session: the prefill percentage, or
// the rolling rate once generating. No slot naming: the rows carry the
// numbers, the menu position carries the meaning.
function sessionText(entry) {
    if (entry.phase === 'prefill')
        return typeof entry.progress === 'number'
            ? `pre-filling ${Math.round(entry.progress * 100)}%`
            : 'pre-filling';
    return entry.rate > 0 && Number.isFinite(entry.rate)
        ? `${entry.rate.toFixed(1)} tok/s` : 'generating';
}

// The render: everything the menu shows for one status, plus the icon state
// (idle, down, loading, ready, busy) and whether "Unload model" is enabled.
// live is an array of per-slot live signals ({ model, phase, progress, rate,
// at }); with two or more fresh slots the return carries sessionRows and the
// caller shows one row per session, hiding the status line.
export function statusRows(status, name, live = null) {
    const model = status.model;
    const nameLine = `${name}: ${model || '(no model)'}`;
    switch (status.kind) {
    case 'unconfigured':
        return rows(nameLine, 'not configured', 'idle', false);
    case 'bad-url':
        return rows(nameLine, 'invalid URL', 'down', false);
    case 'down':
        return rows(nameLine, 'down: not answering', 'down', false);
    case 'auth':
        return rows(nameLine, 'auth failed', 'down', false);
    case 'error':
        // A non-2xx /running answer, reported as it is instead of the
        // calm idle a broken server used to render as.
        return rows(nameLine, status.httpStatus
            ? `server error (HTTP ${status.httpStatus})` : 'server error',
            'down', false);
    case 'idle':
        return rows(nameLine, 'idle', 'idle', false);
    case 'loading':
        return rows(nameLine, 'loading', 'loading', false);
    case 'unloading':
        // The five-icon set has no unload state: the transition icon
        // carries the honest row until an authoritative idle arrives.
        return rows(nameLine, 'unloading', 'loading', false);
    case 'ready': {
        if (!status.metrics) {
            return rows(nameLine, 'unknown', 'ready', Boolean(model));
        }
        let statusLine = idleText(status.lastActive, status.now);
        if (status.busy) {
            // Recent log lines give progress and a rolling tok/s immediately.
            // Metrics are the fallback when the log endpoint is unavailable.
            // Live state is per slot (parallel sessions are parallel slots),
            // so live is an array of { model, phase, progress, rate, at }.
            const entries = live || [];
            const fresh = entries.filter(e => e && e.model === model
                && status.now - e.at < 10 && status.now >= e.at);
            if (fresh.length >= 2) {
                // One row per session; the caller hides the status row, whose
                // joined text serves the tooltip only.
                const texts = fresh.map(sessionText);
                return rows(nameLine, texts.join(' + '), 'busy',
                    Boolean(model), texts);
            }
            // Prefill completion is a one-way transition for this slot: its
            // marker must not expire back to prefill if the next decode-speed
            // log line is late.
            const entry = fresh[0] || entries
                .filter(e => e && e.model === model)
                .sort((a, b) => b.at - a.at)[0] || null;
            const phase = entry && entry.phase === 'generating' ? 'generating'
                : fresh.length === 1 ? entry.phase : status.phase;
            const rate = fresh.length === 1 && entry.phase === 'generating'
                && entry.rate > 0 ? entry.rate : status.rate;
            if (phase === 'prefill') {
                statusLine = fresh.length === 1
                    && typeof entry.progress === 'number'
                    ? `pre-filling ${Math.round(entry.progress * 100)}%`
                    : 'pre-filling';
            } else if (phase === 'waiting') {
                statusLine = 'waiting';
            } else {
                statusLine = rate > 0 && Number.isFinite(rate)
                    ? `generating ${rate.toFixed(1)} tok/s` : 'generating';
            }
        }
        return rows(nameLine, statusLine, status.busy ? 'busy' : 'ready',
            Boolean(model));
    }
    default:
        // Unreachable with the kinds this module produces. Treat an unknown
        // kind as down rather than throwing, so a future kind cannot kill
        // the poll chain.
        return rows(nameLine, 'down: not answering', 'down', false);
    }
}
