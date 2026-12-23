// Outbound requests for one llama-swap route. Every Soup message the
// indicator sends is built here, so a caller cannot attach the API key
// and forget the certificate gate. The decisions stay in trust.js.

import Soup from 'gi://Soup';
import { blockDecision, hostFromUrl, isHttpsUrl, isTrusted } from '../state/trust.js';

// Hosts whose unverified certificate this process accepted. glib-networking
// keeps the session ticket after the Soup session is gone, so a later
// Forget resumes and never asks accept-certificate. The set lives here
// because it has to outlive a panel rebuild and a disable/enable.
const acceptedUnverified = new Set();

// This GJS build exposes no SoupURI.host. A redirected message reports the
// target here, which is the host libsoup is handshaking with. A host we
// cannot read must not be treated as approved.
export function messageHost(msg) {
    try {
        const uri = msg.get_uri();
        if (!uri)
            return null;
        const s = uri.to_string();
        return s ? hostFromUrl(s) : null;
    } catch (e) {
        return null;
    }
}

// Gio certificate properties can throw. A bad field must not break the
// record or the dialog.
function certField(cert, prop) {
    try {
        const v = cert ? cert[prop] : null;
        return typeof v === 'string' && v ? v : null;
    } catch (e) {
        return null;
    }
}

// not_valid_after can throw, same as the other certificate fields.
function certExpiry(cert) {
    try {
        const dt = cert ? cert.not_valid_after : null;
        return dt ? dt.format('%Y-%m-%d') : null;
    } catch (e) {
        return null;
    }
}

// The plaintext gate runs before the message exists. The handler decides
// the message's current URI, so a redirect does not inherit the host the
// caller addressed.
export function openRequest(method, url, key, trustedHosts) {
    const host = hostFromUrl(url);
    if (host && isHttpsUrl(url) && !isTrusted(host, trustedHosts)
            && acceptedUnverified.has(host))
        return { blocked: 'resume', message: null };
    if (blockDecision(url, Boolean(key), trustedHosts).blocked)
        return { blocked: true, message: null };
    const msg = Soup.Message.new(method, url);
    if (!msg)
        return { blocked: false, message: null };
    if (key)
        msg.get_request_headers().append('Authorization', 'Bearer ' + key);
    msg.connect('accept-certificate', (m, cert, errors) => {
        const presented = messageHost(m);
        const ok = presented !== null && isTrusted(presented, trustedHosts);
        // The signal only fires for an unverified chain. Accepting it is
        // what lets glib-networking store the ticket.
        if (ok && errors)
            acceptedUnverified.add(presented);
        return ok;
    });
    return { blocked: false, message: msg };
}

// Null when the route never handshook: plain HTTP, or a failure before TLS.
export function tlsPeerState(msg) {
    if (!msg || !msg.tls_peer_certificate)
        return null;
    return {
        errors: msg.tls_peer_certificate_errors,
        cert: msg.tls_peer_certificate,
        host: messageHost(msg),
    };
}

// host is who presented the certificate. A redirect must not be stored as
// the configured server.
export function tlsObservation(flags, cert, host) {
    return {
        flags,
        host: host || null,
        subject: certField(cert, 'subject_name'),
        issuer: certField(cert, 'issuer_name'),
        notAfter: certExpiry(cert),
    };
}

// A redirect target is not a block: approving the configured host would
// not lift it. The caller logs that host and treats the server as down.
export function classifyTlsFailure(tls, configuredUrl, trustedHosts) {
    if (!tls || tls.errors === 0)
        return { kind: 'down' };
    const configured = hostFromUrl(configuredUrl);
    if (tls.host === configured && !isTrusted(configured, trustedHosts))
        return { kind: 'block' };
    if (tls.host !== configured)
        return { kind: 'redirect-reject', host: tls.host };
    return { kind: 'down' };
}
