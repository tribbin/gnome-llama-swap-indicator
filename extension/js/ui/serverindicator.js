// One server's panel icon and menu: ServerIndicator with its state,
// polling, streams and gate orchestration; js/ui/indicatorview.js builds
// its widgets. A UI module: the gjs harness cannot load it and tests must
// not import it. extension.js keeps the manager and takes NAME from here
// for the configure button.

import GLib from 'gi://GLib';
import Soup from 'gi://Soup';
import { readConfig, writeConfig, displayName, urlParses,
         readReportedProxyHosts, writeReportedProxyHosts,
         readTlsObservations, writeTlsObservations } from '../io/config.js';
import { getKey, invalidate } from '../io/keyring.js';
import { blockDecision, hostFromUrl, isTrusted, trustDialogCopy,
         tlsCertReason, tlsTrustDialogCopy }
    from '../state/trust.js';
import { openRequest, tlsPeerState, tlsObservation, classifyTlsFailure }
    from '../io/route.js';
import { ProxyRecordCache, TlsRecordCache } from '../io/observations.js';
import { fetchModelMetrics } from '../io/metrics.js';
import { runningInfo, httpStatusInfo, nextStatus,
         nextStreamStatus, statusRows, touch, pollIntervalSec,
         PollGate } from '../state/pollstate.js';
import { inflightUpdate, ModelStatusTracker, modelStatusShapeOk }
    from '../state/streamstate.js';
import { EventStream } from '../io/stream.js';
import { LogStream } from '../io/logstream.js';
import { logState } from '../state/logstate.js';
import { applySlotSignal } from '../state/liveslots.js';
import { pruneUnloading } from '../state/unloadstate.js';
import { showTrustDialog } from './dialogs.js';
import { SharingControl } from './sharingcontrol.js';
import { IndicatorView } from './indicatorview.js';

export const NAME = 'llama-swap-indicator';

// Activity and in-flight events are rate-limited; supersession makes
// dropped triggers harmless, since the next attempt reads the freshest
// state anyway. Model-status snapshots bypass the limit: each accepted
// snapshot applies directly and reconciles with one poll, so a rapid
// stopping-to-stopped pair is never dropped.
const TRIGGER_MIN_INTERVAL_SEC = 1;

export class ServerIndicator {
    constructor(mgr, entry) {
        this._mgr = mgr;
        this._entry = entry;
        this._serverUrl = (entry.url || '').replace(/\/+$/, '');
        this.statusKey = `${NAME}:${entry.id}`;
        this._failStreak = 0;
        this._stream = null;
        this._streamDisabled = false;
        this._modelStatusShapeOk = true;
        this._snapshots = new ModelStatusTracker();
        this._inflightIds = new Set();
        this._repaintId = null;
        // One log stream per ready model, keyed by model id: a missing or
        // rejected log connection for one model must not disable another's.
        this._logStreams = new Map();
        // Per-slot live signals (parallel sessions are parallel slots);
        // the rules and key shape live in js/state/liveslots.js. Cleared
        // when no model is busy.
        this._liveSlots = new Map();
        // the last derived status (pollstate.js): prev for the next poll's
        // activity transitions, and the source for the unload model
        this._status = null;
        // Sharing control: the plan decides which rows exist, the state is
        // the last status read, and the timers are the slow 30 s refresh
        // plus the ~2 s post-click refresh.
        this._sharing = new SharingControl(entry, this._mgr,
            msg => this._log(msg), () => this._stopped);
        this._stopped = false;
        // _unloadPending serializes the unload POSTs (the shared session's
        // timeout swap is only race-free with one in flight); _unloading marks
        // the models whose chip reads "Unloading ..." until the server drops them.
        this._unloadPending = false;
        this._unloading = new Set();
        // Trusted-route gate state: _blocked is the rendered state (the
        // decision itself is re-resolved per poll, never cached); the
        // observation caches own the dconf shadows, so only real
        // transitions touch dconf.
        this._blocked = false;
        this._proxyCache = new ProxyRecordCache(
            () => readReportedProxyHosts(this._mgr.path),
            map => writeReportedProxyHosts(this._mgr.path, map),
            entry.id);
        // Certificate-gate state: _blockedKind tells the two gates apart
        // (the plaintext block lifts in place when the key is removed; the
        // certificate block lifts only on a rebuild, because re-evaluating
        // it needs a fresh handshake). _tlsLastErrors is the certificate
        // flags of the last observed /running handshake, and _tlsIssue the
        // details of the block that tripped it, for the approval dialog.
        this._blockedKind = 'plain';
        this._tlsLastErrors = null;
        this._tlsIssue = null;
        this._tlsCache = new TlsRecordCache(
            () => readTlsObservations(this._mgr.path),
            map => writeTlsObservations(this._mgr.path, map),
            entry.id);
        this._loggedRedirectHosts = new Set();
        // Polling: the gate tags attempts and supersedes them when a
        // snapshot applies; the heartbeat keeps the loop alive; the last
        // trigger rate-limits event polls.
        this._pollGate = new PollGate();
        this._heartbeatId = null;
        this._heartbeatInterval = null;
        this._lastTriggerAt = null;
        // one session for this server's polling; the short 2 s timeout
        // keeps a dead server from stalling the chain and backs it off quickly
        this._session = new Soup.Session();
        this._session.timeout = 2;
        this._view = new IndicatorView({
            entry,
            serverUrl: this._serverUrl,
            statusKey: this.statusKey,
            mgr: this._mgr,
            sharing: this._sharing,
            log: msg => this._log(msg),
            stopped: () => this._stopped,
            onApprove: kind => kind === 'plain'
                ? this._openTrustDialog() : this._openTlsTrustDialog(),
            onUnload: model => this._unloadModel(model),
        });
    }

