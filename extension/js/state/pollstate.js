// Poll-state derivation: plain data in, plain data out, no shell imports,
// so the gjs harness can load this module. The IO lives in js/io/.
// The poll result ("info") is one of: { kind: 'unconfigured' },
// { kind: 'bad-url' }, { kind: 'down', url }, { kind: 'auth' },
// { kind: 'error', status }, { kind: 'idle' }, or { kind: 'models',
// models }, one sorted entry per running model.
//
// User-facing strings take the translation function as a parameter,
// defaulting to the identity: the gjs harness cannot load the Shell's
// gettext module, and untranslated output is byte-identical either way.
import { fmt } from './fmt.js';

// The /running body to { kind: 'idle' } or { kind: 'models', models }, or
// null when it does not parse. Every running entry is kept and sorted by id,
// so a ready model cannot hide another; fields normalise to strings so a
// malformed entry cannot throw.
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
    const models = [];
    for (const entry of running) {
        const m = entry || {};
        const model = typeof m.model === 'string' ? m.model : '';
        const kind = m.state === 'stopping' ? 'unloading'
            : m.state === 'ready' ? 'ready' : 'loading';
        const proxy = typeof m.proxy === 'string' ? m.proxy : '';
        models.push({ model, kind, proxy });
    }
    models.sort(byModelId);
    return { kind: 'models', models };
}

// An HTTP response status to the poll info it dictates: 401 and 403 are
// auth failures; 2xx returns null so the body decides; every other
// status is a server error carrying the code.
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

// One running model's status entry. `pm` is the previous entry for the same
// model id (null when new); its activity tracker carries through. Only a
// still-ready model with readable metrics keeps busy, phase, rate and the
// tracker; anything else starts fresh, so a gap cannot stamp stale activity.
function nextModelStatus(pm, entry, nowSec) {
    const m = {
        model: entry.model,
        kind: entry.kind,
        proxy: entry.proxy !== undefined ? entry.proxy : '',
        metrics: null,
        busy: false,
        phase: null,
        rate: null,
        rateAt: null,
        counter: null,
        lastActive: null,
    };
    if (entry.kind !== 'ready')
        return m;
    m.metrics = entry.metrics || null;
    if (!m.metrics)
        return m;   // metrics unreachable: tracker reset (the gap case)
    const met = m.metrics;
    m.busy = met.processing > 0 || met.deferred > 0;
    if (m.busy) {
        // A new busy period starts in prefill. The first generation counter
        // increase switches to decode. Never compare across a model change,
        // a counter reset or an unreadable metrics gap.
        const sameRequest = pm && pm.kind === 'ready' && pm.busy && pm.metrics;
        m.phase = sameRequest ? pm.phase
            : met.processing > 0 ? 'prefill' : 'waiting';
        if (sameRequest && met.tokensPredicted < pm.metrics.tokensPredicted) {
            // A backend reset under the same model: discard the old rate.
            m.phase = met.processing > 0 ? 'prefill' : 'waiting';
        } else if (sameRequest && met.tokensPredicted > pm.metrics.tokensPredicted) {
            m.phase = 'generating';
            const seconds = met.predictedSeconds - pm.metrics.predictedSeconds;
            if (seconds > 0 && met.predictedSeconds >= pm.metrics.predictedSeconds) {
                m.rate = (met.tokensPredicted - pm.metrics.tokensPredicted) / seconds;
                m.rateAt = nowSec;
            }
        } else if (sameRequest && pm.phase === 'generating'
                   && pm.rateAt !== null && nowSec - pm.rateAt < 10) {
            m.rate = pm.rate;
            m.rateAt = pm.rateAt;
        }
    }
    const activity = met.tokensPredicted + met.promptTokens;
    if (!pm || (pm.counter !== null && pm.counter !== undefined
            && activity < pm.counter)) {
        // First poll, or a counter regression (a backend restart resets
        // llama.cpp's counters): start the tracker, never age a stale value.
        m.counter = activity;
        m.lastActive = null;
    } else if (pm.counter !== null && pm.counter !== undefined
               && activity > pm.counter) {
        // Same model and the counters grew: activity happened just now.
        m.counter = activity;
        m.lastActive = nowSec;
    } else {
        // Same model, no growth: keep whatever was known.
        m.counter = activity;
        m.lastActive = pm.lastActive !== undefined ? pm.lastActive : null;
    }
    return m;
}

