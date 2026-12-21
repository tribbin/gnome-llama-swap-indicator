// Test harness for trust.js, the pure trusted-route decisions.
//
// Run with:  timeout 120 gjs -m test/trust.mjs
//
// trust.js has no shell imports, so this is a plain synchronous harness:
// no dconf, no keyring, no main loop. The timeout wrapper in
// tools/run-tests.sh is the hard watchdog, as everywhere else (this gjs
// build has no in-process exit).
import { hostFromUrl, isLoopbackHost, isTrusted, blockDecision,
         trustDialogCopy } from '../extension/js/trust.js';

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

section('hostFromUrl');
const hostCases = [
    ['http://example.com/', 'example.com'],
    ['http://example.com:8080/p?q=1#f', 'example.com'],
    ['HTTP://EXAMPLE.COM/', 'example.com'],
    ['http://u:p@remote.example.com/', 'remote.example.com'],
    ['http://user@host.example:80/', 'host.example'],
    ['http://127.0.0.1:9000/', '127.0.0.1'],
    ['http://[2001:db8::1]:8080/', '2001:db8::1'],
    ['http://[::1]/', '::1'],
    ['https://example.com/x', 'example.com'],
    ['https://Example.COM:443/', 'example.com'],
    ['not a url', null],
    ['', null],
    [null, null],
    [undefined, null],
    ['ftp://example.com/', null],
    ['http://', ''],
];
for (const [url, want] of hostCases)
    check(`hostFromUrl(${JSON.stringify(url)}) === ${JSON.stringify(want)}`,
        hostFromUrl(url) === want, String(hostFromUrl(url)));

section('isLoopbackHost');
const loopbackCases = [
    ['localhost', true],
    ['LocalHost', true],
    ['sub.localhost', true],
    ['SUB.LOCALHOST', true],
    ['127.0.0.1', true],
    ['127.0.0.5', true],
    ['127.255.255.254', true],
    // Safe-direction edges: remote (more warning, never less).
    ['localhost.', false],
    ['127.256.0.1', false],
    ['127.0.0', false],
    ['128.0.0.1', false],
    ['0.0.0.0', false],
    ['::1', true],
    ['::ffff:127.0.0.1', false],
    ['example.com', false],
    ['', false],
    [null, false],
];
for (const [host, want] of loopbackCases)
    check(`isLoopbackHost(${JSON.stringify(host)}) === ${want}`,
        isLoopbackHost(host) === want);

section('isTrusted');
check('exact match', isTrusted('example.com', ['example.com']) === true);
check('case-insensitive both ways',
    isTrusted('EXAMPLE.com', ['example.COM']) === true);
check('membership among several',
    isTrusted('b.example', ['a.example', 'b.example']) === true);
check('absent host', isTrusted('other.example', ['example.com']) === false);
check('empty list', isTrusted('example.com', []) === false);
check('non-array list', isTrusted('example.com', 'example.com') === false);
check('null list', isTrusted('example.com', null) === false);
check('null host', isTrusted(null, ['example.com']) === false);
check('non-string entries tolerated',
    isTrusted('example.com', [null, 42, 'example.com']) === true);

section('blockDecision truth table');
// blocked only for plaintext HTTP + non-loopback + key present + untrusted;
// warning is the at-a-glance plaintext-remote flag, key or no key.
const REMOTE = 'http://remote.example.com/';
const TRUSTED = ['remote.example.com'];
const decisionCases = [
    // [url, hasKey, trustedList, blocked, warning]
    [REMOTE, true, [], true, true],
    [REMOTE, true, TRUSTED, false, true],
    [REMOTE, false, [], false, true],
    [REMOTE, false, TRUSTED, false, true],
    [REMOTE, null, [], false, true],
    [REMOTE, undefined, [], false, true],
    ['HTTP://REMOTE.EXAMPLE.COM:8080/', true, TRUSTED, false, true],
    ['http://u:p@remote.example.com/x', true, [], true, true],
    ['https://remote.example.com/', true, [], false, false],
    ['https://remote.example.com/', false, [], false, false],
    ['https://remote.example.com/', true, TRUSTED, false, false],
    ['http://127.0.0.1:8080/', true, [], false, false],
    ['http://127.0.0.1:8080/', false, [], false, false],
    ['http://localhost:9000/', true, [], false, false],
    ['http://[::1]:9000/', true, [], false, false],
    ['http://sub.localhost/', true, [], false, false],
    // Fail-closed edges: an empty host is remote, so a keyed route blocks.
    ['http://', true, [], true, true],
    ['http:///path', false, [], false, true],
    // Unparseable or non-http text is neither blocked nor warned.
    ['not a url', true, [], false, false],
    ['', true, [], false, false],
    [null, true, [], false, false],
    ['ftp://remote.example.com/', true, [], false, false],
];
for (const [url, hasKey, list, wantBlocked, wantWarning] of decisionCases) {
    const d = blockDecision(url, hasKey, list);
    check(`blockDecision(${JSON.stringify(url)}, ${String(hasKey)}, `
        + `${JSON.stringify(list)}) -> blocked=${wantBlocked} `
        + `warning=${wantWarning}`,
        d.blocked === wantBlocked && d.warning === wantWarning,
        `got blocked=${d.blocked} warning=${d.warning}`);
}

section('trustDialogCopy');
// The approval copy is shared by the Shell menu dialog and the prefs
// dialogs; pin the anchors the risk statement must keep (what the key
// leaks, and where approval makes sense) without freezing every word.
const copy = trustDialogCopy('gate-test.invalid',
    'Server URL: http://gate-test.invalid:9000');
check('the heading names the host',
    copy.heading === 'Trust the route to gate-test.invalid?',
    copy.heading);
check('the confirm button names the host',
    copy.confirm === 'I trust this route to gate-test.invalid',
    copy.confirm);
check('the body leads with the route line',
    copy.body.startsWith('Server URL: http://gate-test.invalid:9000\n\n'),
    copy.body.split('\n')[0]);
check('the body names the API key as what leaks',
    copy.body.includes('API key'), copy.body);
check('the body says the key can be used under the user\'s name',
    copy.body.includes('under your name'), copy.body);
check('the body points approval at controlled routes',
    copy.body.includes('LAN or VPN'), copy.body);

section('summary');
print(`  ${passes} passed, ${failures} failed`);
if (failures > 0)
    throw new Error(`${failures} trust check(s) failed`);