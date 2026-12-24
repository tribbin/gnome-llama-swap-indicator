// Test harness for trust.js, the pure trusted-route decisions.
//
// Run with:  timeout 120 gjs -m test/trust.mjs
//
// trust.js has no shell imports, so this is a plain synchronous harness:
// no dconf, no keyring, no main loop. The timeout wrapper in
// tools/run-tests.sh is the hard watchdog, as everywhere else (this gjs
// build has no in-process exit).
import { hostFromUrl, isLoopbackHost, isTrusted, blockDecision,
         trustDialogCopy, isHttpsUrl, tlsCertReason,
         tlsTrustDialogCopy, ownerTrustNote }
    from '../extension/js/state/trust.js';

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
const identity = (s) => s;
const copyNote = trustDialogCopy('gate-test.invalid',
    'Server URL: http://gate-test.invalid:9000', identity,
    ownerTrustNote(identity));
check('the note reaches the body',
    copyNote.body.includes('trusting its owner'), copyNote.body);
check('the note is optional', !copy.body.includes('trusting its owner'),
    copy.body);

// The injected translation function is actually used: a marker _ shows up
// in the copy, so the wrapping cannot silently disappear.
const mark = (s) => `[${s}]`;
const marked = trustDialogCopy('gate-test.invalid',
    'Server URL: http://gate-test.invalid:9000', mark, ownerTrustNote(mark));
check('the marker _ reaches the heading',
    marked.heading === '[Trust the route to gate-test.invalid?]',
    marked.heading);
check('the marker _ reaches the body and the note',
    marked.body.includes('[Plain HTTP sends')
    && marked.body.includes('[Trusting a server also means'),
    marked.body);

section('isHttpsUrl');
const httpsCases = [
    ['https://example.com/', true],
    ['HTTPS://EXAMPLE.COM:443/', true],
    ['https://localhost:8443/x', true],
    ['http://example.com/', false],
    ['http://127.0.0.1:8080/', false],
    ['ftp://example.com/', false],
    ['not a url', false],
    ['', false],
    [null, false],
    [undefined, false],
];
for (const [url, want] of httpsCases)
    check(`isHttpsUrl(${JSON.stringify(url)}) === ${want}`,
        isHttpsUrl(url) === want, String(isHttpsUrl(url)));

section('tlsCertReason');
// The flags-to-reason mapping the block notice, warning badge and dialog
// read. Pin the fixture-verified flag sets and the ownCa endorsement rule:
// an unknown CA alone carries no badge, every other problem does.
const reasonCases = [
    // [errors, verified, ownCa, reason, badge]
    [0, true, false, null, null],
    [1, false, true, 'unknown CA', null],
    [2, false, false, 'hostname mismatch', 'Hostname mismatch'],
    [3, false, false, 'hostname mismatch', 'Hostname mismatch'],
    [4, false, false, 'not yet valid', 'Certificate not yet valid'],
    [5, false, false, 'not yet valid', 'Certificate not yet valid'],
    [8, false, false, 'expired', 'Certificate expired'],
    [9, false, false, 'expired', 'Certificate expired'],
    [16, false, false, 'revoked', 'Certificate revoked'],
    [17, false, false, 'revoked', 'Certificate revoked'],
    [32, false, false, 'insecure', 'Insecure certificate'],
    [64, false, false, 'unknown error', 'Certificate problem'],
    [127, false, false, 'expired', 'Certificate expired'],
    // A flag this build does not know still reads as a problem.
    [128, false, false, 'unknown error', 'Certificate problem'],
    // Non-numeric input reads as verified: no crash, no badge.
    [null, true, false, null, null],
    [undefined, true, false, null, null],
    ['1', true, false, null, null],
];
for (const [errors, vVerified, vOwnCa, vReason, vBadge] of reasonCases) {
    const r = tlsCertReason(errors);
    check(`tlsCertReason(${String(errors)}) -> verified=${vVerified} `
        + `ownCa=${vOwnCa} reason=${JSON.stringify(vReason)} `
        + `badge=${JSON.stringify(vBadge)}`,
        r.verified === vVerified && r.ownCa === vOwnCa
        && r.reason === vReason && r.badge === vBadge,
        JSON.stringify(r));
}