    // The panel button, for the manager's addToStatusArea. The view keeps
    // the field private while giving the manager a public name.
    get button() {
        return this._view.button;
    }

    start() {
        // The heartbeat keeps the loop alive on its own; the first poll is
        // fired immediately so the rows fill in at once.
        this._retuneHeartbeat();
        this._pollOnce();
        this._sharing.start();
        // Repaint timer: ages the "last activity" text between polls without
        // a network round trip. Needed because the stream backstop poll can
        // be a minute wide while the rows still age every minute.
        this._repaintId = this._mgr.addTimeout(15, () => {
            this._repaint();
            return true;
        });
        // One SSE connection per server; the poll interval becomes a
        // slow backstop while it is connected (see _retuneHeartbeat).
        if (this._serverUrl && urlParses(this._serverUrl))
            this._startStream();
    }

    stop() {
        this._stopped = true;
        this._clearTimer('_heartbeatId');
        this._sharing.stop();
        this._clearTimer('_repaintId');
        if (this._stream) {
            this._stream.stop();
            this._stream = null;
        }
        this._stopLogs();
    }

    destroy() {
        this.stop();
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
        this._sharing.destroy();
        this._view.destroy();
        this._status = null;
    }

    // ---- plumbing --------------------------------------------------------

    _clearTimer(field) {
        if (!this[field])
            return false;
        GLib.source_remove(this[field]);
        this[field] = null;
        return true;
    }

    _log(msg) {
        log(`llama-swap-indicator: ${displayName(this._entry)}: ${msg}`);
    }

