// Config store for the llama-swap indicator: GSettings/dconf, non-secret
// settings only (the API key lives in the Secret Service, see keyring.js).
//
// A plain Gio.Settings.new() cannot find a schema in the extension's private
// directory (an earlier unhandled error disrupted the session). Load the
// compiled schema from that directory explicitly. Standard GNOME extension
// installs compile the XML; direct directory copies need the compiled file.
// If initialization fails, use safe, non-persistent defaults rather than
// letting a missing schema take down the Shell.
//
// The `servers` key holds a JSON array of server entries. A legacy single
// `server-url` migrates lazily on the first read into a one-entry list; the
// migration persists so the generated entry id (the keyring slot) is stable
// across reads and processes.
//
// Three keys back the route gates (js/trust.js): `trusted-hosts` is the
// user-approved host list both gates read (plaintext routes and
// unverified HTTPS certificates), `tls-observations` is the shell's
// observation cache of certificate verification flags the settings badge
// reads, and `reported-proxy-hosts` is the shell's observation cache of
// untrusted proxy hosts it skipped.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';
import { hostFromUrl, isLoopbackHost } from './trust.js';

const SCHEMA_ID = 'org.gnome.shell.extensions.llama-swap-indicator';

// Soup.Message.new returns null for a URL libsoup cannot parse; use that as
// the parse check (Soup.URI is not exposed in this build's GIR). Shared by
// the runtime guard and the prefs URL field so the two agree.
export function urlParses(url) {
    return Soup.Message.new('GET', url) !== null;
}

// Whether a URL is plain http to a non-loopback host, where traffic travels
// unencrypted. The host parse lives in trust.js so the warning badge, the
// block gate and the trusted list cannot diverge; urlParses flags malformed
// text separately.
export function isPlaintextRemote(url) {
    if (typeof url !== 'string' || !/^http:\/\//i.test(url))
        return false;
    const host = hostFromUrl(url);
    return host !== null && !isLoopbackHost(host);
}

export const DEFAULTS = {
    servers: [],
    pollSeconds: 5,
    keyGeneration: 0,
    trustedHosts: [],
    tlsObservations: {},
    reportedProxyHosts: {},
};

// Fresh instances: a shared array or object from DEFAULTS would be mutated
// through one caller's config and leak into the next read.
function safeDefaults() {
    return {
        ...DEFAULTS,
        servers: [],
        trustedHosts: [],
        tlsObservations: {},
        reportedProxyHosts: {},
    };
}

let _settings = null;
let _settingsTried = false;

// Resolve the directory holding the bundled compiled schema. extensionPath is
// passed in by the caller (the Extension instance's .path) so this works both
// from the shell and from a standalone gjs test.
function schemaDir(extensionPath) {
    return GLib.build_filenamev([extensionPath, 'schemas']);
}

function loadSettings(extensionPath) {
    if (_settingsTried)
        return _settings;
    _settingsTried = true;
    try {
        const dir = schemaDir(extensionPath);
        const src = Gio.SettingsSchemaSource.new_from_directory(
            dir, Gio.SettingsSchemaSource.get_default(), true);
        const schema = src.lookup(SCHEMA_ID, true);
        if (!schema) {
            log(`llama-swap-indicator: schema ${SCHEMA_ID} not found in ${dir}; `
                + 'settings unavailable');
            return null;
        }
        _settings = Gio.Settings.new_full(schema, null, null);
    } catch (e) {
        logError(e, 'llama-swap-indicator: GSettings init failed; '
            + 'settings unavailable');
        _settings = null;
    }
    return _settings;
}

// Release the cached Settings instance (the shell calls this from disable()
// so no module-level state survives; the next read rebuilds it).
export function dispose() {
    _settings = null;
    _settingsTried = false;
}

// ---- server entries ------------------------------------------------------

function str(v, dflt) {
    return typeof v === 'string' ? v : dflt;
}

function boolean(v, dflt) {
    return typeof v === 'boolean' ? v : dflt;
}

// Fill in any missing fields on a raw server entry and give it a stable id.
// A new entry's keySlot defaults to its id; the migrated legacy entry passes
// keySlot 'api-key' so an already-stored key keeps working.
export function normalizeEntry(raw) {
    const e = (raw && typeof raw === 'object') ? raw : {};
    const id = (typeof e.id === 'string' && e.id) ? e.id
        : GLib.uuid_string_random();
    return {
        id,
        name: str(e.name, ''),
        url: str(e.url, ''),
        enabled: boolean(e.enabled, true),
        keySlot: (typeof e.keySlot === 'string' && e.keySlot) ? e.keySlot : id,
        shareStatus: str(e.shareStatus, ''),
        shareStop: str(e.shareStop, ''),
        shareStart: str(e.shareStart, ''),
    };
}

// The label to show for a server: the user-given name, or the URL host when
// the name is empty.
export function displayName(entry) {
    const name = (entry && entry.name ? entry.name : '').trim();
    if (name)
        return name;
    const m = /^https?:\/\/([^/:]+)/i.exec((entry && entry.url) || '');
    return m ? m[1] : ((entry && entry.url) || 'server');
}

// The one-entry list a legacy single-server config implies. keySlot stays
// 'api-key' so the existing stored key is found under the new structure.
function legacyEntry(serverUrl) {
    return normalizeEntry({ name: '', url: serverUrl, keySlot: 'api-key' });
}

function parseServers(raw) {
    if (typeof raw !== 'string' || raw.trim() === '')
        return null;
    try {
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list : null;
    } catch (e) {
        return null;
    }
}

// A GSettings string array to a clean string list; malformed entries read as
// absent so one bad value cannot wedge the trusted list.
function stringList(v) {
    return Array.isArray(v) ? v.filter(x => typeof x === 'string') : [];
}

// The reported-proxy map (JSON object entryId -> host). Anything that is not
// a JSON object reads as empty: a corrupt cache must not wedge the prefs.
function parseProxyMap(raw) {
    if (typeof raw !== 'string' || raw.trim() === '')
        return {};
    try {
        const m = JSON.parse(raw);
        return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
    } catch (e) {
        return {};
    }
}

// The TLS observation map (JSON object entryId -> observed certificate
// state). Same corrupt-reads-as-empty rule as the proxy map. Values
// normalise to { flags, host?, subject?, issuer?, notAfter? }: the shell
// writes the presenting host and the certificate details so the prefs
// approval dialog can name the certificate without a handshake, and a
// record for another host (a URL edit since the observation) can be
// recognised and ignored; an earlier build wrote a bare flags number,
// which normalises to { flags }. Anything else drops out.
function parseTlsObservations(raw) {
    const m = parseProxyMap(raw);
    const out = {};
    for (const [id, v] of Object.entries(m)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
            out[id] = { flags: v };
            continue;
        }
        if (v && typeof v === 'object' && typeof v.flags === 'number'
                && Number.isFinite(v.flags)) {
            const rec = { flags: v.flags };
            for (const k of ['host', 'subject', 'issuer', 'notAfter']) {
                if (typeof v[k] === 'string' && v[k])
                    rec[k] = v[k];
            }
            out[id] = rec;
        }
    }
    return out;
}

