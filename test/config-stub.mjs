// In-memory stand-in for extension/js/io/config.js, used by the prefs harness.
// Keeps harness runs from touching the live config: real writes from
// short-lived gjs processes can land late or out of order against persistent
// dconf, and private dconf profiles do not isolate a harness. Reads and
// writes are deep-cloned so in-place entry mutations stay invisible until a
// persist, which the debounce checks rely on. Pure helpers are re-exported
// from the real module; the real store has its own coverage in test/test.mjs.

import { normalizeEntry, displayName, urlParses,
         isPlaintextRemote } from '../extension/js/io/config.js';

function clone(v) {
    return JSON.parse(JSON.stringify(v));
}

let state = {
    servers: [normalizeEntry({
        id: 'harness-1',
        name: 'Harness server',
        url: 'http://harness.invalid:9000/',
    })],
    pollSeconds: 5,
    keyGeneration: 0,
    trustedHosts: [],
    tlsObservations: {},
    reportedProxyHosts: {},
};

// Every writeConfig call, for checks that want to see the write log.
export const writes = [];
// Every bumpKeyGeneration call, for checks that want to see that a key edit
// bumped the counter (the prefs -> shell notification channel).
export const bumps = [];

export function readConfig(_extensionPath) {
    return clone(state);
}

export function writeConfig(_extensionPath, patch) {
    writes.push(clone(patch));
    if ('servers' in patch)
        state.servers = clone(patch.servers);
    if ('pollSeconds' in patch)
        state.pollSeconds = patch.pollSeconds;
    if ('keyGeneration' in patch)
        state.keyGeneration = patch.keyGeneration;
    if ('trustedHosts' in patch)
        state.trustedHosts = clone(patch.trustedHosts);
    if ('tlsObservations' in patch)
        state.tlsObservations = clone(patch.tlsObservations);
    if ('reportedProxyHosts' in patch)
        state.reportedProxyHosts = clone(patch.reportedProxyHosts);
    return clone(state);
}

// The reported-proxy observation cache: the real module reads and writes the
// dconf key; the stub keeps the same map in the store state so the harness
// can seed a recorded proxy host and watch approvals clear it.
export function readReportedProxyHosts(_extensionPath) {
    return clone(state.reportedProxyHosts || {});
}

// The TLS observation cache: the real module reads the dconf key; the stub
// keeps the same map in the store state so the harness can seed observed
// certificate flags and watch the row badge follow.
export function readTlsObservations(_extensionPath) {
    return clone(state.tlsObservations || {});
}

export function writeReportedProxyHosts(_extensionPath, map) {
    writeConfig(_extensionPath, { reportedProxyHosts: map });
}

export function bumpKeyGeneration(_extensionPath) {
    state.keyGeneration = (state.keyGeneration || 0) + 1;
    bumps.push(state.keyGeneration);
}

// onChange listeners. prefs subscribes to react to config changes; the
// harness fires them via simulateExternalChange to model a write from
// another process (the Shell approving a route from the orb menu).
// writeConfig deliberately does not fire them: prefs handles its own
// writes through its normal flow, and firing on every stub write would
// perturb the checks that already exist.
const changeListeners = [];

export function onChange(_extensionPath, cb) {
    changeListeners.push(cb);
    return () => {
        const i = changeListeners.indexOf(cb);
        if (i >= 0)
            changeListeners.splice(i, 1);
    };
}

// Test hook: model a config write from another process. Applies the patch
// and notifies the registered onChange listeners for each changed key with
// the GSettings key name, as a cross-process GSettings change would.
export function simulateExternalChange(extensionPath, patch) {
    writeConfig(extensionPath, patch);
    const gkeyFor = {
        servers: 'servers',
        pollSeconds: 'poll-seconds',
        keyGeneration: 'key-generation',
        trustedHosts: 'trusted-hosts',
        tlsObservations: 'tls-observations',
        reportedProxyHosts: 'reported-proxy-hosts',
    };
    for (const field of Object.keys(patch)) {
        const name = gkeyFor[field];
        if (!name)
            continue;
        const cfg = readConfig(extensionPath);
        for (const cb of changeListeners.slice())
            cb(cfg, name);
    }
}

export { normalizeEntry, displayName, urlParses, isPlaintextRemote };