    // A network failure throws. An HTTP status, including 401 and 403, comes
    // back from msg.get_status() and is not an error.
    _httpGet(url, key, cb) {
        const req = openRequest('GET', url, key, this._mgr.trustedHosts);
        if (this._refuseRoute(req.blocked))
            return;
        if (!req.message) {
            cb(new Error('invalid URL: ' + url), null, 0, null);
            return;
        }
        const msg = req.message;
        this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null,
            (src, result) => {
                let err = null;
                let body = null;
                try {
                    const bytes = this._session.send_and_read_finish(result);
                    body = bytes ? new TextDecoder().decode(bytes.get_data())
                                 : '';
                } catch (e) {
                    err = e;
                }
                cb(err, body, msg.get_status(), tlsPeerState(msg));
            });
    }

    // Unload one model by id from its chip. The chip reads "Unloading ..."
    // from the click until the server drops the model, the sharing toggle's
    // pending-then-confirm pattern applied per model.
    _unloadModel(model) {
        if (!model || this._unloadPending)
            return;
        this._unloading.add(model);
        this._render();
        const url = `${this._serverUrl}/api/models/unload/` +
            encodeURIComponent(model);
        this._unloadPending = true;
        // Give the async keyring read a longer window (5 s) than the 2 s
        // poll timeout; the re-entry guard above blocks a racing second click.
        getKey(this._entry.keySlot, key => {
            if (this._stopped) {
                this._abortUnload(model);
                return;
            }
            // The gate applies to the unload POST like every other send: a
            // blocked entry gets no traffic and keeps the blocked state.
            const req = openRequest('POST', url, key, this._mgr.trustedHosts);
            if (this._refuseRoute(req.blocked)) {
                this._abortUnload(model);
                return;
            }
            if (!req.message) {
                // unparseable server url; nothing sane to send
                this._abortUnload(model);
                return;
            }
            const msg = req.message;
            const prev = this._session.timeout;
            this._session.timeout = 5;
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null,
                (src, result) => {
                    this._unloadPending = false;
                    // stop() can drop the session before this lands; only
                    // touch it while one is around
                    let ok = true;
                    if (this._session) {
                        this._session.timeout = prev;
                        try {
                            this._session.send_and_read_finish(result);
                            if (msg.get_status() < 200
                                    || msg.get_status() >= 300)
                                ok = false;
                        } catch (e) {
                            ok = false;
                            logError(e, 'llama-swap-indicator unload');
                        }
                    }
                    // Put the chip back if the unload did not take; a
                    // successful one is confirmed by the model leaving.
                    if (!ok)
                        this._abortUnload(model);
                    if (!this._stopped)
                        // Re-poll so the rows reflect the unload.
                        this._mgr.addTimeout(1, () => {
                            this._pollOnce();
                            return false;
                        });
                });
        });
    }

    // Clear a pending unload that could not be sent or did not take, so its
    // chip returns to "Unload <model>" and the user can retry.
    _abortUnload(model) {
        this._unloadPending = false;
        this._unloading.delete(model);
        if (!this._stopped)
            this._render();
    }

    _pruneUnloading() {
        if (!this._unloading.size)
            return;
        this._unloading = pruneUnloading(this._status?.models || [],
            this._unloading);
    }

    // ---- polling ---------------------------------------------------------

    // One independent poll attempt, tagged with the current generation: a
    // newer attempt supersedes an older one, so late callbacks of a
    // superseded attempt never apply. The loop does not depend on an
    // attempt completing; the heartbeat keeps firing.
    _pollOnce() {
        if (this._stopped)
            return;
        const gen = this._pollGate.begin();
        const url = this._serverUrl;
        if (!url) {
            this._apply({ kind: 'unconfigured' });
            return;
        }
        if (!urlParses(url)) {
            this._failStreak++;
            this._apply({ kind: 'bad-url' });
            return;
        }
        // The API key comes from the Secret Service for this server's slot,
        // read async and cached, so a poll does not hit D-Bus every time.
        getKey(this._entry.keySlot, key => {
            if (this._stopped || !this._pollGate.current(gen))
                return;
            // The decision needs key presence, so it runs inside the read.
            if (blockDecision(url, Boolean(key),
                    this._mgr.trustedHosts).blocked) {
                this._enterBlocked();
                return;
            }
            if (this._blocked) {
                if (this._blockedKind !== 'plain')
                    return;
                this._exitBlocked();
            }
            this._httpGet(url + '/running', key, (err, body, status, tls) => {
                if (this._stopped || !this._pollGate.current(gen))
                    return;
                this._failStreak = err ? this._failStreak + 1 : 0;
                // The server route's certificate state, accepted or not:
                // drives the menu warning badge, and the observation cache
                // the settings row badge and approval dialog read.
                if (tls) {
                    this._tlsLastErrors = tls.errors;
                    this._syncTlsRecord(tls.errors, tls.cert, tls.host);
                }
                if (err) {
                    const verdict = classifyTlsFailure(tls, url,
                        this._mgr.trustedHosts);
                    if (verdict.kind === 'block') {
                        this._enterTlsBlocked(tls);
                        return;
                    }
                    if (verdict.kind === 'redirect-reject')
                        this._logRedirectReject(verdict.host);
                    this._apply({ kind: 'down', url });
                    return;
                }
                const statusInfo = httpStatusInfo(status);
                if (statusInfo) {
                    if (statusInfo.kind === 'auth') {
                        // The key may have been replaced in the prefs process
                        // since this one cached it; drop this slot's cache so
                        // the next poll re-reads it and recovers without a
                        // toggle.
                        invalidate(this._entry.keySlot);
                    }
                    this._apply(statusInfo);
                    return;
                }
                // A 2xx body decides; an unparseable body reads as idle, as
                // it always has.
                let info = runningInfo(body) || { kind: 'idle' };
                if (info.kind !== 'models') {
                    // No model runs, so the server reports no proxy: drop
                    // any recorded untrusted proxy host for this entry.
                    this._syncProxyRecord(null);
                    this._apply(info);
                    return;
                }
                // The proxy fallback carries the key, so the gate applies to
                // every reported proxy host; the observation cache holds one
                // host, so the first blocked one in sorted order stands in.
                const proxyBlockedFor = m => Boolean(key) && blockDecision(
                    m.proxy, true, this._mgr.trustedHosts).blocked;
                const blockedHost = info.models
                    .filter(m => m.kind === 'ready' && proxyBlockedFor(m))
                    .map(m => hostFromUrl(m.proxy))[0] || null;
                this._syncProxyRecord(blockedHost);
                // Loading and unloading models have no proxy yet.
                const readyModels = info.models.filter(m => m.kind === 'ready');
                if (!readyModels.length) {
                    this._apply(info);
                    return;
                }
                let pending = readyModels.length;
                const allDone = () => {
                    if (--pending > 0)
                        return;
                    if (this._stopped || !this._pollGate.current(gen))
                        return;
                    this._apply(info);
                };
                const isStale = () => this._stopped
                    || !this._pollGate.current(gen);
                for (const m of readyModels)
                    fetchModelMetrics({
                        get: (u, k, cb) => this._httpGet(u, k, cb),
                        isStale,
                        serverUrl: url,
                        key,
                        m,
                        proxyBlocked: proxyBlockedFor(m),
                        onDone: allDone,
                    });
            });
        });
    }

    // Re-arm the heartbeat at the interval the state calls for (see
    // pollIntervalSec). Runs after every applied result and on stream state
    // changes; poll results never re-arm the timer itself.
    _retuneHeartbeat() {
        if (this._stopped || this._blocked)
            return;
        const streamOk = Boolean(this._stream) && !this._streamDisabled
            && this._stream.healthy && this._modelStatusShapeOk;
        const models = (this._status && this._status.models) || [];
        const interval = pollIntervalSec(
            models.some(m => m.busy), streamOk,
            this._failStreak, this._mgr.pollSeconds,
            models.some(m => m.kind === 'unloading'));
        if (interval === this._heartbeatInterval)
            return;
        this._heartbeatInterval = interval;
        if (this._heartbeatId)
            GLib.source_remove(this._heartbeatId);
        this._heartbeatId = this._mgr.addTimeout(interval, () => {
            this._pollOnce();
            return true;
        });
    }

    // An event wants a poll now, rate-limited so a burst cannot stack
    // attempts.
    _triggerPoll() {
        if (this._stopped)
            return;
        const now = Date.now() / 1000;
        if (this._lastTriggerAt !== null &&
                now - this._lastTriggerAt < TRIGGER_MIN_INTERVAL_SEC)
            return;
        this._lastTriggerAt = now;
        this._pollOnce();
    }

    // ---- trusted-route gate ----------------------------------------------

    _syncProxyRecord(host) {
        this._proxyCache.sync(host, msg => this._log(msg));
    }

    _syncTlsRecord(flags, cert, host) {
        this._tlsCache.sync(flags, cert, host);
    }

    // One journal line per host per indicator: a route that redirects
    // somewhere the certificate gate did not accept is actionable, not a
    // per-poll diagnostic.
    _logRedirectReject(host) {
        if (!host || this._loggedRedirectHosts.has(host))
            return;
        this._loggedRedirectHosts.add(host);
        this._log(`route redirected to ${host}, whose certificate is not `
            + 'trusted and was not accepted');
    }

    // Plaintext refusal is `true`. `resume` is an HTTPS host whose
    // unverified certificate this process already accepted: do not send,
    // or glib-networking will resume and skip the certificate handler.
    _refuseRoute(why) {
        if (!why || this._stopped)
            return false;
        if (why === 'resume')
            this._enterResumeBlocked();
        else
            this._enterBlocked();
        return true;
    }

    // The gate blocks this entry: stop every outbound path and render the
    // blocked state. Nothing is scheduled here; the block lifts per the
    // _blockedKind rule (constructor). notice names what tripped the gate
    // (the plaintext default or the certificate reason), and kind records
    // which gate it was for the lift rules.
    _enterBlocked(notice, kind) {
        if (this._blocked)
            return;
        this._blocked = true;
        this._blockedKind = kind || 'plain';
        if (this._clearTimer('_heartbeatId'))
            this._heartbeatInterval = null;
        this._clearTimer('_repaintId');
        if (this._stream) {
            this._stream.stop();
            this._stream = null;
        }
        this._stopLogs();
        // A blocked server reports nothing: drop any recorded proxy host.
        this._syncProxyRecord(null);
        this._status = null;
        this._view.showBlockedState(notice, this._tlsLastErrors);
    }

    // The gate no longer blocks (the key was removed, so the route is now
    // keyless): restore the rows and the loops. The poll that lifted the
    // block continues into its normal result path and refreshes the status
    // text; the repaint timer is the backstop for anything that does not.
    _exitBlocked() {
        this._blocked = false;
        this._view.restoreRows();
        this._retuneHeartbeat();
        if (!this._repaintId) {
            this._repaintId = this._mgr.addTimeout(15, () => {
                this._repaint();
                return true;
            });
        }
        if (this._serverUrl && urlParses(this._serverUrl) && !this._stream)
            this._startStream();
    }

    // The approval dialog for this entry's host, from the plaintext
    // gate's blocked menu.
    _openTrustDialog() {
        const host = hostFromUrl(this._serverUrl);
        if (!host)
            return;
        showTrustDialog(
            trustDialogCopy(host, `Server URL: ${this._serverUrl}`),
            () => this._addTrustedHost(host));
    }

    // Add the host to the trusted list, deduplicated case-insensitively.
    // Confirming either dialog lands here: a structural change; the
    // manager's onChange rebuilds the panel and the entry comes back.
    _addTrustedHost(host) {
        const list = readConfig(this._mgr.path).trustedHosts || [];
        const h = (host || '').toLowerCase();
        if (!h || isTrusted(h, list))
            return;
        writeConfig(this._mgr.path, { trustedHosts: [...list, h] });
    }

    // ---- certificate gate -------------------------------------------------

    // Forget after this process accepted the certificate. The live
    // handshake will not run again; the stored observation still has the
    // reason and the certificate fields.
    _enterResumeBlocked() {
        const host = hostFromUrl(this._serverUrl);
        const rec = readTlsObservations(this._mgr.path)[this._entry.id];
        const same = rec && rec.host === host ? rec : null;
        this._enterTlsBlocked({
            errors: same && same.flags ? same.flags : 1,
            cert: null,
            host,
            subject: same ? same.subject : null,
            issuer: same ? same.issuer : null,
            notAfter: same ? same.notAfter : null,
        });
    }

    // The plaintext block's state, with the certificate reason.
    _enterTlsBlocked(tls) {
        if (this._blocked)
            return;
        const host = hostFromUrl(this._serverUrl);
        if (!host) {
            // Nothing to approve: fall back to the plain failure.
            this._apply({ kind: 'down', url: this._serverUrl });
            return;
        }
        const info = tlsCertReason(tls.errors);
        const reason = info.reason || 'unknown error';
        const obs = tlsObservation(tls.errors, tls.cert, tls.host);
        this._tlsIssue = {
            reason,
            subject: obs.subject || tls.subject || null,
            issuer: obs.issuer || tls.issuer || null,
            notAfter: obs.notAfter || tls.notAfter || null,
        };
        // The notice breaks after the reason: St.Label's internal
        // ClutterText renders \n as a line break (single-line mode is
        // off), so the menu row shows the two sentences on two lines.
        this._enterBlocked(
            `Certificate not trusted (${reason}).\n`
            + 'This route needs your approval.',
            'tls');
        // One journal line per block, like the skipped-proxy line: a
        // blocked entry does not re-poll, so this cannot flood.
        this._log(`blocked: certificate not trusted (${reason}); `
            + 'approve the route in the server menu');
    }

    // The warning row for an approved host whose certificate still carries
    // a problem other than an unknown CA. Driven by the last observed
    // /running handshake, so a certificate that later becomes valid clears
    // the row. No row exists on a plain-HTTP entry (the plaintext badge is
    // a different one) or before the first certificate observation.
    // The certificate approval dialog for this entry's host, from the
    // certificate gate's blocked menu: it names the certificate the
    // handshake presented and what approving means.
    _openTlsTrustDialog() {
        const host = hostFromUrl(this._serverUrl);
        if (!host)
            return;
        const issue = this._tlsIssue || {};
        // The shared trusted list: the certificate endorsement and the
        // plaintext approval are one host-level vouch.
        showTrustDialog(
            tlsTrustDialogCopy(host, `Server URL: ${this._serverUrl}`,
                { subject: issue.subject || null,
                  issuer: issue.issuer || null,
                  notAfter: issue.notAfter || null },
                issue.reason),
            () => this._addTrustedHost(host));
    }

    // Derive the new status from a poll result and render it. The status
    // object is the prev for the next poll's transitions and the unload source.
    _apply(info) {
        if (this._stopped || this._blocked)
            return;
        this._status = nextStatus(this._status, info, Date.now() / 1000);
        if (!this._status.models.some(m => m.busy))
            this._liveSlots.clear();
        this._syncLog();
        this._pruneUnloading();
        this._render();
        this._retuneHeartbeat();
    }

    // Apply one accepted stream snapshot: the display follows the stream at
    // once, and every in-flight poll attempt is superseded first, so a late
    // /running reply cannot overwrite the newer snapshot. The reconciliation
    // poll that follows fills in what a snapshot does not carry: metrics,
    // the proxy address, and transport, auth and HTTP errors.
    _applyStream(info) {
        if (this._stopped || this._blocked)
            return;
        this._pollGate.invalidate();
        this._status = nextStreamStatus(this._status, info,
            Date.now() / 1000);
        if (!this._status.models.some(m => m.busy))
            this._liveSlots.clear();
        this._syncLog();
        this._pruneUnloading();
        this._render();
        this._retuneHeartbeat();
        this._pollOnce();
    }

    // Render the current status (rows + icon) without deriving a new one.
    _render() {
        if (this._stopped || this._blocked || !this._status)
            return;
        this._view.syncTlsBadge(this._tlsLastErrors, this._blocked);
        const rows = statusRows(this._status, displayName(this._entry),
            [...this._liveSlots.values()]);
        this._view.applyRows(rows, this._unloading);
        this._view.setIcon(rows.icon);
    }

    // ---- event stream ----------------------------------------------------

    // Open the server's /api/events connection; the key is re-read on every
    // (re)connect, so a key changed in the prefs is picked up on reconnect.
    // A 404 (older llama-swap) disables the stream, leaving plain polling.
    _startStream() {
        if (this._blocked)
            return;
        this._stream = new EventStream(this._serverUrl, {
            getKey: cb => getKey(this._entry.keySlot, cb),
            trustedHosts: this._mgr.trustedHosts,
            onBlocked: why => this._refuseRoute(why),
            addTimeout: (sec, cb) => this._mgr.addTimeout(sec, cb),
            onEvent: (type, data) => this._onStreamEvent(type, data),
            // The stream state sets the heartbeat interval on every change.
            // A close (server restart, network drop, revoked key) is the
            // fastest down signal there is, so a close polls at once to
            // find out instead of assuming the server is down.
            onOpen: () => {
                // The (re)connect's initial snapshot resyncs the server's
                // state and must apply even when it matches the last
                // signature; see ModelStatusTracker.
                this._snapshots.reset();
                this._retuneHeartbeat();
                this._triggerPoll();
            },
            onClose: () => {
                this._retuneHeartbeat();
                this._triggerPoll();
            },
            onUnsupported: () => {
                this._streamDisabled = true;
                this._retuneHeartbeat();
                this._log('server has no /api/events; polling only');
            },
        });
        this._stream.start();
    }

    // Activity and in-flight events still mean "re-read the metrics",
    // rate-limited because they fire per request.
    _onStreamEvent(type, data) {
        if (this._stopped)
            return;
        if (type === 'modelStatus') {
            this._noteModelStatusShape(modelStatusShapeOk(data));
            if (!this._modelStatusShapeOk)
                return;
            const info = this._snapshots.accept(data);
            if (info)
                this._applyStream(info);
            return;
        }
        if (type === 'activity' || type === 'inflight') {
            // inflight upserts/removals are request arrivals and completions,
            // activity fires after each request; either way, re-read metrics.
            if (type === 'inflight') {
                this._inflightIds = inflightUpdate(this._inflightIds, data);
                // Live state is per slot and cleared by the log stream, not
                // by inflight IDs: clearing here would blank the other
                // parallel sessions' rows until their next log line.
                if (!data || data.operation === 'snapshot')
                    return;
            }
            this._triggerPoll();
        }
    }

    // Remember whether modelStatus payloads are still arrays. The first
    // non-array drops the slow poll backstop and polls at once, so a shape
    // change is not stuck behind the 60 s timer. An array restores the
    // backstop; the snapshot that follows applies on its own.
    _noteModelStatusShape(ok) {
        if (this._modelStatusShapeOk === ok)
            return;
        this._modelStatusShapeOk = ok;
        this._retuneHeartbeat();
        if (ok)
            return;
        this._log('modelStatus payload is not an array; '
            + 'polling at the configured interval');
        this._triggerPoll();
    }

    // An API key changed in the prefs process (the manager dropped the
    // keyring cache first): poll at once so the new key is picked up without
    // waiting for the next scheduled poll.
    keyChanged() {
        this._stopLogs();
        this._syncLog();
        this._pollOnce();
    }

    _stopLogs() {
        for (const stream of this._logStreams.values())
            stream.stop();
        this._logStreams.clear();
        this._liveSlots.clear();
    }

    _syncLog() {
        // The log stream is an outbound route: never open one while the
        // gate blocks this entry (a late _apply could otherwise reach it).
        if (this._blocked) {
            this._stopLogs();
            return;
        }
        const ready = new Set(((this._status && this._status.models) || [])
            .filter(m => m.kind === 'ready' && m.model)
            .map(m => m.model));
        for (const [model, stream] of [...this._logStreams]) {
            if (!ready.has(model)) {
                stream.stop();
                this._logStreams.delete(model);
            }
        }
        for (const model of ready) {
            if (this._logStreams.has(model))
                continue;
            // ?no-history avoids the endpoint's buffered log replay. A timed
            // ignore window lost real prefill updates near connection startup.
            const url = `${this._serverUrl}/logs/stream/` +
                model.split('/').map(encodeURIComponent).join('/') + '?no-history';
            const stream = new LogStream(url, {
                getKey: cb => getKey(this._entry.keySlot, cb),
                addTimeout: (sec, cb) => this._mgr.addTimeout(sec, cb),
                onLine: line => this._onLogLine(model, line),
                trustedHosts: this._mgr.trustedHosts,
                onBlocked: why => this._refuseRoute(why),
            });
            this._logStreams.set(model, stream);
            stream.start();
        }
    }

    _onLogLine(model, line) {
        if (this._stopped || this._blocked || !this._status)
            return;
        // Live state belongs to a busy model only; idle ones are dropped.
        const m = this._status.models.find(x => x.model === model);
        if (!m || !m.busy)
            return;
        const signal = logState(line);
        if (!signal)
            return;
        const now = Date.now() / 1000;
        applySlotSignal(this._liveSlots, model, signal, now);
        this._status = touch(this._status, now);
        this._render();
    }

    // Age the "last activity" text without a network round trip.
    _repaint() {
        if (this._stopped || !this._status)
            return;
        this._status = touch(this._status, Date.now() / 1000);
        this._render();
    }
}
