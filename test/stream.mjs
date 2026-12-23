// Test harness for stream.js and logstream.js: the event-stream buffer cap
// and the bounded session lifetime.
//
// Run with:  timeout 120 gjs -m test/stream.mjs
//
// The cap section drives the read loop through a fake input stream whose
// read_bytes_async completes synchronously (empty data is EOF), so no sockets
// are needed. The session-lifetime section runs a real black-hole Soup.Server
// on a local port. The external timeout in tools/run-tests.sh is the hard
// watchdog, as everywhere else (this gjs build has no in-process exit).
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';
import { EventStream } from '../extension/js/io/stream.js';
import { LogStream } from '../extension/js/io/logstream.js';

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

    section('bounded session lifetime (real sockets)');

    // A Soup.Server whose handler pauses the message and never answers is a
    // black hole: the connection stays open, so only the injected session
    // timeout can end it. Verified on libsoup 3 / gjs 1.82.3: the timeout
    // cancels the whole message pre-response ("Socket I/O timed out").
    let port = 0;
    const accepts = { events: 0, logs: 0 };
    const server = new Soup.Server({});
    server.add_handler('/api/events', (srv, msg) => {
        accepts.events++;
        srv.pause_message(msg);
    });
    server.add_handler('/logs/stream/x', (srv, msg) => {
        accepts.logs++;
        srv.pause_message(msg);
    });
    for (let p = 21950; p <= 21959 && !port; p++) {
        try {
            if (server.listen_all(p, 0))
                port = p;
        } catch (e) {
            // port busy: try the next
        }
    }
    check('a local port is free', port !== 0,
        port ? `bound to ${port}` : '21950-21959 all busy');

    if (port) {
        const base = `http://127.0.0.1:${port}`;
        const addTimeout = (sec, cb) =>
            GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, sec, cb);
        const closes = [];
        const lines = [];
        const es = new EventStream(base, {
            getKey: cb => cb(null),
            addTimeout,
            sessionTimeoutS: 1,
            onClose: err => closes.push(err),
        });
        const ls = new LogStream(`${base}/logs/stream/x?no-history`, {
            getKey: cb => cb(null),
            addTimeout,
            onLine: line => lines.push(line),
            sessionTimeoutS: 1,
        });
        es.start();
        ls.start();
        // Two timeout cycles (1 s timeout + 1 s backoff): after ~4 s both
        // streams must have been force-closed and reconnected at least twice.
        const loop = GLib.MainLoop.new(null, false);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4200, () => {
            es.stop();
            ls.stop();
            loop.quit();
            return false;
        });
        loop.run();

        check('the event stream reconnects (server accepted twice)',
            accepts.events >= 2, `accepts=${accepts.events}`);
        check('the event stream closed at least twice',
            closes.length >= 2, `closes=${closes.length}`);
        const first = closes[0];
        check('the first close carries a timeout error',
            Boolean(first) && /timed out/i.test(first.message || ''),
            first ? first.message : 'null');
        check('the log stream reconnects (server accepted twice)',
            accepts.logs >= 2, `accepts=${accepts.logs}`);
        check('the log stream invents no lines', lines.length === 0,
            `lines=${lines.length}`);
    }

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