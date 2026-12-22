// Shell-side server-sent-events connection for one llama-swap server.
//
// The design is stream-first: this module owns one SSE connection to
// <server>/api/events and turns push events into callbacks; extension.js
// applies the modelStatus snapshots directly and decides what to re-poll.
// No rendering or derivation here (streamstate.js for the wire format and
// snapshot decisions, pollstate.js for the state machine).
//
// Lifecycle: the key is re-read on every (re)connect via opts.getKey; any
// close schedules a reconnect with the streamstate.js backoff (the server's
// initial snapshot resyncs everything, so a reconnect is also a full
// refresh); a 404 reports opts.onUnsupported once and stops retrying
// (older llama-swap has no /api/events; interval polling remains).
//
// The session lifetime is bounded (STREAM_SESSION_TIMEOUT_S): a connection
// that dies silently produces no error and no EOF, so the timeout cancels
// the message and the reconnect resyncs instead of the read hanging forever.
//
// One trap:
// - This GJS build's TextDecoder rejects the `stream` option, so a chunk
//   boundary inside a multi-byte character would garble it. The read loop
//   therefore buffers raw bytes and decodes only complete SSE blocks (a
//   block ends at a blank line; a UTF-8 continuation byte can never be 0x0A,
//   so a block boundary can never fall inside a multi-byte character).
//
// gi://Soup here is libsoup 3: the only typelib installed is
// Soup-3.0.typelib. This GJS build binds send_async in the four-argument
// (msg, io_priority, cancellable, callback) form.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';
import { splitSse, parseEnvelope, backoffMs,
         STREAM_SESSION_TIMEOUT_S } from './streamstate.js';
import { openRequest } from './route.js';

// Append b to a, returning a new buffer. get_data() yields a Uint8Array on
// this build; the guard keeps a plain ArrayBuffer working too.
function appendBytes(a, b) {
    const chunk = (b instanceof Uint8Array) ? b : new Uint8Array(b);
    const out = new Uint8Array(a.length + chunk.length);
    out.set(a, 0);
    out.set(chunk, a.length);
    return out;
}

// The same 64 KiB cap logstream.js applies: a server that never closes a
// block would otherwise grow the buffer without bound.
const BUFFER_CAP = 65536;

export class EventStream {
    // url: the server base URL (trailing slashes trimmed here). opts:
    //   getKey(cb)          cb(key) with the API key string or null
    //   trustedHosts        trusted-host list for the gates in route.js
    //   onBlocked(why)      the gate refused this connect (`true` or
    //                       'resume')
    //   addTimeout(sec, cb) manager timer helper, seconds
    //   sessionTimeoutS     session lifetime override in seconds (tests)
    //   onEvent(type, data) one parsed event
    //   onOpen()            the stream is open (initial snapshot follows)
    //   onClose(err)        the stream closed or failed to open (err or null)
    //   onUnsupported()     the server has no /api/events (404); stop retrying
    constructor(url, opts) {
        this._url = (url || '').replace(/\/+$/, '') + '/api/events';
        this._opts = opts || {};
        this._session = null;
        this._cancellable = null;
        this._reconnectId = null;
        this._retries = 0;
        this._stopped = false;
        this._unsupported = false;
        this._buf = new Uint8Array(0);
        this._decoder = new TextDecoder();
        this._healthy = false;
        // One cap journal line per instance (see _read).
        this._capReported = false;
    }

    // Whether the connection is open right now. extension.js uses this to
    // decide between the slow backstop poll and the configured interval.
    get healthy() {
        return this._healthy;
    }

    // Whether the server answered 404: no stream exists, stop trying.
    get unsupported() {
        return this._unsupported;
    }

    start() {
        this._stopped = false;
        this._connect();
    }

