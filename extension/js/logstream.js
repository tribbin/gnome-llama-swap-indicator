// One plain-text log connection for the model currently running on a server.
// Only complete UTF-8 lines are decoded; an old server without this endpoint,
// or one that rejects the key (401/403, which retrying cannot fix), simply
// leaves the normal metrics polling in charge of the status row. A key change
// or a model change rebuilds the stream with the current key.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';
import { backoffMs, STREAM_SESSION_TIMEOUT_S } from './streamstate.js';
import { openRequest } from './route.js';

export class LogStream {
    // opts matches EventStream: getKey, addTimeout, onLine, sessionTimeoutS,
    // trustedHosts, onBlocked. onBlocked(why) runs when the gate refuses
    // the route. Tests omit trustedHosts; loopback keyless is
    // not blocked.
    constructor(url, opts) {
        const o = opts || {};
        this._url = url;
        this._getKey = o.getKey;
        this._addTimeout = o.addTimeout;
        this._onLine = o.onLine;
        this._trustedHosts = o.trustedHosts;
        this._onBlocked = o.onBlocked || null;
        this._sessionTimeoutS = o.sessionTimeoutS || STREAM_SESSION_TIMEOUT_S;
        this._stopped = false;
        this._unsupported = false;
        this._retries = 0;
        this._timer = null;
        this._session = null;
        this._cancellable = null;
        this._buf = new Uint8Array(0);
    }

    start() {
        this._connect();
    }

    stop() {
        this._stopped = true;
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = null;
        }
        if (this._cancellable)
            this._cancellable.cancel();
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
    }

    _connect() {
        if (this._stopped || this._unsupported)
            return;
        this._getKey(key => {
            if (this._stopped)
                return;
            const req = openRequest('GET', this._url, key, this._trustedHosts);
            if (req.blocked) {
                if (this._onBlocked)
                    this._onBlocked(req.blocked);
                return;
            }
            if (!req.message) {
                this._unsupported = true;
                return;
            }
            const msg = req.message;
            const session = this._session = new Soup.Session();
            session.timeout = this._sessionTimeoutS;
            const cancellable = this._cancellable = new Gio.Cancellable();
            this._buf = new Uint8Array(0);
            session.send_async(msg, GLib.PRIORITY_DEFAULT, cancellable,
                (src, result) => {
                    if (this._stopped || this._session !== session)
                        return;
                    let stream;
                    try {
                        stream = src.send_finish(result);
                    } catch (e) {
                        this._closed();
                        return;
                    }
                    if (msg.get_status() === 404 || msg.get_status() === 401
                            || msg.get_status() === 403) {
                        // Missing endpoint (older llama-swap) or invalid key:
                        // retrying cannot help. A key or model change rebuilds
                        // the LogStream with the current key.
                        this._unsupported = true;
                        this._closed();
                    } else if (msg.get_status() !== 200) {
                        this._closed();
                    } else {
                        this._retries = 0;
                        this._read(stream, session, cancellable);
                    }
                });
        });
    }

    _read(stream, session, cancellable) {
        stream.read_bytes_async(16384, GLib.PRIORITY_DEFAULT, cancellable,
            (src, result) => {
                if (this._stopped || this._session !== session)
                    return;
                let bytes;
                try {
                    bytes = src.read_bytes_finish(result).get_data();
                } catch (e) {
                    this._closed();
                    return;
                }
                if (!bytes || bytes.length === 0) {
                    this._closed();
                    return;
                }
                const chunk = bytes instanceof Uint8Array ? bytes
                    : new Uint8Array(bytes);
                const buf = new Uint8Array(this._buf.length + chunk.length);
                buf.set(this._buf);
                buf.set(chunk, this._buf.length);
                let start = 0;
                for (let i = 0; i < buf.length; i++) {
                    if (buf[i] !== 10)
                        continue;
                    const line = new TextDecoder().decode(buf.subarray(start, i));
                    if (line.includes('progress =') || line.includes('tg_3s ='))
                        this._onLine(line);
                    start = i + 1;
                }
                this._buf = buf.subarray(start);
                // A malformed log line must not grow the shell without bound.
                if (this._buf.length > 65536)
                    this._buf = new Uint8Array(0);
                if (!this._stopped && this._session === session)
                    this._read(stream, session, cancellable);
            });
    }

    _closed() {
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
        if (this._stopped || this._unsupported)
            return;
        const delay = backoffMs(this._retries++) / 1000;
        this._timer = this._addTimeout(delay, () => {
            this._timer = null;
            this._connect();
            return false;
        });
    }
}
