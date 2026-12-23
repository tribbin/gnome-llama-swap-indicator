// Observation caches for the route gates: the reported-proxy host and the
// last TLS certificate state, one dconf entry per server. Plain policy
// with the dconf IO injected, so the gjs harness can load this module and
// test the write rules against in-memory maps.
import { tlsObservation } from './route.js';

// The reported-proxy host for one server entry: set when an untrusted
// proxy was skipped, cleared when the server reports none. The first sync
// adopts whatever an earlier run recorded, so a stale entry is kept or
// cleared correctly instead of lingering; after that only real
// transitions read or write.
export class ProxyRecordCache {
    constructor(read, write, entryId) {
        this._read = read;
        this._write = write;
        this._entryId = entryId;
        this._recorded = undefined;
        this._logged = new Set();
    }

    // Returns 'set', 'clear', or null when nothing changed.
    sync(host, log) {
        if (this._recorded === undefined) {
            const map = this._read();
            this._recorded = typeof map[this._entryId] === 'string'
                ? map[this._entryId] : null;
        }
        if (host === this._recorded)
            return null;
        const prev = this._recorded;
        this._recorded = host;
        const map = this._read();
        if (host) {
            map[this._entryId] = host;
            // One journal line per host: a skipped proxy is actionable,
            // not a per-poll diagnostic.
            if (!this._logged.has(host)) {
                this._logged.add(host);
                log(`skipping untrusted proxy host ${host}; `
                    + 'approve the route in the settings');
            }
        } else if (typeof prev === 'string') {
            delete map[this._entryId];
        } else {
            return null;   // nothing was recorded; no write needed
        }
        this._write(map);
        return host ? 'set' : 'clear';
    }
}

// The last observed certificate state for one server entry, so the
// settings row can show the same warning and approval dialog the menu
// shows. Best-effort like the proxy record: write only when the record
// changes (flags, presenting host, or the certificate details), which
// also rewrites a record left in an older shape; a record for a removed
// entry is invisible because prefs builds rows from the server list.
export class TlsRecordCache {
    constructor(read, write, entryId) {
        this._read = read;
        this._write = write;
        this._entryId = entryId;
        this._recorded = undefined;
    }

    sync(flags, cert, host) {
        if (this._recorded === undefined) {
            const map = this._read();
            const rec = map[this._entryId];
            this._recorded = rec ? JSON.stringify(rec) : null;
        }
        const record = tlsObservation(flags, cert, host);
        const json = JSON.stringify(record);
        if (json === this._recorded)
            return;
        this._recorded = json;
        const map = this._read();
        map[this._entryId] = record;
        this._write(map);
    }
}