    // Idempotent. Cancels the read, aborts the session, drops the reconnect
    // timer. Safe to call from stop() and destroy().
    stop() {
        this._stopped = true;
        this._healthy = false;
        if (this._reconnectId) {
            GLib.source_remove(this._reconnectId);
            this._reconnectId = null;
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
        // A fresh session and decoder per attempt: the previous one is dead
        // or aborted, and the buffer must not carry a partial frame across.
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
        this._buf = new Uint8Array(0);
        const getKey = this._opts.getKey;
        if (!getKey)
            return;
        getKey(key => {
            if (this._stopped || this._unsupported)
                return;
            const req = openRequest('GET', this._url, key,
                this._opts.trustedHosts);
            if (req.blocked) {
                // The indicator renders the block and restarts this stream
                // when the route is allowed again. Do not reconnect meanwhile.
                if (this._opts.onBlocked)
                    this._opts.onBlocked(req.blocked);
                return;
            }
            if (!req.message) {
                // Unparseable URL: the poll loop reports bad-url; nothing to
                // stream. Stop rather than spin.
                this._unsupported = true;
                this._reportUnsupported();
                return;
            }
            const session = this._session = new Soup.Session();
            // Bounded lifetime (see STREAM_SESSION_TIMEOUT_S).
            session.timeout = this._opts.sessionTimeoutS
                || STREAM_SESSION_TIMEOUT_S;
            const msg = req.message;
            this._cancellable = new Gio.Cancellable();
            session.send_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable,
                (src, result) => {
                    if (this._stopped)
                        return;
                    let stream = null;
                    try {
                        stream = src.send_finish(result);
                    } catch (e) {
                        this._failedConnect(e);
                        return;
                    }
                    const status = msg.get_status();
                    if (status === 404) {
                        // Older llama-swap without the events endpoint.
                        this._unsupported = true;
                        this._dropSession();
                        this._reportUnsupported();
                        return;
                    }
                    if (status !== 200) {
                        // 401/403 (key revoked or rotated) or anything else:
                        // treat as a failed connect; the poll loop owns the
                        // auth row, and the reconnect re-reads the key.
                        this._failedConnect(new Error('HTTP ' + status));
                        return;
                    }
                    this._healthy = true;
                    this._retries = 0;
                    if (this._opts.onOpen)
                        this._opts.onOpen();
                    this._read(stream);
                });
        });
    }

    _dropSession() {
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
    }

    _failedConnect(err) {
        this._healthy = false;
        this._dropSession();
        if (this._opts.onClose)
            this._opts.onClose(err);
        this._scheduleReconnect();
    }

    // Read loop: accumulate decoded text, split complete SSE frames out of
    // it, dispatch each envelope. Any error or EOF ends the stream and
    // schedules a reconnect.
    _read(stream) {
        if (this._stopped)
            return;
        stream.read_bytes_async(16384, GLib.PRIORITY_DEFAULT, this._cancellable,
            (st, result) => {
                if (this._stopped)
                    return;
                let data;
                try {
                    data = st.read_bytes_finish(result).get_data();
                } catch (e) {
                    this._closed(e);
                    return;
                }
                if (!data || data.length === 0) {
                    this._closed(null);
                    return;
                }
                this._buf = appendBytes(this._buf, data);
                // Decode and dispatch only complete blocks; the partial tail
                // waits in the byte buffer for the next read.
                const end = this._findBlockEnd(this._buf);
                if (end !== -1) {
                    const complete = this._buf.subarray(0, end);
                    this._buf = this._buf.subarray(end);
                    const split = splitSse(this._decoder.decode(complete), '');
                    for (const message of split.messages) {
                        const env = parseEnvelope(message);
                        if (env && this._opts.onEvent)
                            this._opts.onEvent(env.type, env.data);
                    }
                }
                // Cap the partial tail; dispatch ran first so well-formed
                // data is never lost. One journal line per instance keeps a
                // misbehaving server diagnosable without flooding the log.
                if (this._buf.length > BUFFER_CAP) {
                    this._buf = new Uint8Array(0);
                    if (!this._capReported) {
                        this._capReported = true;
                        log(`llama-swap-indicator: ${this._url}: event stream `
                            + 'buffer over 64 KiB; dropped an unterminated '
                            + 'block');
                    }
                }
                this._read(stream);
            });
    }

    // The end offset of the last complete SSE block in buf (just past its
    // closing blank line), or -1 when the buffer holds no complete block.
    // Accepts LF LF and CRLF CRLF separators; llama-swap writes the former.
    _findBlockEnd(buf) {
        for (let i = buf.length - 1; i >= 1; i--) {
            if (buf[i] === 0x0A && buf[i - 1] === 0x0A)
                return i + 1;
        }
        for (let i = buf.length - 1; i >= 3; i--) {
            if (buf[i] === 0x0A && buf[i - 1] === 0x0D
                    && buf[i - 2] === 0x0A && buf[i - 3] === 0x0D)
                return i + 1;
        }
        return -1;
    }

    _closed(err) {
        if (this._stopped)
            return;
        this._healthy = false;
        this._dropSession();
        if (this._opts.onClose)
            this._opts.onClose(err);
        this._scheduleReconnect();
    }

    _scheduleReconnect() {
        if (this._stopped || this._unsupported || this._reconnectId)
            return;
        const delay = backoffMs(this._retries);
        this._retries++;
        this._reconnectId = this._opts.addTimeout(delay / 1000, () => {
            this._reconnectId = null;
            this._connect();
            return false;
        });
    }

    _reportUnsupported() {
        if (this._opts.onUnsupported)
            this._opts.onUnsupported();
    }
}
