// Test harness for streamstate.js, the pure event-stream parsing and
// derivation.
//
// Run with:  timeout 120 gjs -m test/streamstate.mjs
//
// streamstate.js has no shell imports, so this is a plain synchronous
// harness: no sockets, no main loop. The wire fixtures are real /api/events
// frames captured from a llama-swap server. The timeout wrapper in
// tools/run-tests.sh is the hard watchdog,
// as everywhere else (this gjs build has no in-process exit).
import { splitSse, parseEnvelope, modelStatusInfo, modelStatusSignature,
         modelStatusShapeOk, ModelStatusTracker, backoffMs, inflightUpdate }
    from '../extension/js/state/streamstate.js';
import { runningInfo } from '../extension/js/state/pollstate.js';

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

// The modelStatus snapshot array from the v281 probe frame.
function readySnap() {
    return [
        { id: 'qwen4', name: 'reliable: Qwen4', state: 'ready',
          context_length: 262144 },
        { id: 'minicpm5', name: 'sprinter: MiniCPM5', state: 'stopped' },
    ];
}

// Real frame shapes from the v281 probe.
const MODEL_STATUS_ENVELOPE = JSON.stringify({
    type: 'modelStatus',
    data: JSON.stringify(readySnap()),
});
const ENVELOPE_LINE = 'data:' + MODEL_STATUS_ENVELOPE;

