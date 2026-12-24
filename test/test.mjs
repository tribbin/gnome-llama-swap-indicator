// Test harness for the llama-swap indicator's config, keyring, and sharing
// modules, against real GSettings/dconf and Secret Service backends in an
// isolated HOME, runtime directory and D-Bus session.
//
// Run with:  tools/run-backend-test.sh
//
// The timeout wrapper is the hard watchdog: this gjs build exposes no way to
// force-exit from inside, so an external SIGTERM is the only guaranteed way
// out of a hung D-Bus call.
//
// The tests use dedicated 'test-harness-*' map keys, and snapshot and restore
// settings within the sandbox. Never run this file directly in your desktop
// session: use the wrapper so it cannot touch live config or keys.
//
// It does NOT load extension.js or prefs.js, which need the GNOME Shell
// runtime; the prefs dialog is covered headlessly by prefs-headless.mjs.
import GLib from 'gi://GLib';
import { readConfig, writeConfig, normalizeEntry, displayName, urlParses,
         bumpKeyGeneration, onChange, readReportedProxyHosts,
         writeReportedProxyHosts } from '../extension/js/io/config.js';
import { getKey, setKey, clearKey, hasKey, invalidate, cacheFresh,
         setCacheTtlForTest, CACHE_TTL_MS, setReadTimeoutForTest,
         setLookupForTest, READ_TIMEOUT_MS } from '../extension/js/io/keyring.js';
import { parseShareState, sharePlan, shareRowText, shareClickAction,
         shareToggleAvailable, shareStatusAsync, shareRun,
         expandArgv, SHARE_STATUS_TIMEOUT_MS,
         setStatusTimeoutForTest } from '../extension/js/io/sharing.js';

// The extension directory, resolved relative to this test file (gjs in this
// build does not expose the URL constructor, so parse the file:// URL by hand).
const _url = import.meta.url.replace(/^file:\/\//, '');
const HERE = GLib.path_get_dirname(_url);
const EXT_PATH = GLib.build_filenamev([HERE, '..', 'extension']);

// Keyring map keys reserved for this harness; never the real 'api-key' key.
// Storage is a single JSON-map item and every write is a read-modify-write,
// so these can be set and removed without touching any real key.
const TEST_SLOT_A = 'test-harness-a';
const TEST_SLOT_B = 'test-harness-b';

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

// Run an async operation to completion with a timeout, then report. The
// libsecret calls complete via the D-Bus main context, so a GLib.MainLoop
// must be running for the callback (and the timeout) to fire.
//
// fn is deferred by one idle callback on purpose: a synchronous completion
// would call loop.quit() before loop.run(), and a quit issued before run is
// swallowed, leaving the loop spinning forever.
function asyncOp(label, fn) {
    return new Promise(resolve => {
        const loop = GLib.MainLoop.new(null, false);
        let done = false;
        let timeoutId = 0;
        const finish = (ok, extra) => {
            if (done)
                return;
            done = true;
            if (timeoutId) {
                GLib.source_remove(timeoutId);
                timeoutId = 0;
            }
            check(label, ok, extra);
            loop.quit();
            resolve();
        };
        // Safety timeout so a hung D-Bus call does not block forever. Removed
        // in finish so it cannot fire into a later loop.
        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 8000, () => {
            finish(false, 'timeout');
            return false;
        });
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            try {
                fn(finish);
            } catch (e) {
                finish(false, 'threw: ' + e.message);
            }
            return false;
        });
        loop.run();
    });
}

