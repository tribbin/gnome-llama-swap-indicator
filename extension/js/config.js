// Config store for the llama-swap indicator: GSettings/dconf, non-secret
// settings only (the API key lives in the Secret Service, see keyring.js).
//
// Trap: this shell build does not register extension schemas in the
// process-wide schema source, so a plain Gio.Settings.new() throws "schema not
// found" (an earlier attempt that let it throw took the session down). Load
// the bundled schemas/gschemas.compiled via SettingsSchemaSource.new_from_directory
// and construct with Gio.Settings.new_full(schema, null, null), which never
// touches the registry. If that fails (missing compiled file, old GLib,
// read-only dconf), readConfig falls back to a legacy JSON file at
// ~/.config/llama-swap-indicator/config.json.
//
// The `servers` key holds a JSON array of server entries. A legacy single
// `server-url` migrates lazily on the first read into a one-entry list; the
// migration persists so the generated entry id (keyring slot, notification
// state) is stable across reads and processes.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';

const SCHEMA_ID = 'org.gnome.shell.extensions.llama-swap-indicator';

// Soup.Message.new returns null for a URL libsoup cannot parse; use that as
// the parse check (Soup.URI is not exposed in this build's GIR). Shared by
// the runtime guard and the prefs URL field so the two agree.
export function urlParses(url) {
    return Soup.Message.new('GET', url) !== null;
}

// Legacy file store, used only as a fallback when GSettings is unavailable.
const CFG_DIR = GLib.build_filenamev(
    [GLib.get_home_dir(), '.config', 'llama-swap-indicator']);
const CFG_FILE = GLib.build_filenamev([CFG_DIR, 'config.json']);

export const DEFAULTS = {
    servers: [],
    pollSeconds: 5,
};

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
                + 'falling back to the file store');
            return null;
        }
        _settings = Gio.Settings.new_full(schema, null, null);
    } catch (e) {
        logError(e, 'llama-swap-indicator: GSettings init failed; '
            + 'falling back to the file store');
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
        notify: boolean(e.notify, false),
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

// ---- GSettings store -----------------------------------------------------

function readSettingsConfig(extensionPath) {
    const s = loadSettings(extensionPath);
    if (!s)
        return null;
    let raw = parseServers(s.get_string('servers'));
    let dirty = false;
    if (!raw) {
        // Lazy migration: an empty servers key plus a legacy server-url
        // (the schema default is non-empty, so a fresh install migrates too)
        // gives the pre-multiserver single-server behaviour. Persist so the
        // generated id is stable.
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
    };
}

// ---- legacy file store ---------------------------------------------------

function readConfigFile() {
    let stored = {};
    try {
        const [ok, bytes] = GLib.file_get_contents(CFG_FILE);
        if (ok)
            stored = JSON.parse(new TextDecoder().decode(bytes)) || {};
    } catch (e) {
        stored = {};
    }
    let servers = Array.isArray(stored.servers) ? stored.servers : null;
    if (!servers) {
        const legacyUrl = str(stored.serverUrl, '');
        servers = legacyUrl ? [legacyEntry(legacyUrl)] : [];
        if (legacyUrl)
            stored.servers = servers;
    }
    return {
        servers: servers.map(normalizeEntry),
        pollSeconds: typeof stored.pollSeconds === 'number'
            ? stored.pollSeconds : DEFAULTS.pollSeconds,
        keyGeneration: typeof stored.keyGeneration === 'number'
            ? stored.keyGeneration : 0,
    };
}

function writeConfigFile(next) {
    try {
        GLib.mkdir_with_parents(CFG_DIR, 0o755);
        const out = {
            servers: next.servers,
            pollSeconds: next.pollSeconds,
            keyGeneration: next.keyGeneration,
        };
        GLib.file_set_contents(CFG_FILE, JSON.stringify(out, null, 2) + '\n', -1);
    } catch (e) {
        logError(e, 'llama-swap-indicator config write');
    }
}

// ---- public API ----------------------------------------------------------

// Read the full config. extensionPath is required so the bundled schema can be
// located; when omitted (or when GSettings is unavailable) the legacy file
// store is used. Returns { servers, pollSeconds, keyGeneration }; server
// entries are normalised (see normalizeEntry).
export function readConfig(extensionPath) {
    if (extensionPath) {
        const cfg = readSettingsConfig(extensionPath);
        if (cfg)
            return cfg;
    }
    return readConfigFile();
}

// Write a patch of fields. `servers` replaces the whole list (entries are
// normalised on the way in); pollSeconds and keyGeneration are single
// values. Returns the resulting config.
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
            } catch (e) {
                logError(e, 'llama-swap-indicator config write');
            }
            return readConfig(extensionPath);
        }
    }
    const next = readConfigFile();
    if ('servers' in patch)
        next.servers = patch.servers.map(normalizeEntry);
    if ('pollSeconds' in patch)
        next.pollSeconds = patch.pollSeconds;
    if ('keyGeneration' in patch)
        next.keyGeneration = patch.keyGeneration;
    writeConfigFile(next);
    return next;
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
                // read-only dconf: fall through to the file store
            }
        }
    }
    const next = readConfigFile();
    next.keyGeneration = (next.keyGeneration || 0) + 1;
    writeConfigFile(next);
}

// Subscribe to config changes. cb receives the new config and the GSettings
// key that changed (so the shell can tell an API key bump from a structural
// edit). Returns an unsubscribe function (no-op when GSettings is unavailable).
export function onChange(extensionPath, cb) {
    if (!extensionPath)
        return () => {};
    const s = loadSettings(extensionPath);
    if (!s)
        return () => {};
    const ids = [];
    for (const key of ['servers', 'poll-seconds', 'key-generation']) {
        ids.push(s.connect(`changed::${key}`,
            () => cb(readConfig(extensionPath), key)));
    }
    return () => {
        for (const id of ids)
            s.disconnect(id);
    };
}