async function main() {
    section('splitSse');

    // One complete frame, as captured: event line, data line, blank line.
    let r = splitSse('event:message\ndata:hello\n\n', '');
    check('one complete frame', r.messages.length === 1
        && r.messages[0] === 'hello' && r.leftover === '', r.leftover);

    // Two frames in one chunk.
    r = splitSse('data:a\n\ndata:b\n\n', '');
    check('two frames in one chunk',
        r.messages.length === 2 && r.messages[0] === 'a' && r.messages[1] === 'b');

    // A frame split across two reads: the tail is leftover, then completes.
    r = splitSse('event:message\nda', '');
    check('partial frame is leftover', r.messages.length === 0 && r.leftover === 'event:message\nda',
        r.leftover);
    r = splitSse('ta:hello\n\n', r.leftover);
    check('split frame completes', r.messages.length === 1 && r.messages[0] === 'hello');

    // CRLF framing.
    r = splitSse('event:message\r\ndata:crlf\r\n\r\n', '');
    check('CRLF frame', r.messages.length === 1 && r.messages[0] === 'crlf');

    // Comments are skipped; a comment-only block yields nothing.
    r = splitSse(': keep-alive comment\n\ndata:after\n\n', '');
    check('comment block skipped', r.messages.length === 1 && r.messages[0] === 'after');

    // Several data lines in one block join with a newline (SSE spec).
    r = splitSse('data:one\ndata:two\n\n', '');
    check('multi data lines join', r.messages.length === 1 && r.messages[0] === 'one\ntwo',
        r.messages[0]);

    // llama-swap writes data: with no space after the colon.
    r = splitSse(ENVELOPE_LINE + '\n\n', '');
    check('no space after colon', r.messages.length === 1
        && r.messages[0] === MODEL_STATUS_ENVELOPE);
    // One leading space is framing, not content.
    r = splitSse('data: spaced\n\n', '');
    check('one leading space stripped', r.messages.length === 1 && r.messages[0] === 'spaced');

    // Empty and junk input.
    r = splitSse('', '');
    check('empty input', r.messages.length === 0 && r.leftover === '');
    r = splitSse('no blank line yet', '');
    check('no blank line -> all leftover', r.messages.length === 0
        && r.leftover === 'no blank line yet');

    section('parseEnvelope');

    const env = parseEnvelope(MODEL_STATUS_ENVELOPE);
    check('envelope type', env !== null && env.type === 'modelStatus');
    check('envelope data parsed', env !== null && Array.isArray(env.data)
        && env.data.length === 2 && env.data[0].id === 'qwen4');

    // The activity envelope carries an object, not an array.
    const act = parseEnvelope(JSON.stringify({ type: 'activity', data: '{"id":147}' }));
    check('activity envelope', act !== null && act.type === 'activity'
        && act.data !== null && act.data.id === 147);

    // A data field that is not valid JSON stays a raw string.
    const raw = parseEnvelope(JSON.stringify({ type: 'weird', data: 'plain text' }));
    check('non-JSON data kept raw', raw !== null && raw.data === 'plain text');

    check('garbage -> null', parseEnvelope('not json') === null);
    check('empty -> null', parseEnvelope('') === null);
    check('null -> null', parseEnvelope(null) === null);
    check('envelope without type -> null',
        parseEnvelope(JSON.stringify({ data: 'x' })) === null);
    check('non-object envelope -> null', parseEnvelope('[1,2]') === null);

    section('modelStatusInfo');

    const info = modelStatusInfo(env.data);
    check('ready snapshot', info !== null && info.kind === 'models'
        && info.models.length === 1
        && info.models[0].model === 'qwen4'
        && info.models[0].kind === 'ready',
        JSON.stringify(info));

    const starting = modelStatusInfo([
        { id: 'a', state: 'starting' },
        { id: 'b', state: 'stopped' },
    ]);
    check('starting -> loading', starting.kind === 'models'
        && starting.models[0].kind === 'loading'
        && starting.models[0].model === 'a');

    const stopping = modelStatusInfo([
        { id: 'a', state: 'stopping' },
        { id: 'b', state: 'stopped' },
    ]);
    check('stopping -> unloading', stopping.kind === 'models'
        && stopping.models[0].kind === 'unloading'
        && stopping.models[0].model === 'a');

    // Every active model is kept, sorted by model ID, whatever the wire
    // order: a ready model must not hide a starting or stopping one.
    const firstSorted = modelStatusInfo([
        { id: 'zeta', state: 'ready' },
        { id: 'alpha', state: 'starting' },
    ]);
    check('all active models kept, sorted by ID',
        firstSorted.kind === 'models' && firstSorted.models.length === 2
        && firstSorted.models[0].model === 'alpha'
        && firstSorted.models[0].kind === 'loading'
        && firstSorted.models[1].model === 'zeta'
        && firstSorted.models[1].kind === 'ready',
        JSON.stringify(firstSorted));
    const runningSorted = runningInfo(JSON.stringify({ running: [
        { model: 'alpha', state: 'starting' },
        { model: 'zeta', state: 'ready' },
    ] }));
    check('selection agrees with /running',
        runningSorted !== null && runningSorted.kind === 'models'
        && runningSorted.models.length === 2
        && runningSorted.models[0].model === 'alpha'
        && runningSorted.models[0].kind === 'loading');
    const stoppingFirst = modelStatusInfo([
        { id: 'a', state: 'stopping' },
        { id: 'b', state: 'ready' },
    ]);
    check('a stopping model is not hidden by a ready one',
        stoppingFirst.kind === 'models' && stoppingFirst.models.length === 2
        && stoppingFirst.models[0].model === 'a'
        && stoppingFirst.models[0].kind === 'unloading'
        && stoppingFirst.models[1].model === 'b'
        && stoppingFirst.models[1].kind === 'ready');

    const peers = modelStatusInfo([
        { id: 'a', state: 'ready' },
        { id: 'remote:x', state: '', peerID: 'remote' },
    ]);
    check('peer entries ignored', peers.kind === 'models'
        && peers.models.length === 1 && peers.models[0].model === 'a');

    const stopped = modelStatusInfo([
        { id: 'a', state: 'stopped' },
        { id: 'b', state: 'stopped' },
    ]);
    check('all stopped -> idle', stopped.kind === 'idle');

    check('empty list -> idle', modelStatusInfo([]).kind === 'idle');
    // Malformed data is rejected, not turned into an authoritative idle.
    check('non-array -> null', modelStatusInfo(null) === null
        && modelStatusInfo('junk') === null
        && modelStatusInfo({ operation: 'snapshot' }) === null);
    check('array keeps the poll backstop',
        modelStatusShapeOk([]) === true
        && modelStatusShapeOk(env.data) === true);
    check('non-array drops the poll backstop',
        modelStatusShapeOk(null) === false
        && modelStatusShapeOk('junk') === false
        && modelStatusShapeOk({ models: [] }) === false);
    check('entries without id do not throw',
        modelStatusInfo([null, 42, { state: 'ready' }]).kind === 'models'
        && modelStatusInfo([null, 42, { state: 'ready' }]).models[0].kind
            === 'ready');

    section('modelStatusSignature');

    check('stable across identical snapshots',
        modelStatusSignature(env.data) === modelStatusSignature(env.data));
    check('uptime does not change it',
        modelStatusSignature([{ id: 'a', state: 'ready', uptimeMs: 1 }])
            === modelStatusSignature([{ id: 'a', state: 'ready', uptimeMs: 2 }]));
    check('loading progress does not change it',
        modelStatusSignature([{ id: 'a', state: 'starting', loadingProgress: 0.2 }])
            === modelStatusSignature([{ id: 'a', state: 'starting', loadingProgress: 0.9 }]));
    check('stopping and stopped differ',
        modelStatusSignature([{ id: 'a', state: 'stopping' }])
            !== modelStatusSignature([{ id: 'a', state: 'stopped' }]));
    check('wire order does not matter',
        modelStatusSignature([{ id: 'a', state: 'ready' }, { id: 'b', state: 'stopped' }])
            === modelStatusSignature([{ id: 'b', state: 'stopped' }, { id: 'a', state: 'ready' }]));
    check('peer churn does not change it',
        modelStatusSignature([{ id: 'a', state: 'ready' }])
            === modelStatusSignature([
                { id: 'a', state: 'ready' },
                { id: 'remote:x', state: '', peerID: 'remote' },
            ]));
    check('malformed -> null', modelStatusSignature(null) === null
        && modelStatusSignature('x') === null);

    section('ModelStatusTracker');

    // The stopping and stopped events can arrive under a second apart
    // (0.47 s in a live capture). Both must apply; a kind-and-model
    // signature collapses them into one idle.
    const tracker = new ModelStatusTracker();
    let snap = tracker.accept(readySnap());
    check('ready snapshot applies', snap !== null && snap.kind === 'models'
        && snap.models.length === 1 && snap.models[0].model === 'qwen4'
        && snap.models[0].kind === 'ready');
    snap = tracker.accept([{ id: 'qwen4', state: 'stopping' }]);
    check('stopping applies as unloading', snap !== null
        && snap.kind === 'models' && snap.models[0].kind === 'unloading'
        && snap.models[0].model === 'qwen4');
    snap = tracker.accept([
        { id: 'qwen4', state: 'stopped' },
        { id: 'minicpm5', state: 'stopped' },
    ]);
    check('stopped applies as idle', snap !== null && snap.kind === 'idle');

    // A stopping event can be lost entirely.
    const trackerNoStopping = new ModelStatusTracker();
    trackerNoStopping.accept(readySnap());
    snap = trackerNoStopping.accept([{ id: 'qwen4', state: 'stopped' }]);
    check('stopped without a stopping event applies', snap !== null
        && snap.kind === 'idle');

    // Progress frames repeat the state; they must not re-apply.
    const trackerProgress = new ModelStatusTracker();
    trackerProgress.accept(readySnap());
    snap = trackerProgress.accept([
        { id: 'qwen4', state: 'ready', uptimeMs: 9000 },
        { id: 'minicpm5', state: 'stopped' },
    ]);
    check('repeat ready frame does not re-apply', snap === null);
    snap = trackerProgress.accept([
        { id: 'qwen4', state: 'starting', loadingProgress: 0.4,
          loadingMessage: 'loading weights' },
    ]);
    check('state change after the repeat applies', snap !== null
        && snap.kind === 'models' && snap.models[0].kind === 'loading'
        && snap.models[0].model === 'qwen4');
    snap = trackerProgress.accept([
        { id: 'qwen4', state: 'starting', loadingProgress: 0.8 },
    ]);
    check('loading progress frame does not re-apply', snap === null);

    // A second model unloading while the first stays ready still changes
    // the signature, so the unload is not hidden by the ready model: the
    // applied snapshot carries both models.
    const trackerTwoModels = new ModelStatusTracker();
    snap = trackerTwoModels.accept([
        { id: 'alpha', state: 'ready' },
        { id: 'bravo', state: 'stopping' },
    ]);
    check('second model unloading applies', snap !== null
        && snap.kind === 'models' && snap.models.length === 2
        && snap.models[0].model === 'alpha' && snap.models[0].kind === 'ready'
        && snap.models[1].model === 'bravo'
        && snap.models[1].kind === 'unloading');
    snap = trackerTwoModels.accept([
        { id: 'alpha', state: 'ready' },
        { id: 'bravo', state: 'stopped' },
    ]);
    check('its stopped event applies while the first stays ready',
        snap !== null && snap.kind === 'models'
        && snap.models.length === 1 && snap.models[0].model === 'alpha');

    // Malformed payloads are rejected and leave the tracker usable.
    const trackerMalformed = new ModelStatusTracker();
    check('null payload rejected', trackerMalformed.accept(null) === null);
    check('string payload rejected',
        trackerMalformed.accept('junk') === null);
    check('object payload rejected',
        trackerMalformed.accept({ operation: 'snapshot' }) === null);
    snap = trackerMalformed.accept(readySnap());
    check('valid snapshot applies after rejects', snap !== null
        && snap.kind === 'models');

    // A (re)connect resyncs a fresh snapshot: it applies even when it
    // matches the last applied signature, because a poll may have
    // corrected the display to that state in between.
    const trackerReconnect = new ModelStatusTracker();
    trackerReconnect.accept(readySnap());
    trackerReconnect.reset();
    snap = trackerReconnect.accept(readySnap());
    check('reconnect initial snapshot applies even when unchanged',
        snap !== null && snap.kind === 'models'
        && snap.models[0].model === 'qwen4');

    section('backoffMs');

    check('first retry 1 s', backoffMs(0) === 1000);
    check('doubles', backoffMs(1) === 2000 && backoffMs(2) === 4000);
    check('capped', backoffMs(10) === 15000 && backoffMs(100) === 15000);
    check('negative retries clamp to base', backoffMs(-3) === 1000);

    section('inflight ID set');

    let ids = inflightUpdate(new Set(), { operation: 'snapshot',
        requests: [{ id: 'existing' }] });
    check('snapshot seeds the existing IDs', ids.has('existing'));
    ids = inflightUpdate(ids, { operation: 'upsert',
        request: { id: 'existing', resp_bytes: 4096 } });
    check('upsert of a known ID keeps it', ids.has('existing'));
    ids = inflightUpdate(ids, { operation: 'upsert',
        request: { id: 'new', resp_bytes: 0 } });
    check('upsert of an unseen ID adds it', ids.has('new'));
    ids = inflightUpdate(ids, { operation: 'upsert',
        request: { id: 'new', resp_bytes: 2048 } });
    check('a repeat upsert does not grow the set', ids.size === 2);
    ids = inflightUpdate(ids, { operation: 'remove', id: 'new' });
    check('remove drops the ID', !ids.has('new'));
    ids = inflightUpdate(ids, { operation: 'snapshot', requests: [] });
    check('a snapshot replaces the set', ids.size === 0);
    check('an invalid payload keeps the IDs',
        inflightUpdate(new Set(['existing']), null).has('existing'));

    section('summary');
    print(`  ${passes} passed, ${failures} failed`);
    if (failures > 0)
        throw new Error(`${failures} streamstate check(s) failed`);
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
