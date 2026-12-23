// Test harness for metrics.js, the ready-model metrics fetch chain.
//
// Run with:  timeout 120 gjs -m test/metrics.mjs
//
// metrics.js injects its HTTP getter and the staleness check, so this is
// a plain synchronous harness. The timeout wrapper in tools/run-tests.sh
// is the hard watchdog, as everywhere else (this gjs build has no
// in-process exit).
import { fetchModelMetrics } from '../extension/js/io/metrics.js';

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

// A stub getter replaying queued results and recording every fetch.
function stubGet(results, log) {
    return (url, key, cb) => {
        log.push(url);
        const r = results.shift();
        cb(r.err, r.text);
    };
}

const BODY = 'llamacpp:requests_processing 2\n'
    + 'llamacpp:requests_deferred 1';

function run(get, isStale, m, proxyBlocked) {
    let done = 0;
    fetchModelMetrics({
        get,
        isStale,
        serverUrl: 'http://s:8080',
        key: 'k',
        m,
        proxyBlocked,
        onDone: () => { done++; },
    });
    return () => done;
}

async function main() {
    section('the proxy route');

    let log = [];
    let m = { model: 'tiny-a', proxy: 'http://p:9000', metrics: null };
    let done = run(stubGet([{ err: null, text: BODY }], log),
        () => false, m, false);
    check('a good proxy body fills metrics and settles once',
        done() === 1 && m.metrics && m.metrics.processing === 2
        && m.metrics.deferred === 1
        && log.length === 1
        && log[0] === 'http://s:8080/upstream/tiny-a/metrics');

    section('the direct fallback');

    log = [];
    m = { model: 'tiny-a', proxy: 'http://p:9000', metrics: null };
    done = run(stubGet([{ err: new Error('x'), text: null },
                        { err: null, text: BODY }], log),
        () => false, m, false);
    check('a failed proxy route falls back to the direct port',
        done() === 1 && m.metrics && m.metrics.processing === 2
        && log.length === 2
        && log[1] === 'http://p:9000/metrics');

    log = [];
    m = { model: 'tiny-a', proxy: 'http://p:9000', metrics: null };
    done = run(stubGet([{ err: new Error('x'), text: null },
                        { err: new Error('y'), text: null }], log),
        () => false, m, false);
    check('a failed fallback leaves metrics null but still settles',
        done() === 1 && m.metrics === null && log.length === 2);

    section('the blocked proxy');

    log = [];
    m = { model: 'tiny-a', proxy: 'http://p:9000', metrics: null };
    done = run(stubGet([{ err: new Error('x'), text: null }], log),
        () => false, m, true);
    check('a blocked proxy host skips the fallback that would carry the key',
        done() === 1 && m.metrics === null && log.length === 1);

    section('a superseded generation');

    log = [];
    m = { model: 'tiny-a', proxy: 'http://p:9000', metrics: null };
    done = run(stubGet([{ err: null, text: BODY }], log),
        () => true, m, false);
    check('a stale first callback settles nothing',
        done() === 0 && m.metrics === null);

    log = [];
    m = { model: 'tiny-a', proxy: 'http://p:9000', metrics: null };
    let staleAfterFirst = false;
    done = run((url, key, cb) => {
        log.push(url);
        if (log.length === 1) {
            cb(new Error('x'), null);
        } else {
            staleAfterFirst = true;
            cb(null, BODY);
        }
    }, () => staleAfterFirst, m, false);
    check('a stale fallback callback settles nothing',
        done() === 0 && m.metrics === null && log.length === 2);

    section('summary');
    print(`  ${passes} passed, ${failures} failed`);
    if (failures > 0)
        throw new Error(`${failures} metrics check(s) failed`);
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
