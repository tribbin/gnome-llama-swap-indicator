// In-memory stand-in for extension/js/keyring.js, used by the prefs harness
// (test/prefs-headless.mjs). The prefs API key row reads via getKey and writes
// via setKey; against the real Secret Service a write would touch the live
// keyring, so the harness swaps this in instead. getKey always reports "no
// key"; setKey records the write and calls back with ok=true, which is what
// lets the harness check that a key edit bumps the key-generation counter
// (the prefs -> shell notification channel) without any D-Bus traffic. The
// real keyring has its own coverage in test/test.mjs.

// Every setKey/clearKey call, for checks that want to see the write log.
export const writes = [];

export function getKey(_slot, cb) {
    cb(null);
}

export function setKey(slot, key, cb) {
    writes.push({ slot, key });
    if (cb)
        cb(true);
}

export function clearKey(slot, cb) {
    // The cleared marker tells an explicit clear (a server was deleted)
    // apart from a plain setKey write of an empty key.
    writes.push({ slot, key: '', cleared: true });
    if (cb)
        cb(true);
}
