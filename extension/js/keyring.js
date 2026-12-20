// API key store for the llama-swap indicator: the Secret Service (gnome-keyring),
// wrapped in a small async API with an in-memory cache, so the poll loop does
// not hit D-Bus on every fetch.
//
// Single-item design: all servers' keys live in ONE Secret Service item whose
// password is a JSON map { keySlot: key }. Trap: an earlier one-item-per-server
// design with a `slot` attribute collapsed into a single item on GNOME 48 /
// gnome-keyring (attribute matching does not isolate items there), and
// clearing either slot deleted that one item. The single item sidesteps
// attribute matching entirely.
//
// Writes are serialised read-modify-write of the whole map, from the prefs
// process only; the shell only reads. The shell's cache expires after
// CACHE_TTL_MS because prefs writes are invisible to it (a key removed in
// prefs would otherwise keep being used; a 401 or re-enable drops the cache
// immediately). If the Secret Service is unavailable, every operation
// degrades to "no key" rather than throwing, so the indicator keeps working
// unauthenticated.
//
// libsecret async signatures (verified against GLib 2.84 / libsecret):
//   password_store(schema, attributes, collection, label, password,
//                  cancellable, callback)
//   password_lookup(schema, attributes, cancellable, callback)
//   password_clear(schema, attributes, cancellable, callback)
import GLib from 'gi://GLib';
import Secret from 'gi://Secret';

const SCHEMA_NAME = 'io.github.tribbin.llama_swap_indicator';
const LABEL = 'llama-swap indicator API keys';

// The only attribute: ties the item to this extension. The JSON map inside
// the item picks each server's key, so no per-server attribute is needed.
const ATTR_TYPES = new Map([
    ['app', Secret.SchemaAttributeType.STRING],
]);

function attrs() {
    return new Map([['app', 'llama-swap-indicator']]);
}

function schema() {
    return Secret.Schema.new(SCHEMA_NAME, Secret.SchemaFlags.NONE, ATTR_TYPES);
}

// Per-slot in-memory cache so the poll loop does not query D-Bus every few
// seconds. A slot is absent until first read; a cached '' means "loaded, no
// key". Entries expire after the TTL (prefs writes are invisible to this
// cache; see the header note).
export const CACHE_TTL_MS = 5000;
let _cacheTtlMs = CACHE_TTL_MS;
let _cache = new Map();   // slot -> { key: string, at: number }
let _warned = false;

// Test hook: change the TTL so the expiry path runs without a long sleep.
export function setCacheTtlForTest(ms) {
    _cacheTtlMs = ms;
}

// A Secret Service reply that never arrives must not wedge getKey: GDBus
// calls have no default timeout. After the read timeout the lookup gives
// up with an empty map; a late reply is dropped. The next read retries.
export const READ_TIMEOUT_MS = 3000;
let _readTimeoutMs = READ_TIMEOUT_MS;

// Test hooks: shrink the read timeout, and swap the lookup (it drives the
// callback with a map, or never, to simulate a hang).
export function setReadTimeoutForTest(ms) {
    _readTimeoutMs = ms;
}
let _lookup = null;
export function setLookupForTest(fn) {
    _lookup = fn;
}

// Pure freshness check (exported for tests): an entry is fresh when it was
// written within the TTL.
export function cacheFresh(entry, now, ttl) {
    return Boolean(entry) && (now - entry.at) <= ttl;
}

function warnOnce(e) {
    if (_warned)
        return;
    _warned = true;
    logError(e, 'llama-swap-indicator: Secret Service unavailable; '
        + 'running without an API key');
}

// Drop cached key(s) so the next getKey re-reads the Secret Service. Called
// on enable (no argument, all slots) and when the server rejects a key (that
// slot). Module state survives disable/enable, and prefs writes happen in
// another process, so the cache is the only thing that goes stale silently.
export function invalidate(slot) {
    if (slot === undefined)
        _cache = new Map();
    else
        _cache.delete(slot);
}

// Whether a key is currently stored for a slot (best effort, uses the cache if
// loaded). Returns true/false/null where null means "unknown, not loaded or
// stale".
export function hasKey(slot) {
    const e = _cache.get(slot);
    if (!e || !cacheFresh(e, Date.now(), _cacheTtlMs))
        return null;
    return e.key !== '';
}

// Parse the item's password into a plain object. Anything that is not a JSON
// object (no item, unparseable text, an array) reads as an empty map: a
// corrupt item must not wedge the store.
function parseMap(text) {
    if (!text)
        return {};
    try {
        const m = JSON.parse(text);
        return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
    } catch (e) {
        return {};
    }
}

