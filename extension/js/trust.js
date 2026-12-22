// Pure trusted-route decisions for the llama-swap indicator: plain data in,
// plain data out, no shell imports, so the gjs harness exercises it directly
// (the pollstate.js / streamstate.js pattern). extension.js and prefs.js keep
// a single import source for the host parse and the approval copy via this
// module.
//
// API:
//   hostFromUrl(url)            the normalised host of an http(s) URL, or
//                               null when the URL does not parse as one
//   isLoopbackHost(host)        localhost, *.localhost, 127.0.0.0/8, ::1
//   isTrusted(host, list)       case-insensitive membership in the trusted
//                               host list
//   blockDecision(url, hasKey, trustedList)
//                               { blocked, warning } for one route; see the
//                               function for the rule
//   trustDialogCopy(host, routeLine)
//                               the approval dialog's heading, body and
//                               confirm label, shared by the Shell menu
//                               dialog and the prefs dialogs
//   isHttpsUrl(url)             whether the URL's scheme is https
//   tlsCertReason(errors)       GTlsCertificateFlags to the certificate
//                               problem's reason and badge text
//   tlsTrustDialogCopy(host, routeLine, cert, reason)
//                               the certificate approval dialog's copy

// The scheme and authority of an http(s) URL, or null. Hand-parsed: this GJS
// build exposes no URL class and no Soup.URI. Case-insensitive scheme.
function parseHttpUrl(url) {
    if (typeof url !== 'string')
        return null;
    const m = /^(https?):\/\/([^/?#]*)/i.exec(url);
    if (!m)
        return null;
    return { scheme: m[1].toLowerCase(), authority: m[2] };
}

// The host part of an authority: strip userinfo (the host is what follows the
// last @, same as browser URL parsers), then the port. An IPv6 literal is
// bracketed, so a plain colon split would cut the address apart. Lowercased.
function authorityToHost(authority) {
    let auth = authority;
    const at = auth.lastIndexOf('@');
    if (at >= 0)
        auth = auth.slice(at + 1);
    let host;
    if (auth.startsWith('[')) {
        const end = auth.indexOf(']');
        host = (end < 0) ? auth : auth.slice(1, end);
    } else {
        const colon = auth.lastIndexOf(':');
        host = (colon < 0) ? auth : auth.slice(0, colon);
    }
    return host.toLowerCase();
}

// The normalised host of an http(s) URL, or null when the URL does not parse
// as http(s). No port, no userinfo, lowercased; the trusted list stores and
// compares exactly this shape.
export function hostFromUrl(url) {
    const parsed = parseHttpUrl(url);
    return parsed ? authorityToHost(parsed.authority) : null;
}

// Whether a host is the local machine. Everything else classifies as remote:
// 0.0.0.0, a trailing-dot "localhost.", an IPv4-mapped ::ffff:127.0.0.1 and
// an empty host all stay remote on purpose (more warning, never less).
export function isLoopbackHost(host) {
    if (typeof host !== 'string' || host === '')
        return false;
    const h = host.toLowerCase();
    if (h === 'localhost' || h.endsWith('.localhost'))
        return true;
    if (h === '::1')
        return true;
    const parts = h.split('.');
    return parts.length === 4 && parts[0] === '127'
        && parts.slice(1).every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

// Case-insensitive membership in the trusted host list. The list is a
// GSettings string array; tolerate a malformed one by reading it as empty.
export function isTrusted(host, trustedList) {
    if (typeof host !== 'string')
        return false;
    if (!Array.isArray(trustedList))
        return false;
    const h = host.toLowerCase();
    return trustedList.some(t => typeof t === 'string' && t.toLowerCase() === h);
}

// The block decision for one route, the single source for the shell gate and
// the prefs row state:
//
// - warning: plaintext HTTP to a non-loopback host. Drives the yellow
//   "Unencrypted" badge; keyless routes stay allowed with it.
// - blocked: warning AND the route would carry an API key AND the host is
//   not on the trusted list. Blocked means zero traffic to that host until
//   the user approves it. HTTPS and loopback are never blocked, never warned
//   and never listed.
//
// hasKey is the resolved key presence (the caller gets it from the keyring
// read); a falsy value reads as keyless, which is never blocked.
export function blockDecision(url, hasKey, trustedList) {
    const parsed = parseHttpUrl(url);
    if (!parsed || parsed.scheme !== 'http')
        return { blocked: false, warning: false };
    const host = authorityToHost(parsed.authority);
    if (isLoopbackHost(host))
        return { blocked: false, warning: false };
    return {
        blocked: Boolean(hasKey) && !isTrusted(host, trustedList),
        warning: true,
    };
}

// The approval dialog's copy, one source for the Shell menu dialog and the
// prefs dialogs so the risk statement cannot drift between them. The focus
// is what the key itself leaks: whoever holds it can use the AI server under
// the user's name. routeLine names the route being approved (the server URL,
// or the proxy report) and varies per caller.
export function trustDialogCopy(host, routeLine) {
    return {
        heading: `Trust the route to ${host}?`,
        body: `${routeLine}\n\n`
            + 'Plain HTTP sends your API key unencrypted: anyone on the '
            + 'route can take the key and use the AI server under your '
            + 'name.\n\n'
            + 'Only approve routes you control or trust, such as a LAN or '
            + 'VPN.',
        confirm: `I trust this route to ${host}`,
    };
}

// Whether a URL's scheme is https. The certificate gate only applies to
// https; plain http is the plaintext gate's territory.
export function isHttpsUrl(url) {
    const parsed = parseHttpUrl(url);
    return Boolean(parsed) && parsed.scheme === 'https';
}

// GTlsCertificateFlags bit values (Gio.TlsCertificateFlags). The constants
// are spelled out so the harness can pin the mapping without a Gio import.
const TLS_UNKNOWN_CA = 1;
const TLS_BAD_IDENTITY = 2;
const TLS_NOT_ACTIVATED = 4;
const TLS_EXPIRED = 8;
const TLS_REVOKED = 16;
const TLS_INSECURE = 32;

// ownCa is an unknown or self-signed CA and nothing else: approval means
// that case, so it has no badge. Several flags report the first specific
// problem, which outranks UNKNOWN_CA.
export function tlsCertReason(errors) {
    if (typeof errors !== 'number' || errors === 0)
        return { verified: true, ownCa: false, reason: null, badge: null };
    if (errors === TLS_UNKNOWN_CA)
        return { verified: false, ownCa: true, reason: 'unknown CA',
                 badge: null };
    const problems = [
        [TLS_EXPIRED, 'expired', 'Certificate expired'],
        [TLS_BAD_IDENTITY, 'hostname mismatch', 'Hostname mismatch'],
        [TLS_NOT_ACTIVATED, 'not yet valid', 'Certificate not yet valid'],
        [TLS_REVOKED, 'revoked', 'Certificate revoked'],
        [TLS_INSECURE, 'insecure', 'Insecure certificate'],
    ];
    for (const [bit, reason, badge] of problems) {
        if (errors & bit)
            return { verified: false, ownCa: false, reason, badge };
    }
    // GENERIC_ERROR or a flag this build does not know: still a problem
    // worth naming, just not one with a precise phrase.
    return { verified: false, ownCa: false, reason: 'unknown error',
             badge: 'Certificate problem' };
}

// The reason phrases tlsCertReason produces, mapped to the clause the
// approval dialog leads with. The unknown-CA case keeps the homelab
// framing; the others name the actual problem, which the menu row and
// the record already show.
const TLS_REASON_CLAUSES = {
    'unknown CA': 'it is self-signed or issued by a private CA, like a '
        + 'Tailscale or homelab setup',
    expired: 'it has expired',
    'hostname mismatch': 'its hostname does not match the certificate',
    'not yet valid': 'it is not yet valid',
    revoked: 'it has been revoked',
    insecure: 'the system flags it as insecure',
    'unknown error': 'the system does not say why',
};

// reason selects the opening clause. Unknown CA keeps the homelab framing;
// every other reason names the actual problem. The body also says approval
// allows plain HTTP, because both gates share one list.
export function tlsTrustDialogCopy(host, routeLine, cert, reason) {
    const c = cert || {};
    const details = [];
    if (c.subject)
        details.push(`Certificate: ${c.subject}`);
    if (c.issuer)
        details.push(`Issued by: ${c.issuer}`);
    if (c.notAfter)
        details.push(`Valid until: ${c.notAfter}`);
    const detailBlock = details.length ? `\n${details.join('\n')}\n` : '';
    const clause = TLS_REASON_CLAUSES[reason] || 'the system does not say why';
    return {
        heading: `Trust the certificate for ${host}?`,
        body: `${routeLine}\n${detailBlock}\n`
            + `The system trust store does not verify this certificate: `
            + `${clause}. The connection stays encrypted, but anyone on `
            + 'the route could impersonate the server and read or alter '
            + 'your traffic, including your API key.\n\n'
            + 'Approving trusts whatever certificate this host presents, '
            + 'until you forget it, and also allows plain-HTTP routes to '
            + 'this host: both gates share one trusted list. Only approve '
            + 'hosts you control or trust, such as a LAN, VPN or '
            + 'Tailscale network.',
        confirm: `I trust this host's certificate`,
    };
}