// Test harness for pollstate.js, the pure poll-state derivation.
//
// Run with:  timeout 120 gjs -m test/pollstate.mjs
//
// pollstate.js has no shell imports, so this is a plain synchronous harness:
// no dconf, no keyring, no main loop. The fixtures are real /running JSON
// shapes and real llama.cpp metrics text. The timeout wrapper in
// tools/run-tests.sh is the hard watchdog, as everywhere else (this gjs
// build has no in-process exit).
import { runningInfo, httpStatusInfo, metricsInfo, nextStatus, statusRows,
         nextStreamStatus, idleText, touch, pollIntervalSec,
         PollGate } from '../extension/js/pollstate.js';
import { logState } from '../extension/js/logstate.js';

let failures = 0;
let passes = 0;

function check(label, cond, extra) {
    if (cond) {
        passes++;
        print(`  ok   ${label}${extra ? ' (' + extra + ')' : ''}`);
    } else {
        failures++;
        print(`  FAIL ${label}${extra ? ' (' + extra + ')' : ''}`);
    }
}

function section(name) {
    print(`\n== ${name} ==`);
}

// Fixtures.
const RUNNING_IDLE = '{"models":{},"running":[]}';
const RUNNING_LOADING = JSON.stringify({
    running: [{ model: 'qwen4', state: 'loading', proxy: 'http://127.0.0.1:8081' }],
});
const RUNNING_READY = JSON.stringify({
    running: [{ model: 'qwen4', state: 'ready', proxy: 'http://127.0.0.1:8081' }],
});
const METRICS_IDLE = [
    'llamacpp:requests_processing 0',
    'llamacpp:requests_deferred 0',
    'llamacpp:tokens_predicted_total 1234',
    'llamacpp:tokens_predicted_seconds_total 12.5',
    'llamacpp:prompt_tokens_total 567',
].join('\n');
const METRICS_BUSY = METRICS_IDLE
    .replace('llamacpp:requests_processing 0', 'llamacpp:requests_processing 2');
const METRICS_DEFERRED = METRICS_IDLE
    .replace('llamacpp:requests_deferred 0', 'llamacpp:requests_deferred 1');
const METRICS_GREW = METRICS_IDLE
    .replace('llamacpp:tokens_predicted_total 1234',
             'llamacpp:tokens_predicted_total 1300')
    .replace('llamacpp:prompt_tokens_total 567',
             'llamacpp:prompt_tokens_total 600');

