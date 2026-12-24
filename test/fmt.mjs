// Test harness for fmt.js, the translation interpolation helper.
//
// Run with:  timeout 120 gjs -m test/fmt.mjs
//
// fmt.js is pure, so this is a plain synchronous harness. The timeout
// wrapper in tools/run-tests.sh is the hard watchdog, as everywhere else.
import { fmt } from '../extension/js/state/fmt.js';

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

// Substitution of the two supported tokens.
check('%s takes the first argument',
    fmt('%s tok/s', '12.5') === '12.5 tok/s');
check('%d takes the first argument',
    fmt('server error (HTTP %d)', 404) === 'server error (HTTP 404)');
check('tokens substitute in order',
    fmt('%s and %s', 'a', 'b') === 'a and b');
check('a template without tokens passes through',
    fmt('idle') === 'idle');

// Values that are not strings still substitute; missing values do not
// throw and read as empty.
check('numbers stringify', fmt('%d', 42) === '42');
check('a missing argument reads as empty',
    fmt('a %s b %s', 'x') === 'a x b ');
check('a null argument reads as empty',
    fmt('[%s]', null) === '[]');

// Only %s and %d are tokens; a bare percent sign is literal text.
check('a bare percent stays literal',
    fmt('100% done, %s left', '2') === '100% done, 2 left');

print(`\n${passes} passed, ${failures} failed`);
if (failures > 0)
    throw new Error(`${failures} fmt check(s) failed`);