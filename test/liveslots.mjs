// Test harness for liveslots.js, the live per-slot signal rules.
//
// Run with:  timeout 120 gjs -m test/liveslots.mjs
//
// liveslots.js has no shell imports, so this is a plain synchronous
// harness. The timeout wrapper in tools/run-tests.sh is the hard watchdog,
// as everywhere else (this gjs build has no in-process exit).
import { applySlotSignal, pruneStaleSlots, SLOT_WINDOW_SEC }
    from '../extension/js/state/liveslots.js';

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
    section('start and progress');

    const slots = new Map();
    applySlotSignal(slots, 'tiny-a', { id: 0, start: true }, 100);
    check('a start signal opens a prefill slot',
        slots.get('tiny-a|0').phase === 'prefill'
        && slots.get('tiny-a|0').progress === null);

    applySlotSignal(slots, 'tiny-a',
        { id: 0, phase: 'prefill', progress: 42 }, 101);
    check('a prefill line carries progress',
        slots.get('tiny-a|0').progress === 42);

    applySlotSignal(slots, 'tiny-a',
        { id: 0, phase: 'generating', rate: 12.5 }, 102);
    check('a generating line sets the rate and drops progress',
        slots.get('tiny-a|0').phase === 'generating'
        && slots.get('tiny-a|0').rate === 12.5
        && slots.get('tiny-a|0').progress === null);

    applySlotSignal(slots, 'tiny-a', { id: 0, phase: 'generating' }, 103);
    check('a rate-less generating line carries the previous rate',
        slots.get('tiny-a|0').rate === 12.5);

    section('the no-backwards rule');

    applySlotSignal(slots, 'tiny-a',
        { id: 0, phase: 'prefill', progress: 7 }, 104);
    check('an old prefill line after generating does not move the slot',
        slots.get('tiny-a|0').phase === 'generating'
        && slots.get('tiny-a|0').rate === 12.5);

    section('end and the window');

    applySlotSignal(slots, 'tiny-a', { id: 0, end: true }, 105);
    check('an end signal removes the slot', !slots.has('tiny-a|0'));

    applySlotSignal(slots, 'tiny-b', { id: 0, start: true }, 100);
    applySlotSignal(slots, 'tiny-c', { id: 0, start: true }, 100);
    check('the same slot id under two models stays separate',
        slots.has('tiny-b|0') && slots.has('tiny-c|0'));

    applySlotSignal(slots, 'tiny-b', { id: 1, start: true },
        100 + SLOT_WINDOW_SEC + 1);
    check('slots silent past the window drop out while fresh ones stay',
        !slots.has('tiny-b|0') && !slots.has('tiny-c|0')
        && slots.has('tiny-b|1'));

    section('pruning without a signal');

    const pruned = new Map();
    applySlotSignal(pruned, 'tiny-a', { id: 0, start: true }, 100);
    pruneStaleSlots(pruned, 100 + SLOT_WINDOW_SEC);
    check('a slot at the window edge stays', pruned.has('tiny-a|0'));
    pruneStaleSlots(pruned, 100 + SLOT_WINDOW_SEC + 1);
    check('a slot silent past the window drops without a signal',
        !pruned.has('tiny-a|0'));

    section('summary');
    print(`  ${passes} passed, ${failures} failed`);
    if (failures > 0)
        throw new Error(`${failures} liveslots check(s) failed`);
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
