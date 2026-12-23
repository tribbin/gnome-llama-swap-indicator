// Test harness for route.js: the request gate and the handshake verdict.
//
// Run with:  timeout 120 gjs -m test/route.mjs
//
// openRequest builds real Soup messages and the certificate handler is
// invoked through the accept-certificate signal, so this needs gjs. No
// sockets, no dconf, no main loop. The timeout wrapper in tools/run-tests.sh
// is the hard watchdog, as everywhere else.
import Soup from 'gi://Soup';
import { openRequest, tlsPeerState, tlsObservation, classifyTlsFailure,
         messageHost } from '../extension/js/io/route.js';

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

// Run the connected accept-certificate handler against the message's
// current URI. libsoup only emits this for an unverified chain; the
// flags value is otherwise unused by the handler.
function accepts(msg) {
    return msg.emit('accept-certificate', null, 1) === true;
}

function retarget(msg, url) {
    msg.set_uri(Soup.Message.new('GET', url).get_uri());
}

section('messageHost');
const real = Soup.Message.new('GET', 'https://Example.COM:8443/running');
check('a Soup message yields its lowercased host',
    messageHost(real) === 'example.com', messageHost(real));
check('a missing message is not a host', messageHost(null) === null);
check('a URI that throws is not a host',
    messageHost({ get_uri() { throw new Error('gone'); } }) === null);
check('an empty URI string is not a host',
    messageHost({ get_uri() { return { to_string() { return ''; } }; } }) === null);
check('a fake URI is parsed the same way',
    messageHost({
        get_uri() {
            return { to_string() { return 'https://A.Example/x'; } };
        },
    }) === 'a.example');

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

const https = openRequest('GET', 'https://evil.example/running', 'secret',
    ['good.example']);
check('HTTPS is not refused by the plaintext gate',
    https.blocked === false && https.message !== null);
check('an untrusted host rejects its own unverified certificate',
    accepts(https.message) === false);
retarget(https.message, 'https://Good.Example/elsewhere');
check('a redirect to a trusted host is accepted',
    accepts(https.message) === true);
retarget(https.message, 'https://other.example/');
check('a redirect to any other host is rejected',
    accepts(https.message) === false);

const named = openRequest('GET', 'https://good.example/running', null,
    ['good.example']);
check('the addressed host is accepted before any redirect',
    accepts(named.message) === true);
check('a fresh message has no peer certificate',
    tlsPeerState(named.message) === null);
check('a missing message has no peer certificate',
    tlsPeerState(null) === null);

const bad = openRequest('GET', 'not a url', null, []);
check('an unparseable URL is not a block and not a message',
    bad.blocked === false && bad.message === null);

const ticketed = openRequest('GET', 'https://ticket.example/running', null,
    ['ticket.example']);
check('accepting an unverified certificate records the host',
    accepts(ticketed.message) === true);
const resumed = openRequest('GET', 'https://ticket.example/x', 'secret', []);
check('a recorded host is refused once it is no longer trusted',
    resumed.blocked === 'resume' && resumed.message === null);
const otherPort = openRequest('GET', 'https://ticket.example:9443/x', 'secret',
    []);
check('refusal is per host, so another port of the same host is refused too',
    otherPort.blocked === 'resume' && otherPort.message === null);
const clean = openRequest('GET', 'https://clean.example/running', null,
    ['clean.example']);
check('a zero error flag does not record the host',
    clean.message.emit('accept-certificate', null, 0) === true);
const cleanAgain = openRequest('GET', 'https://clean.example/running', null,
    []);
check('an unrecorded host still builds a message',
    cleanAgain.blocked === false && cleanAgain.message !== null);

section('tlsObservation');
const rec = tlsObservation(1, {
    subject_name: 'CN=a',
    issuer_name: 'CN=b',
    not_valid_after: { format: fmt => fmt === '%Y-%m-%d' ? '2030-01-02' : 'no' },
}, 'good.example');
check('the record keeps the presenting host and the certificate fields',
    rec.flags === 1 && rec.host === 'good.example'
        && rec.subject === 'CN=a' && rec.issuer === 'CN=b'
        && rec.notAfter === '2030-01-02',
    JSON.stringify(rec));
const empty = tlsObservation(0, null, '');
check('a missing certificate stores null fields',
    empty.host === null && empty.subject === null
        && empty.issuer === null && empty.notAfter === null,
    JSON.stringify(empty));
const throwing = {};
Object.defineProperty(throwing, 'subject_name', {
    get() { throw new Error('unreadable'); },
});
Object.defineProperty(throwing, 'not_valid_after', {
    get() { throw new Error('unreadable'); },
});
const safe = tlsObservation(8, throwing, 'h');
check('an unreadable certificate becomes null fields',
    safe.subject === null && safe.notAfter === null && safe.issuer === null,
    JSON.stringify(safe));

section('classifyTlsFailure');
const cases = [
    [null, 'https://good.example/', [], 'down', undefined],
    [{ errors: 0, host: 'good.example' }, 'https://good.example/', [],
        'down', undefined],
    [{ errors: 1, host: 'good.example' }, 'https://good.example/running', [],
        'block', undefined],
    [{ errors: 1, host: 'good.example' }, 'https://good.example/',
        ['good.example'], 'down', undefined],
    [{ errors: 8, host: 'other.example' }, 'https://good.example/',
        ['good.example'], 'redirect-reject', 'other.example'],
    [{ errors: 8, host: null }, 'https://good.example/', [],
        'redirect-reject', null],
    [{ errors: 1, host: null }, 'not a url', [], 'block', undefined],
    [{ errors: 2, host: 'good.example' }, 'https://GOOD.EXAMPLE/', [],
        'block', undefined],
];
for (const [tls, url, trusted, kind, host] of cases) {
    const verdict = classifyTlsFailure(tls, url, trusted);
    const hostOk = kind === 'redirect-reject' ? verdict.host === host : true;
    check(`classify(${JSON.stringify(tls)}, ${JSON.stringify(url)})`
            + ` -> ${kind}`,
        verdict.kind === kind && hostOk,
        JSON.stringify(verdict));
}

section('summary');
print(`  ${passes} passed, ${failures} failed`);
if (failures > 0)
    throw new Error(`${failures} route check(s) failed`);