// ---- GSettings store -----------------------------------------------------

function readSettingsConfig(extensionPath) {
    const s = loadSettings(extensionPath);
    if (!s)
        return null;
    let raw = parseServers(s.get_string('servers'));
    let dirty = false;
    if (!raw) {
        // Lazy migration: an empty servers key plus a legacy server-url
        // gives the pre-multiserver single-server behaviour. The schema
        // default is the vanilla llama-swap URL, so a fresh install starts
        // with one pre-configured default entry and works out of the box.
        // Persist so the generated id is stable.
        const legacyUrl = s.get_string('server-url');
        raw = legacyUrl ? [legacyEntry(legacyUrl)] : [];
        if (legacyUrl)
            dirty = true;
    }
    // Normalise exactly once so the persisted entries and the returned ones
    // share the same generated ids (normalising twice would mint different
    // ids for the persist call and the return value).
    const needsId = raw.some(e => !e || typeof e.id !== 'string' || !e.id);
    const servers = raw.map(normalizeEntry);
    if (needsId || dirty) {
        try {
            s.set_string('servers', JSON.stringify(servers));
        } catch (e) {
            // read-only dconf: serve the migrated list for this process
            // without persisting it
        }
    }
    return {
        servers,
        pollSeconds: s.get_int('poll-seconds'),
        keyGeneration: s.get_int('key-generation'),
        trustedHosts: stringList(s.get_strv('trusted-hosts')),
        tlsObservations: parseTlsObservations(s.get_string('tls-observations')),
        reportedProxyHosts: parseProxyMap(s.get_string('reported-proxy-hosts')),
    };
}

// ---- public API ----------------------------------------------------------

// Read the full config. Without a readable schema, return empty defaults;
// settings cannot be persisted until the installation is repaired.
export function readConfig(extensionPath) {
    if (extensionPath) {
        try {
            const cfg = readSettingsConfig(extensionPath);
            if (cfg)
                return cfg;
        } catch (e) {
            logError(e, 'llama-swap-indicator: config read failed; '
                + 'settings unavailable');
            _settings = null;
        }
    }
    return safeDefaults();
}

