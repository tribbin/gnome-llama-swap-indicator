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
import { splitSse, parseEnvelope, modelStatusInfo, backoffMs,
         inflightUpdate } from '../extension/js/streamstate.js';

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

// Real frame shapes from the v281 probe.
const MODEL_STATUS_ENVELOPE = JSON.stringify({
    type: 'modelStatus',
    data: JSON.stringify([
        { id: 'qwen4', name: 'reliable: Qwen4', state: 'ready',
          context_length: 262144 },
        { id: 'minicpm5', name: 'sprinter: MiniCPM5', state: 'stopped' },
    ]),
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
    check('ready wins', info.kind === 'ready' && info.model === 'qwen4',
        info.kind + '/' + info.model);

    const starting = modelStatusInfo([
        { id: 'a', state: 'starting' },
        { id: 'b', state: 'stopped' },
    ]);
    check('starting -> loading', starting.kind === 'loading' && starting.model === 'a');

    const stopped = modelStatusInfo([
        { id: 'a', state: 'stopped' },
        { id: 'b', state: 'stopped' },
    ]);
    check('all stopped -> idle', stopped.kind === 'idle');

    check('empty list -> idle', modelStatusInfo([]).kind === 'idle');
    check('non-array -> idle', modelStatusInfo(null).kind === 'idle'
        && modelStatusInfo('junk').kind === 'idle');
    check('entries without id do not throw',
        modelStatusInfo([null, 42, { state: 'ready' }]).kind === 'ready');

    section('backoffMs');

    check('first retry 1 s', backoffMs(0) === 1000);
    check('doubles', backoffMs(1) === 2000 && backoffMs(2) === 4000);
    check('capped', backoffMs(10) === 15000 && backoffMs(100) === 15000);
    check('negative retries clamp to base', backoffMs(-3) === 1000);

    section('inflight IDs and live phase lifetime');

    let active = inflightUpdate(new Set(), { operation: 'snapshot',
        requests: [{ id: 'existing' }] });
    check('snapshot seeds existing IDs without starting a request',
        !active.started && active.ids.has('existing'));
    active = inflightUpdate(active.ids, { operation: 'upsert',
        request: { id: 'existing', resp_bytes: 4096 } });
    check('response-byte upsert does not reset live phase',
        !active.started && active.ids.has('existing'));
    active = inflightUpdate(active.ids, { operation: 'upsert',
        request: { id: 'new', resp_bytes: 0 } });
    check('new request upsert resets live phase once',
        active.started && active.ids.has('new'));
    active = inflightUpdate(active.ids, { operation: 'upsert',
        request: { id: 'new', resp_bytes: 2048 } });
    check('updates to the same request preserve live phase',
        !active.started && active.ids.size === 2);
    active = inflightUpdate(active.ids, { operation: 'remove', id: 'new' });
    check('remove makes ID available for a future request',
        !active.started && !active.ids.has('new'));
    active = inflightUpdate(active.ids, { operation: 'snapshot', requests: [] });
    check('reconnect snapshot replaces old IDs',
        !active.started && active.ids.size === 0);
    check('invalid payload does not clear active IDs',
        inflightUpdate(new Set(['existing']), null).ids.has('existing'));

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
