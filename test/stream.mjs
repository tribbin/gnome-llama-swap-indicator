// Test harness for stream.js: the event-stream buffer cap.
//
// Run with:  timeout 120 gjs -m test/stream.mjs
//
// The read loop is driven through a fake input stream whose read_bytes_async
// completes synchronously (empty data is EOF), so the cap behaviour is
// exercised without sockets. The external timeout in tools/run-tests.sh is
// the hard watchdog, as everywhere else (this gjs build has no in-process
// exit).
import { EventStream } from '../extension/js/stream.js';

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

// stream.js reports the cap discard through the shell's global log(); the
// harness collects those lines so the count can be asserted. gjs provides a
// default log, so this replaces it for the run.
const logLines = [];
globalThis.log = (...args) => { logLines.push(args.join(' ')); };

const CAP = 65536;    // the cap stream.js enforces
const CHUNK = 16384;  // the read size stream.js uses

function filler(n) {
    // 'a' bytes, no newlines: nothing can complete a block
    const b = new Uint8Array(n);
    b.fill(0x61);
    return b;
}

function makeFakeStream() {
    // A fake input stream for EventStream._read: each read_bytes_async
    // completes synchronously with the next queued chunk; an empty queue is
    // EOF, which pauses the loop so the test drives it chunk by chunk.
    const queue = [];
    const stream = {
        read_bytes_async(count, priority, cancellable, cb) {
            const data = queue.length ? queue.shift() : new Uint8Array(0);
            cb(stream, { _data: data });
        },
        read_bytes_finish(result) {
            const data = (result && result._data) || new Uint8Array(0);
            return { get_data: () => data };
        },
    };
    return { stream, queue };
}

function newStream(onEvent) {
    return new EventStream('http://127.0.0.1:1', {
        getKey: cb => cb(null),
        addTimeout: () => 0,
        onEvent,
    });
}

async function main() {
    section('event-stream buffer cap');

    const { stream: fake, queue } = makeFakeStream();
    const es = newStream();

    // Four 16 KiB chunks fill the buffer to exactly the cap: at-cap is not
    // over-cap, so nothing is dropped and nothing is logged.
    for (let i = 1; i <= 4; i++) {
        queue.push(filler(CHUNK));
        es._read(fake);
        check(`chunk ${i}: buffer holds exactly ${i * CHUNK} bytes`,
            es._buf.length === i * CHUNK, `got ${es._buf.length}`);
    }
    check('nothing dropped and nothing logged at the cap',
        logLines.length === 0, `log lines: ${logLines.length}`);

    // A fifth chunk passes the cap: the unterminated tail is dropped and the
    // discard logged exactly once.
    queue.push(filler(CHUNK));
    es._read(fake);
    check('over-cap chunk drops the unterminated tail',
        es._buf.length === 0, `got ${es._buf.length}`);
    check('the discard is logged exactly once',
        logLines.length === 1, `log lines: ${logLines.length}`);
    check('the log line names the stream',
        logLines[0] && logLines[0].includes('over 64 KiB'),
        logLines[0] || '(none)');

    // A valid block after the discard still dispatches: the connection stays
    // open and well-formed data is never lost.
    const events = [];
    const es2 = newStream((type, data) => events.push(type));
    const f2 = makeFakeStream();
    f2.queue.push(filler(CHUNK), filler(CHUNK), filler(CHUNK), filler(CHUNK),
        filler(CHUNK));
    es2._read(f2.stream);
    check('the prelude discarded without dispatching', events.length === 0,
        `events: ${events.length}`);
    f2.queue.push(new TextEncoder()
        .encode('data:{"type":"activity","data":{}}\n\n'));
    es2._read(f2.stream);
    check('a valid block after the discard still dispatches',
        events.length === 1 && events[0] === 'activity',
        JSON.stringify(events));

    // A 640 KiB burst: the buffer never grows past the cap and the log stays
    // at one line per stream instance.
    logLines.length = 0;
    const burst = newStream();
    const f3 = makeFakeStream();
    let maxBuf = 0;
    for (let i = 0; i < 40; i++) {   // 40 x 16 KiB = 640 KiB
        f3.queue.push(filler(CHUNK));
        burst._read(f3.stream);
        maxBuf = Math.max(maxBuf, burst._buf.length);
    }
    check('640 KiB burst never grows past the cap',
        maxBuf <= CAP, `max buffer ${maxBuf}`);
    check('the burst logs once', logLines.length === 1,
        `log lines: ${logLines.length}`);

    section('summary');
    print(`  ${passes} passed, ${failures} failed`);
    if (failures > 0)
        throw new Error(`${failures} stream check(s) failed`);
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