// Write a patch of fields. `servers` replaces the whole list (entries are
// normalised on the way in); pollSeconds, keyGeneration, trustedHosts,
// tlsObservations and reportedProxyHosts are single values. Returns the
// resulting config.
export function writeConfig(extensionPath, patch) {
    if (extensionPath) {
        const s = loadSettings(extensionPath);
        if (s) {
            try {
                if ('servers' in patch)
                    s.set_string('servers',
                        JSON.stringify(patch.servers.map(normalizeEntry)));
                if ('pollSeconds' in patch)
                    s.set_int('poll-seconds', patch.pollSeconds);
                if ('keyGeneration' in patch)
                    s.set_int('key-generation', patch.keyGeneration);
                if ('trustedHosts' in patch)
                    s.set_strv('trusted-hosts', patch.trustedHosts);
                if ('tlsObservations' in patch)
                    s.set_string('tls-observations',
                        JSON.stringify(patch.tlsObservations));
                if ('reportedProxyHosts' in patch)
                    s.set_string('reported-proxy-hosts',
                        JSON.stringify(patch.reportedProxyHosts));
            } catch (e) {
                logError(e, 'llama-swap-indicator config write');
            }
            return readConfig(extensionPath);
        }
    }
    return safeDefaults();
}

// Bump the API key change counter. The Secret Service gives the shell no
// change signal, so this counter is the prefs-to-shell notification channel:
// the shell watches it via onChange and drops its keyring cache and re-polls,
// so a key edited in the prefs process reaches the indicator promptly.
export function bumpKeyGeneration(extensionPath) {
    if (extensionPath) {
        const s = loadSettings(extensionPath);
        if (s) {
            try {
                s.set_int('key-generation', s.get_int('key-generation') + 1);
                return;
            } catch (e) {
                logError(e, 'llama-swap-indicator: key-generation write failed');
            }
        }
    }
}

// The reported-proxy observation cache: a JSON map entryId -> host the shell
// records when it skips an untrusted plaintext proxy host, read by the prefs
// to render the proxy approval row. Best-effort cache, not user config; the
// shell read-modify-writes one entry at a time, prefs clears entries. Any
// failure reads as an empty map.
export function readReportedProxyHosts(extensionPath) {
    if (extensionPath) {
        const s = loadSettings(extensionPath);
        if (s) {
            try {
                return parseProxyMap(s.get_string('reported-proxy-hosts'));
            } catch (e) {
                logError(e, 'llama-swap-indicator: proxy cache read failed');
            }
        }
    }
    return {};
}

export function writeReportedProxyHosts(extensionPath, map) {
    if (extensionPath) {
        const s = loadSettings(extensionPath);
        if (s) {
            try {
                s.set_string('reported-proxy-hosts', JSON.stringify(map));
                return;
            } catch (e) {
                logError(e,
                    'llama-swap-indicator: proxy cache write failed');
            }
        }
    }
}

// The TLS observation cache: a JSON map entryId -> the observed certificate
// state { flags, subject?, issuer?, notAfter? } of the last /running
// handshake, read by the prefs row badge and approval dialog. Best-effort
// cache, not user config; the shell read-modify-writes one entry at a time
// when the observed flags change. Any failure reads as an empty map.
export function readTlsObservations(extensionPath) {
    if (extensionPath) {
        const s = loadSettings(extensionPath);
        if (s) {
            try {
                return parseTlsObservations(s.get_string('tls-observations'));
            } catch (e) {
                logError(e,
                    'llama-swap-indicator: TLS cache read failed');
            }
        }
    }
    return {};
}

export function writeTlsObservations(extensionPath, map) {
    if (extensionPath) {
        const s = loadSettings(extensionPath);
        if (s) {
            try {
                s.set_string('tls-observations', JSON.stringify(map));
                return;
            } catch (e) {
                logError(e,
                    'llama-swap-indicator: TLS cache write failed');
            }
        }
    }
}

// Subscribe to config changes. cb receives the new config and the GSettings
// key that changed (so the shell can tell an API key bump from a structural
// edit). Returns an unsubscribe function (no-op when GSettings is unavailable).
//
// The observation caches (reported-proxy-hosts, tls-observations) are
// deliberately not watched: the shell writes them as part of its own
// polling, and a rebuild per write would be a feedback loop.
export function onChange(extensionPath, cb) {
    if (!extensionPath)
        return () => {};
    const s = loadSettings(extensionPath);
    if (!s)
        return () => {};
    const ids = [];
    for (const key of ['servers', 'poll-seconds', 'key-generation',
            'trusted-hosts']) {
        ids.push(s.connect(`changed::${key}`,
            () => cb(readConfig(extensionPath), key)));
    }
    return () => {
        for (const id of ids)
            s.disconnect(id);
    };
}