async function main() {
    section('runningInfo');

    const ri = runningInfo(RUNNING_IDLE);
    check('empty running -> idle', ri !== null && ri.kind === 'idle');
    check('idle carries no model', ri !== null && ri.model === undefined);

    const rj = runningInfo('{}');
    check('no running key -> idle', rj !== null && rj.kind === 'idle');

    const rl = runningInfo(RUNNING_LOADING);
    check('state loading -> loading', rl !== null && rl.kind === 'loading');
    check('loading carries the model', rl !== null && rl.model === 'qwen4');

    const ru = runningInfo(JSON.stringify({ running: [
        { model: 'qwen4', state: 'stopping' },
    ] }));
    check('state stopping -> unloading', ru !== null && ru.kind === 'unloading'
        && ru.model === 'qwen4');

    // The stream snapshot selection must agree with this: /running lists
    // active models sorted by model ID, and the first entry decides.
    const rs = runningInfo(JSON.stringify({ running: [
        { model: 'alpha', state: 'starting' },
        { model: 'zeta', state: 'ready' },
    ] }));
    check('first sorted active entry decides',
        rs !== null && rs.kind === 'loading' && rs.model === 'alpha');

    const rr = runningInfo(RUNNING_READY);
    check('state ready -> ready', rr !== null && rr.kind === 'ready');
    check('ready carries model and proxy',
        rr !== null && rr.model === 'qwen4'
            && rr.proxy === 'http://127.0.0.1:8081');

    check('unparseable body -> null', runningInfo('not json') === null);
    check('empty body -> null', runningInfo('') === null);
    check('null body -> null', runningInfo(null) === null);

    // Malformed entries must not throw; fields normalise to strings.
    const rm = runningInfo('{"running":[{"state":"ready"}]}');
    check('ready without model -> empty string model',
        rm !== null && rm.kind === 'ready' && rm.model === '');
    check('ready without proxy -> empty string proxy',
        rm !== null && rm.proxy === '');
    const rn = runningInfo('{"running":[null]}');
    check('null first entry does not throw',
        rn !== null && rn.kind === 'loading' && rn.model === '');

    section('httpStatusInfo');

    check('200 -> null, the body decides', httpStatusInfo(200) === null);
    check('204 -> null', httpStatusInfo(204) === null);
    const h401 = httpStatusInfo(401);
    check('401 -> auth', h401 !== null && h401.kind === 'auth');
    const h403 = httpStatusInfo(403);
    check('403 -> auth', h403 !== null && h403.kind === 'auth');
    const h404 = httpStatusInfo(404);
    check('404 -> error carrying the status',
        h404 !== null && h404.kind === 'error' && h404.status === 404);
    const h500 = httpStatusInfo(500);
    check('500 -> error carrying the status',
        h500 !== null && h500.kind === 'error' && h500.status === 500);
    const h502 = httpStatusInfo(502);
    check('502 -> error carrying the status',
        h502 !== null && h502.kind === 'error' && h502.status === 502);

    section('metricsInfo');

    const mi = metricsInfo(METRICS_IDLE);
    check('metrics parse', mi !== null
        && mi.processing === 0 && mi.deferred === 0
        && mi.tokensPredicted === 1234 && mi.promptTokens === 567
        && mi.predictedSeconds === 12.5,
        JSON.stringify(mi));
    check('null text -> null', metricsInfo(null) === null);

    const mb = metricsInfo(METRICS_BUSY);
    check('processing parses', mb !== null && mb.processing === 2);
    const md = metricsInfo(METRICS_DEFERRED);
    check('deferred parses', md !== null && md.deferred === 1);

    const me = metricsInfo('unrelated text\nnothing here');
    check('missing lines read as 0', me !== null
        && me.processing === 0 && me.deferred === 0
        && me.tokensPredicted === 0 && me.promptTokens === 0);

    section('nextStatus: tracker transitions');

    const readyInfo = (metricsText, model) => ({
        kind: 'ready',
        model: model || 'qwen4',
        proxy: 'http://127.0.0.1:8081',
        metrics: metricsInfo(metricsText),
    });

    // First readable poll: tracker starts here, no activity claimed.
    let s = nextStatus(null, readyInfo(METRICS_IDLE), 1000);
    check('first ready: kind and model', s.kind === 'ready' && s.model === 'qwen4');
    check('first ready: counter starts at the reading',
        s.counter === 1234 + 567);
    check('first ready: no last activity claimed', s.lastActive === null);
    check('first ready: counter model recorded', s.counterModel === 'qwen4');
    check('first ready: not busy', s.busy === false);
    check('status carries now', s.now === 1000);

    // Same model, counters grew: activity just now.
    s = nextStatus(s, readyInfo(METRICS_GREW), 1060);
    check('growth stamps last active', s.lastActive === 1060);
    check('growth updates the counter', s.counter === 1300 + 600);

    // Same model, no growth: lastActive kept.
    s = nextStatus(s, readyInfo(METRICS_GREW), 1120);
    check('no growth keeps lastActive', s.lastActive === 1060);

    // Same model, counters went down: a backend restart under the same
    // model resets llama.cpp's cumulative counters, so the tracker
    // restarts here like a model change.
    s = nextStatus(s, readyInfo(METRICS_IDLE), 1180);
    check('counter decrease restarts the tracker',
        s.lastActive === null && s.counter === 1234 + 567);
    // Fresh growth after the reset stamps again.
    s = nextStatus(s, readyInfo(METRICS_GREW), 1200);
    check('post-reset growth stamps last active', s.lastActive === 1200);

    // Model change: tracker restarts.
    s = nextStatus(s, readyInfo(METRICS_GREW, 'other'), 1240);
    check('model change restarts the tracker',
        s.lastActive === null && s.counterModel === 'other'
            && s.counter === 1300 + 600);

    // Busy determination.
    s = nextStatus(null, readyInfo(METRICS_BUSY), 1300);
    check('processing > 0 -> busy', s.busy === true);
    s = nextStatus(null, readyInfo(METRICS_DEFERRED), 1300);
    check('deferred > 0 -> busy', s.busy === true);

    section('nextStatus: gap handling');

    // Ready, then metrics unreachable, then metrics back with grown
    // counters: the growth happened across the gap and must NOT be
    // stamped "just now".
    let g = nextStatus(null, readyInfo(METRICS_IDLE), 2000);
    check('gap setup: first poll tracked', g.lastActive === null);
    g = nextStatus(g, {
        kind: 'ready', model: 'qwen4', proxy: 'http://127.0.0.1:8081',
        metrics: null,
    }, 2010);
    check('metrics unreachable resets the tracker',
        g.counterModel === null && g.counter === null && g.lastActive === null);
    g = nextStatus(g, readyInfo(METRICS_GREW), 2020);
    check('post-gap growth is not attributed to now',
        g.lastActive === null, `lastActive=${g.lastActive}`);

    // Ready, then down, then ready with grown counters: same rule.
    g = nextStatus(null, readyInfo(METRICS_IDLE), 3000);
    g = nextStatus(g, { kind: 'down', url: 'http://x:9000' }, 3010);
    check('down resets the tracker',
        g.counterModel === null && g.counter === null && g.lastActive === null);
    g = nextStatus(g, readyInfo(METRICS_GREW), 3020);
    check('post-down growth is not attributed to now',
        g.lastActive === null, `lastActive=${g.lastActive}`);

    // Every non-ready kind resets the tracker.
    for (const info of [
        { kind: 'unconfigured' },
        { kind: 'bad-url' },
        { kind: 'auth' },
        { kind: 'idle' },
        { kind: 'loading', model: 'qwen4' },
    ]) {
        const r = nextStatus({
            kind: 'ready', model: 'qwen4', url: null, metrics: null,
            busy: false, counterModel: 'qwen4', counter: 10, lastActive: 5,
            now: 0,
        }, info, 4000);
        check(`${info.kind} resets the tracker`,
            r.counterModel === null && r.counter === null
                && r.lastActive === null);
    }

    // Down carries the url through for the render.
    const d = nextStatus(null, { kind: 'down', url: 'http://x:9000' }, 5000);
    check('down status carries the url', d.url === 'http://x:9000');

    // An error status carries its HTTP code for the render; every other
    // kind carries null.
    check('error carries the http status',
        nextStatus(null, { kind: 'error', status: 500 }, 6000).httpStatus
            === 500);
    check('auth carries no http status',
        nextStatus(null, { kind: 'auth' }, 6000).httpStatus === null);
    check('error without a status carries null',
        nextStatus(null, { kind: 'error' }, 6000).httpStatus === null);

    section('nextStreamStatus (stream snapshot apply)');

    // A repeat of the displayed ready model keeps its metrics and activity.
    let ss = nextStatus(null, readyInfo(METRICS_IDLE), 1000);
    ss = nextStatus(ss, readyInfo(METRICS_GREW), 1100);
    check('setup: activity stamped', ss.lastActive === 1100);
    const kept = nextStreamStatus(ss, { kind: 'ready', model: 'qwen4' }, 1160);
    check('same ready model keeps metrics',
        kept.metrics !== null && kept.metrics.tokensPredicted === 1300);
    check('same ready model keeps last active', kept.lastActive === 1100);
    check('kept row is the aged idle, not unknown',
        statusRows(kept, 'home').statusLine === 'idle (1m)');

    // Busy figures survive a repeat for the same model.
    const busyS = nextStatus(null, readyInfo(METRICS_BUSY), 1000);
    const genMetrics = METRICS_BUSY
        .replace('llamacpp:tokens_predicted_total 1234',
             'llamacpp:tokens_predicted_total 1304')
        .replace('llamacpp:tokens_predicted_seconds_total 12.5',
             'llamacpp:tokens_predicted_seconds_total 14.5');
    const genS = nextStatus(busyS, readyInfo(genMetrics), 1003);
    const keptBusy = nextStreamStatus(genS,
        { kind: 'ready', model: 'qwen4' }, 1006);
    check('same model repeat keeps busy', keptBusy.busy === true
        && keptBusy.phase === 'generating');
    check('same model repeat keeps the rate', keptBusy.rate === 35);

    // A genuinely new ready model starts fresh: no metrics from the old
    // model carry over, and the tracker restarts.
    const fresh = nextStreamStatus(genS, { kind: 'ready', model: 'other' }, 1006);
    check('new ready model starts without metrics',
        fresh.metrics === null && fresh.model === 'other');
    check('new ready model resets the tracker',
        fresh.counterModel === null && fresh.lastActive === null);
    check('new ready model row is unknown until metrics land',
        statusRows(fresh, 'home').statusLine === 'unknown');

    // Transition kinds replace the displayed state and reset the tracker.
    const unloadingS = nextStreamStatus(genS,
        { kind: 'unloading', model: 'qwen4' }, 1006);
    check('unloading snapshot replaces ready',
        unloadingS.kind === 'unloading' && unloadingS.model === 'qwen4');
    check('unloading resets the tracker',
        unloadingS.counterModel === null && unloadingS.lastActive === null);
    const idleS = nextStreamStatus(unloadingS, { kind: 'idle' }, 1007);
    check('idle snapshot ends the unloading',
        idleS.kind === 'idle' && idleS.model === null);

    // Unknown metrics stay unknown across a repeat.
    const unknownS = nextStatus(null, { kind: 'ready', model: 'qwen4' }, 1000);
    const keptUnknown = nextStreamStatus(unknownS,
        { kind: 'ready', model: 'qwen4' }, 1010);
    check('unknown metrics stay unknown across repeats',
        keptUnknown.metrics === null);

    section('idleText');

    check('null -> idle', idleText(null, 100) === 'idle');
    check('30s -> idle', idleText(100, 130) === 'idle');
    check('59s -> idle', idleText(100, 159) === 'idle');
    check('60s -> idle (1m)', idleText(100, 160) === 'idle (1m)');
    check('3599s -> idle (59m)', idleText(0, 3599) === 'idle (59m)');
    check('3600s -> idle (1h)', idleText(0, 3600) === 'idle (1h)');
    check('2h -> idle (2h)', idleText(0, 7200) === 'idle (2h)');
    check('future timestamp clamps to idle',
        idleText(200, 100) === 'idle');

    section('statusRows');

    const r1 = statusRows(nextStatus(null, { kind: 'unconfigured' }, 0), 'home');
    check('unconfigured rows', r1.nameLine === 'home: (no model)'
        && r1.statusLine === 'not configured'
        && r1.icon === 'idle' && r1.unloadable === false,
        JSON.stringify(r1));

    const r2 = statusRows(nextStatus(null, { kind: 'bad-url' }, 0), 'home');
    check('bad-url rows', r2.nameLine === 'home: (no model)'
        && r2.statusLine === 'invalid URL'
        && r2.icon === 'down' && r2.unloadable === false);

    const r3 = statusRows(nextStatus(null,
        { kind: 'down', url: 'http://x:9000' }, 0), 'home');
    check('down rows', r3.nameLine === 'home: (no model)'
        && r3.statusLine === 'down: not answering'
        && r3.icon === 'down' && r3.unloadable === false);

    const r4 = statusRows(nextStatus(null, { kind: 'auth' }, 0), 'home');
    check('auth rows', r4.nameLine === 'home: (no model)'
        && r4.statusLine === 'auth failed'
        && r4.icon === 'down' && r4.unloadable === false);

    const rErr = statusRows(nextStatus(null,
        { kind: 'error', status: 404 }, 0), 'home');
    check('error rows carry the code', rErr.nameLine === 'home: (no model)'
        && rErr.statusLine === 'server error (HTTP 404)'
        && rErr.icon === 'down' && rErr.unloadable === false,
        rErr.statusLine);
    const rErrBare = statusRows(nextStatus(null, { kind: 'error' }, 0), 'home');
    check('error rows without a code',
        rErrBare.statusLine === 'server error'
        && rErrBare.icon === 'down' && rErrBare.unloadable === false,
        rErrBare.statusLine);

    const r5 = statusRows(nextStatus(null, { kind: 'idle' }, 0), 'home');
    check('idle rows', r5.nameLine === 'home: (no model)'
        && r5.statusLine === 'idle'
        && r5.icon === 'idle' && r5.unloadable === false);

    const r6 = statusRows(nextStatus(null,
        { kind: 'loading', model: 'qwen4' }, 0), 'home');
    check('loading rows', r6.nameLine === 'home: qwen4'
        && r6.statusLine === 'loading'
        && r6.icon === 'loading' && r6.unloadable === false);

    const rUnloading = statusRows(nextStatus(null,
        { kind: 'unloading', model: 'qwen4' }, 0), 'home');
    check('unloading rows', rUnloading.nameLine === 'home: qwen4'
        && rUnloading.statusLine === 'unloading'
        && rUnloading.icon === 'loading' && rUnloading.unloadable === false,
        JSON.stringify(rUnloading));
    const rAfterUnload = statusRows(nextStatus(nextStatus(null,
        { kind: 'unloading', model: 'qwen4' }, 0), { kind: 'idle' }, 1),
        'home');
    check('idle follows unloading', rAfterUnload.nameLine === 'home: (no model)'
        && rAfterUnload.statusLine === 'idle' && rAfterUnload.icon === 'idle');

    const r7 = statusRows(nextStatus(null, {
        kind: 'ready', model: 'qwen4', proxy: 'p', metrics: null,
    }, 0), 'home');
    check('ready without metrics rows',
        r7.nameLine === 'home: qwen4'
            && r7.statusLine === 'unknown'
            && r7.icon === 'ready' && r7.unloadable === true,
        JSON.stringify(r7));

    // Ready, idle, no activity yet.
    const r8 = statusRows(nextStatus(null, readyInfo(METRICS_IDLE), 1000), 'home');
    check('ready idle, no activity', r8.nameLine === 'home: qwen4'
        && r8.statusLine === 'idle'
        && r8.icon === 'ready' && r8.unloadable === true);

    // Ready, idle, activity 1 minute ago: growth stamped at 1100, then a
    // no-growth poll a minute later renders the aged text.
    const st = nextStatus(
        nextStatus(nextStatus(null, readyInfo(METRICS_IDLE), 1000),
            readyInfo(METRICS_GREW), 1100),
        readyInfo(METRICS_GREW), 1160);
    const r9 = statusRows(st, 'home');
    check('ready idle, last activity', r9.statusLine === 'idle (1m)',
        r9.statusLine);

    // Ready and busy.
    const r10 = statusRows(nextStatus(null, readyInfo(METRICS_BUSY), 1000), 'home');
    check('busy rows', r10.statusLine === 'pre-filling'
        && r10.icon === 'busy');

    // Deferred counts as busy (the sessions counts are no longer shown).
    const r11 = statusRows(nextStatus(null, readyInfo(METRICS_DEFERRED), 1000), 'home');
    check('deferred counts as busy',
        r11.statusLine === 'waiting' && r11.icon === 'busy',
        r11.statusLine);

    section('prefill and generation');
    const prefill = nextStatus(null, readyInfo(METRICS_BUSY), 1000);
    check('first busy poll is prefill',
        prefill.phase === 'prefill' &&
        statusRows(prefill, 'home').statusLine === 'pre-filling');
    const generatingMetrics = METRICS_BUSY
        .replace('llamacpp:tokens_predicted_total 1234',
            'llamacpp:tokens_predicted_total 1304')
        .replace('llamacpp:tokens_predicted_seconds_total 12.5',
            'llamacpp:tokens_predicted_seconds_total 14.5');
    const generating = nextStatus(prefill, readyInfo(generatingMetrics), 1003);
    check('decode delta yields tok/s',
        generating.phase === 'generating' && generating.rate === 35 &&
        statusRows(generating, 'home').statusLine === 'generating 35.0 tok/s');
    const noGrowth = nextStatus(generating, readyInfo(generatingMetrics), 1006);
    check('rate held briefly between counter updates',
        statusRows(noGrowth, 'home').statusLine === 'generating 35.0 tok/s');
    const stale = nextStatus(noGrowth, readyInfo(generatingMetrics), 1020);
    check('rate expires when no tokens advance',
        statusRows(stale, 'home').statusLine === 'generating');
    const reset = nextStatus(generating, readyInfo(METRICS_BUSY), 1006);
    check('counter reset does not invent a rate', reset.rate === null);
    const stopped = nextStatus(generating, readyInfo(METRICS_IDLE), 1007);
    check('idle clears generation rate', stopped.phase === null &&
        stopped.rate === null && statusRows(stopped, 'home').statusLine === 'idle');
    check('model change clears rate',
        nextStatus(generating, readyInfo(METRICS_BUSY, 'other'), 1008).rate === null);

    const prefillLine = 'I slot print_timing: id 0 | prompt processing, '
        + 'n_tokens = 140858, progress = 0.67, t = 264.02 s';
    const speedLine = 'I slot print_timing: id 0 | n_gen = 14063, '
        + 'tg = 35.55 t/s, tg_3s = 40.75 t/s';
    check('live log prefill fraction',
        JSON.stringify(logState(prefillLine)) ===
        JSON.stringify({ id: 0, phase: 'prefill', progress: 0.67 }));
    check('live log decode rate',
        JSON.stringify(logState(speedLine)) ===
        JSON.stringify({ id: 0, phase: 'generating', rate: 40.75 }));
    check('100% prefill switches to generating',
        JSON.stringify(logState(prefillLine.replace('0.67', '1.00'))) ===
        JSON.stringify({ id: 0, phase: 'generating', rate: null }));
    check('unrelated log line ignored', logState('error: progress = 0.2') === null);
    check('malformed fraction ignored',
        logState(prefillLine.replace('0.67', '2.0')) === null);
    check('fraction over 1 ignored',
        logState(prefillLine.replace('0.67', '1.2')) === null);
    check('release line ends the slot',
        JSON.stringify(logState('I slot      release: id  0 | task 2759 | '
            + 'stop processing: n_tokens = 52083, truncated = 0')) ===
        JSON.stringify({ id: 0, end: true }));
    check('launch line starts the slot',
        JSON.stringify(logState('I slot launch_slot_: id  1 | task 26500 | '
            + 'processing task, is_child = 0')) ===
        JSON.stringify({ id: 1, start: true }));
    check('prompt eval time is generating without a rate',
        JSON.stringify(logState('I slot print_timing: id  1 | task 26500 | '
            + 'prompt eval time = 1554.21 ms /    37 tokens')) ===
        JSON.stringify({ id: 1, phase: 'generating', rate: null }));
    check('lines without a slot id land in the anonymous bucket',
        JSON.stringify(logState('print_timing: prompt processing, '
            + 'progress = 0.5')) ===
        JSON.stringify({ id: null, phase: 'prefill', progress: 0.5 }));
    check('live prefill percentage takes priority over metrics',
        statusRows(prefill, 'home', [{ model: 'qwen4',
            phase: 'prefill', progress: 0.67, at: 1000 }]).statusLine
            === 'pre-filling 67%');
    check('completed prefill is generating before speed arrives',
        statusRows(prefill, 'home', [{ model: 'qwen4',
            phase: 'generating', rate: null, at: 1000 }]).statusLine
            === 'generating');
    check('completed prefill cannot revert after log freshness expires',
        statusRows(touch(prefill, 1020), 'home', [{ model: 'qwen4',
            phase: 'generating', rate: null, at: 1000 }]).statusLine
            === 'generating');
    check('decode counter supplies speed after prefill completion',
        statusRows(generating, 'home', [{ model: 'qwen4',
            phase: 'generating', rate: null, at: 1003 }]).statusLine
            === 'generating 35.0 tok/s');
    check('live recent tok/s takes priority over metrics',
        statusRows(generating, 'home', [{ model: 'qwen4',
            phase: 'generating', rate: 40.75, at: 1003 }]).statusLine
            === 'generating 40.8 tok/s');
    check('other model log data ignored',
        statusRows(generating, 'home', [{ model: 'other',
            phase: 'prefill', progress: 0.67, at: 1003 }]).statusLine
            === 'generating 35.0 tok/s');
    check('old log data ignored',
        statusRows(stale, 'home', [{ model: 'qwen4',
            phase: 'prefill', progress: 0.67, at: 1003 }]).statusLine
            === 'generating');

    section('parallel sessions (per-slot live state)');

    const twoRates = [
        { model: 'qwen4', phase: 'generating', rate: 41.2, at: 1000 },
        { model: 'qwen4', phase: 'generating', rate: 20.3, at: 1001 },
    ];
    const twoRows = statusRows(generating, 'home', twoRates);
    check('two fresh sessions get one row each',
        JSON.stringify(twoRows.sessionRows) ===
        JSON.stringify(['41.2 tok/s', '20.3 tok/s']),
        JSON.stringify(twoRows.sessionRows));
    check('status line joins them for the tooltip',
        twoRows.statusLine === '41.2 tok/s + 20.3 tok/s', twoRows.statusLine);
    check('icon stays busy with parallel sessions', twoRows.icon === 'busy');
    const mixed = statusRows(generating, 'home', [
        { model: 'qwen4', phase: 'prefill', progress: 0.41, at: 1001 },
        { model: 'qwen4', phase: 'generating', rate: 20.3, at: 1001 },
    ]);
    check('prefill and generating mix per row',
        JSON.stringify(mixed.sessionRows) ===
        JSON.stringify(['pre-filling 41%', '20.3 tok/s']),
        JSON.stringify(mixed.sessionRows));
    const oneFresh = statusRows(generating, 'home', [
        { model: 'qwen4', phase: 'generating', rate: 41.2, at: 1000 },
        { model: 'qwen4', phase: 'generating', rate: 20.3, at: 900 },
    ]);
    check('stale second session falls back to the single row',
        oneFresh.sessionRows === null && oneFresh.statusLine
            === 'generating 41.2 tok/s',
        `${oneFresh.sessionRows} / ${oneFresh.statusLine}`);
    check('single session carries no sessionRows',
        statusRows(generating, 'home', [{ model: 'qwen4',
            phase: 'generating', rate: 40.75, at: 1003 }]).sessionRows === null);

    section('touch (repaint without a poll)');

    const t1 = nextStatus(null, readyInfo(METRICS_GREW), 1000);
    const t2 = touch(t1, 5000);
    check('touch refreshes now', t2.now === 5000 && t1.now === 1000);
    check('touch carries the tracker', t2.counter === t1.counter
        && t2.counterModel === t1.counterModel && t2.lastActive === t1.lastActive);
    check('touch carries the metrics', t2.metrics === t1.metrics);
    check('touch(null) passes through', touch(null, 5) === null);
    // The aged text is what the repaint timer exists for: a status with a
    // stamped lastActive, aged by touch alone, with no new poll.
    const grown = nextStatus(t1, readyInfo(METRICS_GREW
        .replace('llamacpp:tokens_predicted_total 1300',
                 'llamacpp:tokens_predicted_total 1500')), 1001);
    const aged = statusRows(touch(grown, 1061), 'home');
    check('aged status line', aged.statusLine === 'idle (1m)',
        aged.statusLine);

    section('pollIntervalSec (heartbeat interval)');

    check('busy polls at 3 s', pollIntervalSec(true, true, 0, 5) === 3);
    check('busy wins over everything',
        pollIntervalSec(true, false, 9, 5) === 3);
    check('unloading polls at 3 s with a healthy stream',
        pollIntervalSec(false, true, 0, 5, true) === 3);
    check('unloading polls at 3 s without a stream',
        pollIntervalSec(false, false, 0, 5, true) === 3);
    check('healthy stream leaves a 60 s backstop',
        pollIntervalSec(false, true, 0, 5) === 60);
    check('a fail streak backs off to 30 s',
        pollIntervalSec(false, false, 2, 5) === 30);
    check('otherwise the configured interval',
        pollIntervalSec(false, false, 0, 5) === 5);
    check('configured interval is honored',
        pollIntervalSec(false, false, 0, 10) === 10);

    section('PollGate (stream and poll arbitration)');

    const gate = new PollGate();
    const p1 = gate.begin();
    check('first attempt claims a generation', gate.current(p1));
    // A stream snapshot applies while the attempt is in flight: its late
    // reply must not overwrite the newer snapshot.
    gate.invalidate();
    check('in-flight attempt is superseded by the snapshot',
        !gate.current(p1));
    const p2 = gate.begin();
    check('the reconciliation poll applies', gate.current(p2));
    check('the superseded attempt stays superseded', !gate.current(p1));
    // A later successful poll corrects a state the stream never delivered.
    const p3 = gate.begin();
    check('later poll supersedes earlier ones',
        gate.current(p3) && !gate.current(p2));
    gate.invalidate();
    const p4 = gate.begin();
    check('fresh attempt after an idle invalidation',
        gate.current(p4) && !gate.current(p3));

    section('summary');
    print(`  ${passes} passed, ${failures} failed`);
    if (failures > 0)
        throw new Error(`${failures} pollstate check(s) failed`);
}

// Top-level await so a failure becomes a synchronous throw during module
// evaluation, which gjs exits 1 on (same pattern as the other harnesses).
try {
    await main();
} catch (e) {
    print(`FATAL: ${e.message}`);
    if (e.stack)
        print(e.stack);
    throw e;
}