async function main() {
    section('config.js helpers');

    const e1 = normalizeEntry({ url: 'http://x:9000' });
    check('normalizeEntry generates an id', typeof e1.id === 'string' && e1.id.length > 0);
    check('normalizeEntry defaults keySlot to id', e1.keySlot === e1.id);
    check('normalizeEntry defaults enabled true', e1.enabled === true);
    check('normalizeEntry omits the dead notify field', !('notify' in e1));
    const e2 = normalizeEntry({ id: 'fixed', keySlot: 'api-key', url: 'http://y' });
    check('normalizeEntry keeps a given id', e2.id === 'fixed');
    check('normalizeEntry keeps a given keySlot', e2.keySlot === 'api-key');

    check('displayName uses the name', displayName({ name: 'home', url: 'http://h:9000' }) === 'home');
    check('displayName falls back to host', displayName({ name: '', url: 'http://example.com:9000/x' }) === 'example.com');

    check('urlParses accepts http', urlParses('http://127.0.0.1:9000') === true);
    check('urlParses rejects garbage', urlParses('not a url') === false);

    section('config.js (GSettings/dconf) round-trip');

    // Snapshot the live config so the tests can write and restore it.
    // First read against the pristine dconf of this run: a fresh install
    // starts with the pre-configured default entry so the extension
    // works with a default llama-swap setup, no API key needed.
    const snapshot = readConfig(EXT_PATH);
    check('fresh install has the default server',
        snapshot.servers.length === 1 &&
        snapshot.servers[0].url === 'http://127.0.0.1:8080' &&
        snapshot.servers[0].enabled === true,
        `got ${snapshot.servers.length}: ` +
        snapshot.servers.map(s => `${s.url} enabled=${s.enabled}`).join(', '));
    check('fresh install has empty trust state',
        Array.isArray(snapshot.trustedHosts) && snapshot.trustedHosts.length === 0
        && typeof snapshot.tlsObservations === 'object'
        && Object.keys(snapshot.tlsObservations).length === 0
        && typeof snapshot.reportedProxyHosts === 'object'
        && Object.keys(snapshot.reportedProxyHosts).length === 0,
        `trustedHosts=${JSON.stringify(snapshot.trustedHosts)} ` +
        `tlsObservations=${JSON.stringify(snapshot.tlsObservations)} ` +
        `reportedProxyHosts=${JSON.stringify(snapshot.reportedProxyHosts)}`);
    try {
        const testServers = [
            normalizeEntry({ id: 'test-a', name: 'A', url: 'http://a:9001' }),
            normalizeEntry({ id: 'test-b', name: 'B', url: 'http://b:9002', enabled: false }),
        ];
        writeConfig(EXT_PATH, { servers: testServers, pollSeconds: 11 });
        const cfg1 = readConfig(EXT_PATH);
        check('servers round-trip count', cfg1.servers.length === 2,
            `got ${cfg1.servers.length}`);
        check('servers round-trip url', cfg1.servers[0].url === 'http://a:9001',
            `got '${cfg1.servers[0].url}'`);
        check('servers round-trip enabled flag', cfg1.servers[1].enabled === false);
        check('pollSeconds round-trips', cfg1.pollSeconds === 11,
            `got ${cfg1.pollSeconds}`);

        // poll-seconds range: setting 0 should be rejected by the schema range.
        writeConfig(EXT_PATH, { pollSeconds: 0 });
        const cfg2 = readConfig(EXT_PATH);
        check('pollSeconds=0 clamped or rejected (>=1)', cfg2.pollSeconds >= 1,
            `got ${cfg2.pollSeconds}`);

        // API key change counter (the prefs -> shell notification channel).
        // The keys live in the Secret Service, which gives the shell no change
        // signal, so prefs bumps this counter and the shell watches it through
        // onChange. See config.js bumpKeyGeneration.
        check('readConfig returns a numeric keyGeneration',
            typeof readConfig(EXT_PATH).keyGeneration === 'number');
        const genBefore = readConfig(EXT_PATH).keyGeneration;
        bumpKeyGeneration(EXT_PATH);
        const genAfter = readConfig(EXT_PATH).keyGeneration;
        check('bumpKeyGeneration increments the counter',
            genAfter === genBefore + 1, `${genBefore} -> ${genAfter}`);

        await asyncOp('bumpKeyGeneration fires onChange with key-generation',
            (finish) => {
                let gotKey = null;
                const unsub = onChange(EXT_PATH, (cfg, key) => { gotKey = key; });
                bumpKeyGeneration(EXT_PATH);
                // The GSettings changed signal is delivered on the main
                // context; give it a moment before unsubscribing.
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                    unsub();
                    check('onChange fired with key-generation',
                        gotKey === 'key-generation', `got ${gotKey}`);
                    finish(true);
                    return false;
                });
            });

        // The route gates' dconf keys: the user-approved host list both
        // gates read, and the shell's reported-proxy observation cache.
        writeConfig(EXT_PATH, {
            trustedHosts: ['trusted.example', 'Mixed.Case.Example'],
            reportedProxyHosts: {
                'entry-a': 'proxy.example',
                'entry-b': 'other.example',
            },
        });
        const trustCfg = readConfig(EXT_PATH);
        check('trustedHosts round-trips',
            JSON.stringify(trustCfg.trustedHosts) ===
                JSON.stringify(['trusted.example', 'Mixed.Case.Example']),
            JSON.stringify(trustCfg.trustedHosts));
        writeConfig(EXT_PATH, {
            tlsObservations: {
                'entry-a': { flags: 3, host: 'tls.example',
                             subject: 'CN=test', notAfter: '2027-01-01' },
                'entry-b': 9,
            },
        });
        const tlsCfg = readConfig(EXT_PATH);
        check('tlsObservations round-trips the record shape',
            tlsCfg.tlsObservations['entry-a'].flags === 3
            && tlsCfg.tlsObservations['entry-a'].host === 'tls.example'
            && tlsCfg.tlsObservations['entry-a'].subject === 'CN=test'
            && tlsCfg.tlsObservations['entry-a'].notAfter === '2027-01-01',
            JSON.stringify(tlsCfg.tlsObservations));
        check('a legacy flags-only record normalises',
            tlsCfg.tlsObservations['entry-b'].flags === 9
            && tlsCfg.tlsObservations['entry-b'].subject === undefined,
            JSON.stringify(tlsCfg.tlsObservations['entry-b']));
        check('reportedProxyHosts round-trips',
            trustCfg.reportedProxyHosts['entry-a'] === 'proxy.example'
            && trustCfg.reportedProxyHosts['entry-b'] === 'other.example',
            JSON.stringify(trustCfg.reportedProxyHosts));

        await asyncOp('trusted-hosts write fires onChange with trusted-hosts',
            (finish) => {
                let gotKey = null;
                const unsub = onChange(EXT_PATH, (cfg, key) => { gotKey = key; });
                writeConfig(EXT_PATH, { trustedHosts: [] });
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                    unsub();
                    check('onChange fired with trusted-hosts',
                        gotKey === 'trusted-hosts', `got ${gotKey}`);
                    finish(true);
                    return false;
                });
            });

        // The shell-facing cache helpers: a read-modify-write of the map.
        const proxyMap = readReportedProxyHosts(EXT_PATH);
        delete proxyMap['entry-a'];
        writeReportedProxyHosts(EXT_PATH, proxyMap);
        const proxyAfter = readReportedProxyHosts(EXT_PATH);
        check('proxy cache helpers remove one entry',
            !('entry-a' in proxyAfter)
            && proxyAfter['entry-b'] === 'other.example',
            JSON.stringify(proxyAfter));
    } finally {
        // Restore the live config whatever happened above.
        writeConfig(EXT_PATH, {
            servers: snapshot.servers,
            pollSeconds: snapshot.pollSeconds,
            keyGeneration: snapshot.keyGeneration,
            trustedHosts: snapshot.trustedHosts,
            tlsObservations: snapshot.tlsObservations,
            reportedProxyHosts: snapshot.reportedProxyHosts,
        });
    }
    const restored = readConfig(EXT_PATH);
    check('config restored after tests',
        restored.servers.length === snapshot.servers.length &&
        restored.pollSeconds === snapshot.pollSeconds);

    section('keyring.js (Secret Service, single-item map)');

    // The tests only ever touch these two map keys. Storage is a single item
    // holding a JSON map and every write is a read-modify-write, so any key
    // stored for a real server is preserved whatever happens below.

    // hasKey before any set: this is a fresh process, so the in-process
    // cache is cold and hasKey reads null without touching D-Bus.
    // Deterministic, no flake risk from keyring residue.
    check('hasKey() is null on a cold cache', hasKey(TEST_SLOT_A) === null);

    await asyncOp('getKey resolves on a fresh slot', (finish) => {
        getKey(TEST_SLOT_A, key => {
            check('getKey returns null or string',
                key === null || typeof key === 'string',
                `got ${typeof key}`);
            finish(true);
        });
    });

    const keyA = 'test-key-a-' + Date.now();
    const keyB = 'test-key-b-' + Date.now();

    await asyncOp('setKey A resolves', (finish) => {
        setKey(TEST_SLOT_A, keyA, ok => {
            check('setKey reports success', ok === true);
            finish(true);
        });
    });

    // Drop the cache so the read below goes to the Secret Service for real.
    await asyncOp('stored key survives a cache drop', (finish) => {
        invalidate(TEST_SLOT_A);
        getKey(TEST_SLOT_A, key => {
            check('getKey returns the stored key', key === keyA,
                `got '${key}'`);
            finish(true);
        });
    });

    await asyncOp('setKey B resolves', (finish) => {
        setKey(TEST_SLOT_B, keyB, ok => {
            check('setKey reports success', ok === true);
            finish(true);
        });
    });

    // The property the old per-attribute design failed: two slots must
    // coexist in the one item, and clearing one must leave the other.
    await asyncOp('key A preserved after B is set', (finish) => {
        invalidate(TEST_SLOT_A);
        getKey(TEST_SLOT_A, key => {
            check('key A still stored', key === keyA, `got '${key}'`);
            finish(true);
        });
    });

    await asyncOp('key B readable alongside A', (finish) => {
        invalidate(TEST_SLOT_B);
        getKey(TEST_SLOT_B, key => {
            check('key B stored', key === keyB, `got '${key}'`);
            finish(true);
        });
    });

    await asyncOp('clearKey A resolves', (finish) => {
        clearKey(TEST_SLOT_A, ok => {
            check('clearKey reports success', ok === true);
            finish(true);
        });
    });

    await asyncOp('clearing A leaves B alone', (finish) => {
        invalidate();
        getKey(TEST_SLOT_A, keyA2 => {
            check('getKey returns null after clear', keyA2 === null,
                `got '${keyA2}'`);
            getKey(TEST_SLOT_B, keyB2 => {
                check('key B untouched', keyB2 === keyB, `got '${keyB2}'`);
                finish(true);
            });
        });
    });

    // An empty set removes the entry; with the map now empty the item is gone.
    await asyncOp('setting an empty key removes the entry', (finish) => {
        setKey(TEST_SLOT_B, '', ok => {
            check('setKey(empty) reports success', ok === true);
            invalidate(TEST_SLOT_B);
            getKey(TEST_SLOT_B, key => {
                check('getKey returns null after empty set', key === null,
                    `got '${key}'`);
                finish(true);
            });
        });
    });

    // TTL (the stale-key fix): cache entries expire, so a key written from
    // the other process (the prefs dialog) is picked up without a 401 or a
    // toggle. Pure check first, then the wiring with a shrunken TTL.
    check('cacheFresh: fresh entry is fresh',
        cacheFresh({ key: 'k', at: 1000 }, 1000 + CACHE_TTL_MS, CACHE_TTL_MS)
            === true);
    check('cacheFresh: entry older than the TTL is stale',
        cacheFresh({ key: 'k', at: 1000 },
                   1000 + CACHE_TTL_MS + 1, CACHE_TTL_MS) === false);
    check('cacheFresh: missing entry is not fresh',
        cacheFresh(null, 0, CACHE_TTL_MS) === false);

    await asyncOp('expired key entry is re-read from the store', (finish) => {
        setCacheTtlForTest(60);
        setKey(TEST_SLOT_A, 'ttl-key', () => {
            check('hasKey true while fresh', hasKey(TEST_SLOT_A) === true);
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                // past the 60 ms TTL: hasKey reports unknown and the next
                // read goes to the Secret Service again
                check('hasKey null while stale', hasKey(TEST_SLOT_A) === null);
                getKey(TEST_SLOT_A, k => {
                    check('re-read after the TTL returns the stored key',
                        k === 'ttl-key', `got '${k}'`);
                    check('hasKey true again after the re-read',
                        hasKey(TEST_SLOT_A) === true);
                    setCacheTtlForTest(CACHE_TTL_MS);
                    setKey(TEST_SLOT_A, '', () => finish(true));
                    return false;
                });
                return false;
            });
        });
    });

    // The read timeout: a Secret Service reply that never arrives must not
    // wedge getKey forever. The lookup hook simulates the hang; the real
    // Secret Service always answers. Dedicated slots, defaults restored.
    await asyncOp('getKey gives up when the lookup never answers', (finish) => {
        setReadTimeoutForTest(60);
        invalidate('test-harness-hang');
        setLookupForTest(() => {
            // never calls back: the read timeout must answer instead
        });
        let calls = 0;
        getKey('test-harness-hang', (key, failed) => {
            calls++;
            check('a hung read answers unknown', key === null && failed === true);
            check('the hung read answers exactly once', calls === 1);
            check('the hung read caches no absence',
                hasKey('test-harness-hang') === null);
            setLookupForTest(null);
            setReadTimeoutForTest(READ_TIMEOUT_MS);
            finish(true);
        });
    });

    await asyncOp('a late lookup reply after the give-up is dropped', (finish) => {
        setReadTimeoutForTest(60);
        invalidate('test-harness-late');
        let lateCb = null;
        setLookupForTest(cb => {
            lateCb = cb;   // hold the reply until after the give-up
        });
        let calls = 0;
        getKey('test-harness-late', (key, failed) => {
            calls++;
            check('the give-up answers unknown', key === null && failed === true);
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                if (lateCb)
                    lateCb({ 'test-harness-late': 'late-key' });
                return false;
            });
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                setLookupForTest(null);
                setReadTimeoutForTest(READ_TIMEOUT_MS);
                check('the late reply produced no second answer', calls === 1,
                    `calls=${calls}`);
                finish(true);
            });
        });
    });

    await asyncOp('a fast hook lookup answers normally', (finish) => {
        invalidate('test-harness-fast');
        setLookupForTest(cb => cb({ 'test-harness-fast': 'hook-key' }));
        getKey('test-harness-fast', key => {
            check('the hook lookup delivers the stored key',
                key === 'hook-key', `got '${key}'`);
            setLookupForTest(null);
            finish(true);
        });
    });

    await asyncOp('a failed read is retried, not cached as no key', (finish) => {
        let lookups = 0;
        setReadTimeoutForTest(60);
        setLookupForTest(() => { lookups++; });   // never answers
        getKey('test-harness-retry', (key, failed) => {
            check('the failed read answers unknown',
                key === null && failed === true);
            check('the failed read caches no absence',
                hasKey('test-harness-retry') === null);
            setReadTimeoutForTest(READ_TIMEOUT_MS);
            setLookupForTest(cb => { lookups++; cb({}); });
            getKey('test-harness-retry', (key2, failed2) => {
                check('the next read retries the store', lookups === 2,
                    `lookups=${lookups}`);
                check('a confirmed no key reports success', failed2 === false);
                check('a confirmed no key is cached as such',
                    hasKey('test-harness-retry') === false);
                setLookupForTest(null);
                finish(true);
            });
        });
    });

    // A failed read must not become a write: rewriting from an empty map
    // would clear the item and erase the sibling slots. The hook drives the
    // read; the checks read the real store back.

    await asyncOp('a timed-out read aborts the write', (finish) => {
        setKey(TEST_SLOT_A, 'abort-a', () => {
            setKey(TEST_SLOT_B, 'abort-b', () => {
                setReadTimeoutForTest(60);
                setLookupForTest(() => {
                    // never answers: the read timeout must fire
                });
                setKey(TEST_SLOT_A, 'abort-a-edited', ok => {
                    check('the aborted edit reports failure', ok === false);
                    setLookupForTest(null);
                    setReadTimeoutForTest(READ_TIMEOUT_MS);
                    invalidate();
                    getKey(TEST_SLOT_A, a => {
                        check('slot A kept its stored key', a === 'abort-a',
                            `got '${a}'`);
                        getKey(TEST_SLOT_B, b => {
                            check('slot B was untouched', b === 'abort-b',
                                `got '${b}'`);
                            clearKey(TEST_SLOT_A, () => {
                                clearKey(TEST_SLOT_B, () => finish(true));
                            });
                        });
                    });
                });
            });
        });
    });

    await asyncOp('a lookup error aborts a clear', (finish) => {
        setKey(TEST_SLOT_A, 'err-a', () => {
            setKey(TEST_SLOT_B, 'err-b', () => {
                setLookupForTest(() => {
                    throw new Error('simulated lookup error');
                });
                setKey(TEST_SLOT_B, '', ok => {
                    check('the aborted clear reports failure', ok === false);
                    setLookupForTest(null);
                    invalidate();
                    getKey(TEST_SLOT_A, a => {
                        check('slot A kept its stored key', a === 'err-a',
                            `got '${a}'`);
                        getKey(TEST_SLOT_B, b => {
                            check('the cleared slot kept its key',
                                b === 'err-b', `got '${b}'`);
                            clearKey(TEST_SLOT_A, () => {
                                clearKey(TEST_SLOT_B, () => finish(true));
                            });
                        });
                    });
                });
            });
        });
    });

    // A genuinely empty map is a successful read, unlike a failed one. This
    // write replaces the item, so it must run while the store is empty.
    await asyncOp('an empty successful read allows a first key', (finish) => {
        setLookupForTest(cb => cb({}));
        setKey('test-harness-first', 'first-key', ok => {
            check('the first key reports success', ok === true);
            setLookupForTest(null);
            invalidate('test-harness-first');
            getKey('test-harness-first', key => {
                check('the first key is stored', key === 'first-key',
                    `got '${key}'`);
                setKey('test-harness-first', '', () => finish(true));
            });
        });
    });

    await asyncOp('editing one slot leaves the sibling intact', (finish) => {
        setKey(TEST_SLOT_A, 'edit-a1', () => {
            setKey(TEST_SLOT_B, 'edit-b', () => {
                setKey(TEST_SLOT_A, 'edit-a2', () => {
                    invalidate();
                    getKey(TEST_SLOT_A, a => {
                        check('the edited slot holds the new key',
                            a === 'edit-a2', `got '${a}'`);
                        getKey(TEST_SLOT_B, b => {
                            check('the sibling kept its key', b === 'edit-b',
                                `got '${b}'`);
                            clearKey(TEST_SLOT_A, () => {
                                clearKey(TEST_SLOT_B, () => finish(true));
                            });
                        });
                    });
                });
            });
        });
    });

    section('sharing.js (status convention + plan)');

    // Pure status convention: exit status first (a failed command is
    // unknown whatever it prints), then off/blocked before on/allowed as
    // whole words, case insensitive; on exit 0, empty output is allowed.
    check('blocked -> off', parseShareState('blocked\n', 0) === 'off');
    check('allowed -> on', parseShareState('allowed\n', 0) === 'on');
    check('off -> off', parseShareState('off', 0) === 'off');
    check('on -> on', parseShareState('on', 0) === 'on');
    check('BLOCKED case-insensitive', parseShareState('BLOCKED', 0) === 'off');
    check('Allowed case-insensitive', parseShareState('Allowed', 0) === 'on');
    check('off/blocked wins over on/allowed',
        parseShareState('blocked not allowed', 0) === 'off');
    check('empty output exit 0 -> on', parseShareState('', 0) === 'on');
    check('empty output exit 1 -> unknown', parseShareState('', 1) === null);
    check('empty output exit 3 -> unknown', parseShareState('', 3) === null);
    check('unrecognized output -> unknown', parseShareState('huh', 0) === null);
    check('nonzero exit with output -> unknown', parseShareState('on', 1) === null);
    check('nonzero exit blocks output -> unknown',
        parseShareState('blocked', 2) === null);
    check('undetermined exit with output -> unknown',
        parseShareState('allowed', -1) === null);

    // Whole-word matching: off/on embedded in a bigger word must not
    // read as that state; punctuation still forms a word boundary.
    check('word boundary: "office hours: allowed" -> on',
        parseShareState('office hours: allowed', 0) === 'on');
    check('word boundary: "connection: up" -> unknown',
        parseShareState('connection: up', 0) === null);
    check('word boundary: "(blocked)" -> off',
        parseShareState('(blocked)', 0) === 'off');

    // Plan selection: no stop+start means no row; a status command alone is
    // not actionable.
    check('no commands -> none', sharePlan({}).kind === 'none');
    check('status only -> none', sharePlan({ shareStatus: 's' }).kind === 'none');
    check('stop+start no status -> actions',
        sharePlan({ shareStop: 'x', shareStart: 'y' }).kind === 'actions');
    check('status+stop+start -> toggle',
        sharePlan({ shareStatus: 's', shareStop: 'x', shareStart: 'y' }).kind === 'toggle');
    check('stop only -> actions', sharePlan({ shareStop: 'x' }).kind === 'actions');

    // Row text and click mapping.
    check('row text on', shareRowText('on') === 'Sharing: allowed');
    check('row text off', shareRowText('off') === 'Sharing: blocked');
    check('row text unknown', shareRowText(null) === 'Sharing: unknown');
    check('row text uses the injected _',
        shareRowText('on', (s) => `[${s}]`) === '[Sharing: allowed]');
    check('click on -> stop', shareClickAction('on') === 'stop');
    check('click off -> start', shareClickAction('off') === 'start');
    check('click unknown -> null', shareClickAction(null) === null);

    // Toggle availability: clickable only when the state's action exists.
    const tPlan = { kind: 'toggle', status: 's', stop: 'x', start: 'y' };
    check('toggle on+stop available', shareToggleAvailable(tPlan, 'on') === true);
    check('toggle off+start available', shareToggleAvailable(tPlan, 'off') === true);
    check('toggle unknown unavailable', shareToggleAvailable(tPlan, null) === false);
    check('toggle on without stop unavailable',
        shareToggleAvailable({ kind: 'toggle', status: 's', stop: '', start: 'y' }, 'on') === false);
    check('toggle off without start unavailable',
        shareToggleAvailable({ kind: 'toggle', status: 's', stop: 'x', start: '' }, 'off') === false);

    // Tilde expansion: the prefs command fields commonly hold
    // commands that start with ~, and shell_parse_argv does not
    // expand it (no shell is involved).
    const home = GLib.get_home_dir();
    check('expandArgv expands ~/path',
        JSON.stringify(expandArgv(['~/x/y', 'arg'])) ===
            JSON.stringify([home + '/x/y', 'arg']));
    check('expandArgv expands a bare ~',
        expandArgv(['~'])[0] === home);
    check('expandArgv leaves other words alone',
        JSON.stringify(expandArgv(['/usr/bin/x', '~/not/first', '~user/y'])) ===
            JSON.stringify(['/usr/bin/x', '~/not/first', '~user/y']));
    check('expandArgv tolerates empty input',
        expandArgv([]).length === 0);

    // shareRun hands the expanded argv to the caller's spawn and reports
    // whether the command launched.
    let spawnGot = null;
    const ran = shareRun({ shareStop: '~/git/tool.sh block' }, 'stop',
        (cmd, args) => { spawnGot = [cmd, args]; return true; });
    check('shareRun ran the command', ran === true);
    check('shareRun expanded ~ before spawning',
        Boolean(spawnGot) && spawnGot[0] === home + '/git/tool.sh' &&
            spawnGot[1].length === 1 && spawnGot[1][0] === 'block',
        JSON.stringify(spawnGot));

    // A failed spawn or a malformed line reports false; a malformed line
    // never reaches the spawn.
    check('shareRun reports a failed spawn',
        shareRun({ shareStop: 'true' }, 'stop', () => false) === false);
    let malformedSpawned = false;
    check('shareRun reports a malformed command without spawning',
        shareRun({ shareStop: "echo 'unbalanced" }, 'stop', () => {
            malformedSpawned = true;
            return true;
        }) === false && malformedSpawned === false);

    // Async status read against real commands (the subprocess path).
    await asyncOp('shareStatusAsync blocked -> off', (finish) => {
        shareStatusAsync({ shareStatus: 'echo blocked' }, (r) => {
            check('echo blocked -> off', Boolean(r) && r.state === 'off',
                r ? JSON.stringify(r) : 'null');
            finish(true);
        });
    });
    await asyncOp('shareStatusAsync allowed -> on', (finish) => {
        shareStatusAsync({ shareStatus: 'echo allowed' }, (r) => {
            check('echo allowed -> on', Boolean(r) && r.state === 'on',
                r ? JSON.stringify(r) : 'null');
            finish(true);
        });
    });
    await asyncOp('shareStatusAsync empty exit 0 -> on', (finish) => {
        shareStatusAsync({ shareStatus: 'true' }, (r) => {
            check('true (empty, exit 0) -> on', Boolean(r) && r.state === 'on',
                r ? JSON.stringify(r) : 'null');
            finish(true);
        });
    });
    await asyncOp('shareStatusAsync missing command -> unknown', (finish) => {
        shareStatusAsync({ shareStatus: 'nonexistent-cmd-xyz' }, (r) => {
            check('missing command -> unknown', Boolean(r) && r.state === null,
                r ? JSON.stringify(r) : 'null');
            finish(true);
        });
    });
    // A malformed line must be answered, not thrown: the sharing row's
    // pending guard waits for this callback before its next read.
    await asyncOp('shareStatusAsync malformed status command -> unknown', (finish) => {
        shareStatusAsync({ shareStatus: "echo 'unbalanced" }, (r) => {
            check('malformed status command -> unknown',
                Boolean(r) && r.state === null,
                r ? JSON.stringify(r) : 'null');
            finish(true);
        });
    });
    await asyncOp('shareStatusAsync no status -> null', (finish) => {
        shareStatusAsync({ shareStop: 'x' }, (r) => {
            check('no status command -> null', r === null, String(r));
            finish(true);
        });
    });

    // The timeout path: a hanging status command answers unknown promptly
    // instead of wedging the pending guard, and its process is killed so it
    // cannot accumulate across the 30 s refreshes. The command records its
    // own pid and execs sleep, so the recorded pid is the process the read
    // spawns and force-exits.
    const pidFile = GLib.build_filenamev([GLib.get_home_dir(), 'theme4-hang-pid']);
    setStatusTimeoutForTest(500);
    try {
        const started = Date.now();
        await asyncOp('shareStatusAsync hanging command -> unknown promptly', (finish) => {
            shareStatusAsync(
                { shareStatus: `sh -c 'echo $$ > ${pidFile}; exec sleep 30'` },
                (r) => {
                    const ms = Date.now() - started;
                    check('hang answers unknown', Boolean(r) && r.state === null,
                        r ? JSON.stringify(r) : 'null');
                    check('hang answers well before the command ends', ms < 5000,
                        `${ms} ms`);
                    finish(true);
                });
        });
        await asyncOp('the hung status process is killed', (finish) => {
            // Give force_exit a moment; the kill shows as the process
            // entry disappearing from /proc.
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                let pid = null;
                const [ok, bytes] = GLib.file_get_contents(pidFile);
                if (ok && bytes)
                    pid = String.fromCharCode.apply(null, bytes).trim();
                check('hung process gone', Boolean(pid) &&
                    !GLib.file_test('/proc/' + pid, GLib.FileTest.EXISTS),
                    'pid ' + pid);
                finish(true);
            });
            return false;
        });
    } finally {
        setStatusTimeoutForTest(SHARE_STATUS_TIMEOUT_MS);
    }
    await asyncOp('shareStatusAsync works after a timeout', (finish) => {
        shareStatusAsync({ shareStatus: 'echo allowed' }, (r) => {
            check('read after timeout still works', Boolean(r) && r.state === 'on',
                r ? JSON.stringify(r) : 'null');
            finish(true);
        });
    });

    section('summary');
    print(`  ${passes} passed, ${failures} failed`);
    if (failures > 0)
        throw new Error(`${failures} check(s) failed`);
}

// Top-level await so a failure becomes a synchronous throw during module
// evaluation, which gjs exits 1 on. A throw inside a .catch callback only
// rejects the chained promise, and this build exits 0 on unhandled
// rejections, so the promise-chain form silently passed failures.
try {
    await main();
} catch (e) {
    print(`FATAL: ${e.message}`);
    if (e.stack)
        print(e.stack);
    throw e;
}