// The stored key for a slot as a string ('' when absent), tolerating a map
// value that is not a string.
function keyOf(map, slot) {
    const v = map[slot];
    return typeof v === 'string' ? v : '';
}

// Read the whole map. cb(map); on any D-Bus failure the map is empty.
// First answer wins: the timeout, the reply or a sync error; the rest drop.
function readMap(cb) {
    let settled = false;
    let timerId = null;
    const answer = map => {
        if (settled)
            return;
        settled = true;
        if (timerId) {
            GLib.source_remove(timerId);
            timerId = null;
        }
        cb(map);
    };
    try {
        timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, _readTimeoutMs, () => {
            timerId = null;
            answer({});
            return false;
        });
        if (_lookup) {
            _lookup(answer);
            return;
        }
        Secret.password_lookup(schema(), attrs(), null, (src, result) => {
            let text = null;
            try {
                text = Secret.password_lookup_finish(result);
            } catch (e) {
                warnOnce(e);
            }
            answer(parseMap(text));
        });
    } catch (e) {
        warnOnce(e);
        answer({});
    }
}

// Write the whole map. Clear-then-store: it guarantees at most one item for
// this app even if a backend ever stored duplicates, and an empty map leaves
// the keyring with no item at all. cb(ok).
function writeMap(map, cb) {
    try {
        Secret.password_clear(schema(), attrs(), null, (src, result) => {
            try {
                Secret.password_clear_finish(result);
            } catch (e) {
                // nothing matched, or a transient error: the store below is
                // the source of truth
            }
            if (!Object.keys(map).length) {
                if (cb)
                    cb(true);
                return;
            }
            try {
                Secret.password_store(schema(), attrs(),
                    Secret.COLLECTION_DEFAULT, LABEL, JSON.stringify(map),
                    null, (src2, result2) => {
                        try {
                            Secret.password_store_finish(result2);
                            if (cb)
                                cb(true);
                        } catch (e) {
                            warnOnce(e);
                            if (cb)
                                cb(false);
                        }
                    });
            } catch (e) {
                warnOnce(e);
                if (cb)
                    cb(false);
            }
        });
    } catch (e) {
        warnOnce(e);
        if (cb)
            cb(false);
    }
}

// Writes are serialised: each read-modify-write starts only after the
// previous one has finished, so two prefs rows edited in quick succession
// cannot clobber each other's map entry.
let _writeBusy = false;
const _writeQueue = [];

function pumpWrites() {
    if (_writeBusy || _writeQueue.length === 0)
        return;
    _writeBusy = true;
    const [op, cb] = _writeQueue.shift();
    op(ok => {
        _writeBusy = false;
        pumpWrites();
        if (cb)
            cb(ok);
    });
}

// Async store of one server's key. An empty or null key removes that entry
// from the map. cb(ok).
export function setKey(slot, key, cb) {
    _writeQueue.push([done => {
        readMap(map => {
            if (key)
                map[slot] = key;
            else
                delete map[slot];
            writeMap(map, ok => {
                if (ok)
                    _cache.set(slot, { key: keyOf(map, slot), at: Date.now() });
                if (done)
                    done(ok);
            });
        });
    }, cb]);
    pumpWrites();
}

// Async remove of one server's key. cb(ok).
export function clearKey(slot, cb) {
    setKey(slot, '', cb);
}

// Async read of the stored key for a slot. cb(key) where key is a string or
// null. Safe to call repeatedly; the result is cached per slot until the TTL
// expires, after which the next read goes to the Secret Service again (that
// is how a key written from the prefs process reaches this one).
export function getKey(slot, cb) {
    const e = _cache.get(slot);
    if (e && cacheFresh(e, Date.now(), _cacheTtlMs)) {
        cb(e.key || null);
        return;
    }
    readMap(map => {
        // Warm the cache with every entry in the map so sibling servers do
        // not each trigger their own D-Bus read. Every entry a read touches
        // is stamped now: the map is the authoritative state.
        const now = Date.now();
        for (const k of Object.keys(map))
            _cache.set(k, { key: keyOf(map, k), at: now });
        const key = keyOf(map, slot);
        // Stamp the requested slot even when the map has no entry for it, so
        // a removed key is not re-read on every poll.
        _cache.set(slot, { key, at: now });
        cb(key || null);
    });
}