// The status for one poll, given the previous status and the poll result.
// A 'models' result carries one entry per running model, sorted by model
// id; every other kind carries an empty list.
export function nextStatus(prev, info, nowSec) {
    const p = prev || {};
    const status = {
        kind: info.kind,
        url: info.url !== undefined ? info.url : null,
        // the HTTP code for an error status, null for every other kind
        httpStatus: info.kind === 'error' && info.status !== undefined
            ? info.status : null,
        models: [],
        now: nowSec,
    };
    if (info.kind !== 'models')
        return status;
    const prevModels = Array.isArray(p.models) ? p.models : [];
    status.models = info.models.map(entry => nextModelStatus(
        prevModels.find(x => x && x.model === entry.model) || null,
        entry, nowSec));
    // The menu shows one block per model in model-id order. Both info
    // producers sort already; sorting here keeps the guarantee in the
    // state machine itself.
    status.models.sort(byModelId);
    return status;
}

function byModelId(a, b) {
    return a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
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
// metrics or proxy: a repeat of a still-ready model keeps that model's
// metrics, busy state and tracker, so a repeat cannot blank live figures;
// anything else starts fresh under nextModelStatus's rules.
export function nextStreamStatus(prev, info, nowSec) {
    const p = prev || {};
    if (info.kind !== 'models')
        return nextStatus(p, info, nowSec);
    const prevModels = Array.isArray(p.models) ? p.models : [];
    const models = info.models.map(entry => {
        const pm = prevModels.find(x => x && x.model === entry.model)
            || null;
        if (entry.kind === 'ready' && pm && pm.kind === 'ready')
            return nextModelStatus(pm, {
                model: entry.model, kind: 'ready',
                proxy: pm.proxy, metrics: pm.metrics,
            }, nowSec);
        return nextModelStatus(null, entry, nowSec);
    });
    models.sort(byModelId);
    return {
        kind: 'models',
        url: p.url !== undefined ? p.url : null,
        httpStatus: null,
        models,
        now: nowSec,
    };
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
export function idleText(lastActive, nowSec, _ = (s) => s) {
    if (lastActive === null || lastActive === undefined)
        return _('idle');
    const s = Math.max(0, Math.round(nowSec - lastActive));
    if (s < 60)
        return _('idle');
    if (s < 3600)
        return fmt(_('idle (%dm)'), Math.floor(s / 60));
    return fmt(_('idle (%dh)'), Math.floor(s / 3600));
}

function rows(nameLine, statusLine, icon) {
    return { nameLine, statusLine, icon };
}

// One menu row's text for a single live session: the prefill percentage, or
// the rolling rate once generating. No slot naming: the rows carry the
// numbers, the menu position carries the meaning.
function sessionText(entry, _) {
    if (entry.phase === 'prefill')
        return typeof entry.progress === 'number'
            ? `${_('pre-filling')} ${Math.round(entry.progress * 100)}%`
            : _('pre-filling');
    return entry.rate > 0 && Number.isFinite(entry.rate)
        ? `${entry.rate.toFixed(1)} ${_('tok/s')}` : _('generating');
}

// The busy status line for one ready model, plus per-slot rows when two or
// more fresh slots are live. Recent log lines give progress and rate
// immediately; metrics are the fallback.
function busyRender(m, nowSec, live, _) {
    const entries = live || [];
    const fresh = entries.filter(e => e && e.model === m.model
        && nowSec - e.at < 10 && nowSec >= e.at);
    if (fresh.length >= 2) {
        // One row per session; the renderer shows these and drops the
        // joined status line.
        const texts = fresh.map(e => sessionText(e, _));
        return { statusLine: texts.join(' + '), sessionRows: texts };
    }
    // Prefill completion is a one-way transition for this slot: its
    // marker must not expire back to prefill if the next decode-speed
    // log line is late.
    const entry = fresh[0] || entries
        .filter(e => e && e.model === m.model)
        .sort((a, b) => b.at - a.at)[0] || null;
    const phase = entry && entry.phase === 'generating' ? 'generating'
        : fresh.length === 1 ? entry.phase : m.phase;
    const rate = fresh.length === 1 && entry.phase === 'generating'
        && entry.rate > 0 ? entry.rate : m.rate;
    if (phase === 'prefill')
        return {
            statusLine: fresh.length === 1
                && typeof entry.progress === 'number'
                ? `${_('pre-filling')} ${Math.round(entry.progress * 100)}%`
                : _('pre-filling'),
            sessionRows: null,
        };
    if (phase === 'waiting')
        return { statusLine: _('waiting'), sessionRows: null };
    return {
        statusLine: rate > 0 && Number.isFinite(rate)
            ? `${_('generating')} ${rate.toFixed(1)} ${_('tok/s')}`
            : _('generating'),
        sessionRows: null,
    };
}

// The render for the running models: one block per model, sorted by id,
// the same shape for one or many. Each header reads "Name: model"; the
// block carries its status line and an `unloadable` flag (true only while
// ready). The icon follows the set: busy beats loading beats ready.
function multiModelRows(status, models, name, live, _) {
    const header = m => `${name}: ${m.model || _('(no model)')}`;
    const blocks = models.map(m => {
        if (m.kind === 'loading')
            return { model: m.model, header: header(m),
                statusLine: _('loading'),
                unloadable: false, sessionRows: null };
        if (m.kind === 'unloading')
            return { model: m.model, header: header(m),
                statusLine: _('unloading'),
                unloadable: false, sessionRows: null };
        if (!m.metrics)
            return { model: m.model, header: header(m),
                statusLine: _('unknown'),
                unloadable: Boolean(m.model), sessionRows: null };
        if (m.busy) {
            const r = busyRender(m, status.now, live, _);
            return { model: m.model, header: header(m), statusLine: r.statusLine,
                unloadable: Boolean(m.model), sessionRows: r.sessionRows };
        }
        return { model: m.model, header: header(m),
            statusLine: idleText(m.lastActive, status.now, _),
            unloadable: Boolean(m.model), sessionRows: null };
    });
    let icon = 'ready';
    if (models.some(m => m.kind === 'ready' && m.busy))
        icon = 'busy';
    else if (models.some(m => m.kind !== 'ready'))
        icon = 'loading';
    return { blocks, icon };
}

// The render: everything the menu shows for one status, plus the icon.
// Running models render as { blocks, icon }, one block per model; every
// other kind renders as one row { nameLine, statusLine, icon }.
export function statusRows(status, name, live = null, _ = (s) => s) {
    switch (status.kind) {
    case 'unconfigured':
        return rows(`${name}: ${_('(no model)')}`,
            _('not configured'), 'idle');
    case 'bad-url':
        return rows(`${name}: ${_('(no model)')}`, _('invalid URL'), 'down');
    case 'down':
        return rows(`${name}: ${_('(no model)')}`,
            _('down: not answering'), 'down');
    case 'auth':
        return rows(`${name}: ${_('(no model)')}`, _('auth failed'), 'down');
    case 'error':
        // A non-2xx /running answer, reported as it is: a broken server
        // reads as down, not as calm idle.
        return rows(`${name}: ${_('(no model)')}`, status.httpStatus
            ? fmt(_('server error (HTTP %d)'), status.httpStatus)
            : _('server error'), 'down');
    case 'idle':
        return rows(`${name}: ${_('(no model)')}`, _('idle'), 'idle');
    case 'models': {
        const models = status.models || [];
        if (!models.length)
            return rows(`${name}: ${_('(no model)')}`, _('idle'), 'idle');
        return multiModelRows(status, models, name, live, _);
    }
    default:
        // Unreachable with the kinds this module produces. Treat an unknown
        // kind as down rather than throwing, so a future kind cannot kill
        // the poll chain.
        return rows(`${name}: ${_('(no model)')}`,
            _('down: not answering'), 'down');
    }
}