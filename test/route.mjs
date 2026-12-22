// Test harness for route.js: the plaintext gate on a real Soup message.
//
// Run with:  timeout 120 gjs -m test/route.mjs
//
// No sockets, no dconf, no main loop. The timeout wrapper in
// tools/run-tests.sh is the hard watchdog, as everywhere else.
import { openRequest } from '../extension/js/route.js';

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

function authOf(msg) {
    return msg.get_request_headers().get_one('Authorization');
}

section('openRequest');
const blocked = openRequest('GET', 'http://evil.example/running', 'secret', []);
check('keyed plaintext to an untrusted host builds nothing',
    blocked.blocked === true && blocked.message === null);

const loop = openRequest('GET', 'http://127.0.0.1:9/running', 'secret', []);
check('loopback plaintext is sent',
    loop.blocked === false && loop.message !== null);
check('the key is attached when the route is allowed',
    authOf(loop.message) === 'Bearer secret', authOf(loop.message));

const keyless = openRequest('GET', 'http://evil.example/status', null, []);
check('keyless plaintext is not blocked',
    keyless.blocked === false && keyless.message !== null);
check('a missing key adds no Authorization header',
    authOf(keyless.message) === null, String(authOf(keyless.message)));

const https = openRequest('GET', 'https://evil.example/running', 'secret', []);
check('HTTPS is not refused by the plaintext gate',
    https.blocked === false && https.message !== null);
check('the key is attached on HTTPS',
    authOf(https.message) === 'Bearer secret');

const bad = openRequest('GET', 'not a url', null, []);
check('an unparseable URL is not a block and not a message',
    bad.blocked === false && bad.message === null);

section('summary');
print(`  ${passes} passed, ${failures} failed`);
if (failures > 0)
    throw new Error(`${failures} route check(s) failed`);
