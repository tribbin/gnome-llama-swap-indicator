// Test harness for observations.js, the route-gate dconf observation
// caches.
//
// Run with:  timeout 120 gjs -m test/observations.mjs
//
// observations.js injects its dconf IO, so this is a plain synchronous
// harness against in-memory maps. The timeout wrapper in
// tools/run-tests.sh is the hard watchdog, as everywhere else (this gjs
// build has no in-process exit).
import { ProxyRecordCache,
         TlsRecordCache } from '../extension/js/io/observations.js';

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

async function main() {
    section('ProxyRecordCache');

    let proxyMap = { s1: 'old-host' };
    let proxyWrites = 0;
    const logged = [];
    const log = msg => logged.push(msg);
    const cache = new ProxyRecordCache(
        () => ({ ...proxyMap }),
        map => { proxyMap = { ...map }; proxyWrites++; },
        's1');

    check('the first sync adopts an existing entry without writing',
        cache.sync('old-host', log) === null && proxyWrites === 0);
    check('a new host sets and logs once',
        cache.sync('new-host', log) === 'set'
        && proxyMap.s1 === 'new-host' && logged.length === 1);
    check('clearing removes the entry',
        cache.sync(null, log) === 'clear' && !('s1' in proxyMap));
    check('a re-recorded host does not log twice',
        cache.sync('new-host', log) === 'set' && logged.length === 1);

    let freshWrites = 0;
    const fresh = new ProxyRecordCache(
        () => ({}), () => { freshWrites++; }, 's1');
    check('clearing with nothing recorded writes nothing',
        fresh.sync(null, log) === null && freshWrites === 0);

    section('TlsRecordCache');

    let tlsMap = {};
    let tlsWrites = 0;
    const tls = new TlsRecordCache(
        () => ({ ...tlsMap }),
        map => { tlsMap = { ...map }; tlsWrites++; },
        's1');

    tls.sync(1, null, 'h1');
    check('the first sync writes the record',
        tlsWrites === 1 && tlsMap.s1 && tlsMap.s1.host === 'h1');
    tls.sync(1, null, 'h1');
    check('an unchanged observation does not write', tlsWrites === 1);
    tls.sync(2, null, 'h1');
    check('changed flags write again', tlsWrites === 2);

    tls.sync(3, null, 'h2');
    const second = new TlsRecordCache(
        () => ({ ...tlsMap }),
        map => { tlsMap = { ...map }; tlsWrites++; },
        's1');
    second.sync(3, null, 'h2');
    check('a second cache adopts the stored record without rewriting',
        tlsWrites === 3);

    section('summary');
    print(`  ${passes} passed, ${failures} failed`);
    if (failures > 0)
        throw new Error(`${failures} observations check(s) failed`);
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