section('tlsTrustDialogCopy');
// The certificate approval copy: anchor the framing the decision rests on
// (unverified does not mean unencrypted, approval endorses the host, the
// key can leak, the shared list covers plain HTTP) and the reason-aware
// lead, without freezing every word.
const tlsCopy = tlsTrustDialogCopy('tls-test.invalid',
    'Server URL: https://tls-test.invalid:8443',
    { subject: 'CN=tls-test.invalid', issuer: 'CN=homelab CA',
      notAfter: '2027-01-01' }, 'unknown CA');
check('the heading names the host',
    tlsCopy.heading === 'Trust the certificate for tls-test.invalid?',
    tlsCopy.heading);
check('the confirm button names the host',
    tlsCopy.confirm === "I trust this host's certificate",
    tlsCopy.confirm);
check('the body leads with the route line',
    tlsCopy.body.startsWith('Server URL: https://tls-test.invalid:8443\n'),
    tlsCopy.body.split('\n')[0]);
check('the body names the certificate, issuer and expiry',
    tlsCopy.body.includes('CN=tls-test.invalid')
    && tlsCopy.body.includes('CN=homelab CA')
    && tlsCopy.body.includes('2027-01-01'), tlsCopy.body);
check('the unknown-CA reason keeps the private-CA framing',
    tlsCopy.body.includes('self-signed or issued by a private CA'),
    tlsCopy.body);
check('the body says the connection stays encrypted',
    tlsCopy.body.includes('stays encrypted'), tlsCopy.body);
check('the body names the API key as what can leak',
    tlsCopy.body.includes('API key'), tlsCopy.body);
check('the body says approval covers whatever the host presents',
    tlsCopy.body.includes('whatever certificate this host presents'),
    tlsCopy.body);
check('the body states the shared-list consequence',
    tlsCopy.body.includes('both gates share one trusted list'),
    tlsCopy.body);
check('the body points approval at controlled hosts',
    tlsCopy.body.includes('LAN, VPN or Tailscale network'), tlsCopy.body);
check('the body carries the owner-trust note',
    tlsCopy.body.includes('trusting its owner'), tlsCopy.body);
const markedTls = tlsTrustDialogCopy('tls-test.invalid',
    'Server URL: https://tls-test.invalid:8443', null, 'expired', mark);
check('the tls copy carries the marker and the clause',
    markedTls.body.includes('[The system trust store')
    && markedTls.body.includes('[it has expired]'), markedTls.body);
// A non-unknown-CA reason must name the actual problem, not the
// private-CA framing.
const tlsCopyExpired = tlsTrustDialogCopy('tls-test.invalid',
    'Server URL: https://tls-test.invalid:8443', null, 'expired');
check('the expired reason names expiry',
    tlsCopyExpired.body.includes('it has expired'), tlsCopyExpired.body);
check('the expired reason drops the private-CA claim',
    !tlsCopyExpired.body.includes('private CA'), tlsCopyExpired.body);
check('the expired copy still states the shared-list consequence',
    tlsCopyExpired.body.includes('both gates share one trusted list'),
    tlsCopyExpired.body);
// Missing certificate fields must not throw or print "null".
const tlsCopySparse = tlsTrustDialogCopy('tls-test.invalid',
    'Server URL: https://tls-test.invalid', {}, 'unknown CA');
check('the sparse copy omits the certificate lines',
    !tlsCopySparse.body.includes('Certificate:')
    && !tlsCopySparse.body.includes('Issued by:')
    && !tlsCopySparse.body.includes('Valid until:'), tlsCopySparse.body);
const tlsCopyNull = tlsTrustDialogCopy('tls-test.invalid',
    'Server URL: https://tls-test.invalid', null, 'unknown CA');
check('a null cert reads as sparse, not a crash',
    tlsCopyNull.body === tlsCopySparse.body, tlsCopyNull.body);

section('summary');
print(`  ${passes} passed, ${failures} failed`);
if (failures > 0)
    throw new Error(`${failures} trust check(s) failed`);