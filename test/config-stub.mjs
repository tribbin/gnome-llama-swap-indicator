// In-memory stand-in for extension/js/config.js, used by the prefs harness.
// Keeps harness runs from touching the live config: real writes from
// short-lived gjs processes can land late or out of order against persistent
// dconf, and private dconf profiles do not isolate a harness. Reads and
// writes are deep-cloned so in-place entry mutations stay invisible until a
// persist, which the debounce checks rely on. Pure helpers are re-exported
// from the real module; the real store has its own coverage in test/test.mjs.

import { normalizeEntry, displayName, urlParses,
         isPlaintextRemote } from '../extension/js/config.js';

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
    return clone(state);
}

export function bumpKeyGeneration(_extensionPath) {
    state.keyGeneration = (state.keyGeneration || 0) + 1;
    bumps.push(state.keyGeneration);
}

export function onChange(_extensionPath, _cb) {
    return () => {};
}

export { normalizeEntry, displayName, urlParses, isPlaintextRemote };
