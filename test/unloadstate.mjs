// Test harness for unloadstate.js, the pending-unload chip state.
//
// Run with:  timeout 120 gjs -m test/unloadstate.mjs
//
// unloadstate.js has no shell imports, so this is a plain synchronous
// harness. The timeout wrapper in tools/run-tests.sh is the hard watchdog,
// as everywhere else (this gjs build has no in-process exit).
import { unloadChip, pruneUnloading } from '../extension/js/state/unloadstate.js';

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
    section('unloadChip');

    const pending = unloadChip('tiny-a', true, true);
    check('a pending mark reads Unloading and is inert',
        pending.label === 'Unloading ...' && pending.active === false,
        JSON.stringify(pending));

    const ready = unloadChip('tiny-z', true, false);
    check('a ready model offers Unload and is active',
        ready.label === 'Unload tiny-z' && ready.active === true,
        JSON.stringify(ready));

    const busy = unloadChip('tiny-a', false, false);
    check('a non-ready model offers Unload but stays inert',
        busy.label === 'Unload tiny-a' && busy.active === false,
        JSON.stringify(busy));

    // The injected translation function is actually used: a marker _ shows
    // up in the chip label.
    const mark = (s) => `[${s}]`;
    const markedChip = unloadChip('tiny-a', true, false, mark);
    check('the marker _ reaches the chip label',
        markedChip.label === '[Unload tiny-a]', markedChip.label);

    section('pruneUnloading');

    const marks = new Set(['tiny-a', 'tiny-z', 'ghost']);
    const kept = pruneUnloading([{ model: 'tiny-a' }, { model: 'tiny-z' }],
        marks);
    check('marks for listed models survive',
        kept.has('tiny-a') && kept.has('tiny-z'));
    check('marks for models that left the list are dropped',
        !kept.has('ghost'));
    check('the input set is not mutated',
        marks.size === 3 && marks.has('ghost'));

    check('an empty pending set stays empty',
        pruneUnloading([{ model: 'tiny-a' }], new Set()).size === 0);
    check('an empty list drops every mark',
        pruneUnloading([], new Set(['tiny-a'])).size === 0);

    section('summary');
    print(`  ${passes} passed, ${failures} failed`);
    if (failures > 0)
        throw new Error(`${failures} unloadstate check(s) failed`);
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