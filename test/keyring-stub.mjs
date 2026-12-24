// In-memory stand-in for extension/js/io/keyring.js, used by the prefs harness
// (test/prefs-headless.mjs). The prefs API key row reads via getKey and writes
// via setKey; against the real Secret Service a write would touch the live
// keyring, so the harness swaps this in instead. The stub stores keys in a
// map, so a key the harness typed is reported by later getKey calls: that is
// what lets the checks drive the trusted-route gate (its block decision needs
// key presence) without any D-Bus traffic. setKey records the write and calls
// back with ok=true, which is what lets the harness check that a key edit
// bumps the key-generation counter (the prefs -> shell notification channel).
// The real keyring has its own coverage in test/test.mjs.

// Every setKey/clearKey call, for checks that want to see the write log.
export const writes = [];

// The stored map, slot -> key. Test-only; never the live Secret Service.
const store = new Map();

// Test hook: seed or clear stored keys without going through setKey, e.g.
// to set up a "key present" state before the dialog is built.
export function seedKey(slot, key) {
    if (key === null || key === '')
        store.delete(slot);
    else
        store.set(slot, key);
}

export function getKey(slot, cb) {
    const key = store.get(slot);
    cb(key === undefined ? null : key, false);
}

export function setKey(slot, key, cb) {
    writes.push({ slot, key });
    if (key)
        store.set(slot, key);
    else
        store.delete(slot);
    if (cb)
        cb(true);
}

export function clearKey(slot, cb) {
    // The cleared marker tells an explicit clear (a server was deleted)
    // apart from a plain setKey write of an empty key.
    writes.push({ slot, key: '', cleared: true });
    store.delete(slot);
    if (cb)
        cb(true);
}