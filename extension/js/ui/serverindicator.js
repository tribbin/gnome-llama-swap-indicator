// One server's panel icon and menu: ServerIndicator composes the view,
// the sharing control and the model-status controller, and owns the
// lifecycle and the approval dialogs. A UI module: the gjs harness cannot
// load it and tests must not import it. extension.js keeps the manager
// and takes NAME from here for the configure button.

import { displayName } from '../io/config.js';
import { hostFromUrl, trustDialogCopy, tlsTrustDialogCopy,
         ownerTrustNote } from '../state/trust.js';
import { gettext as _ }
    from 'resource:///org/gnome/shell/extensions/extension.js';
import { showTrustDialog } from './dialogs.js';
import { SharingControl } from './sharingcontrol.js';
import { IndicatorView } from './indicatorview.js';
import { StatusController } from '../io/statuscontroller.js';

export const NAME = 'llama-swap-indicator';

export class ServerIndicator {
    constructor(mgr, entry) {
        this._mgr = mgr;
        this._entry = entry;
        this._serverUrl = (entry.url || '').replace(/\/+$/, '');
        this.statusKey = `${NAME}:${entry.id}`;
        this._stopped = false;
        // Sharing control: the plan decides which rows exist, the state is
        // the last status read, and the timers are the slow 30 s refresh
        // plus the ~2 s post-click refresh.
        this._sharing = new SharingControl(entry, this._mgr,
            msg => this._log(msg), () => this._stopped);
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
            onUnload: model => this._controller.unloadModel(model),
        });
        this._controller = new StatusController({
            mgr: this._mgr,
            entry,
            serverUrl: this._serverUrl,
            view: this._view,
            log: msg => this._log(msg),
            stopped: () => this._stopped,
        });
    }

    // The panel button, for the manager's addToStatusArea. The view keeps
    // the field private while giving the manager a public name.
    get button() {
        return this._view.button;
    }

    start() {
        this._controller.start();
        this._sharing.start();
    }

    stop() {
        this._stopped = true;
        this._controller.stop();
        this._sharing.stop();
    }

    destroy() {
        this.stop();
        this._sharing.destroy();
        this._view.destroy();
        this._controller.destroy();
    }

    keyChanged() {
        this._controller.keyChanged();
    }

    _log(msg) {
        log(`llama-swap-indicator: ${displayName(this._entry)}: ${msg}`);
    }

    // The approval dialog for this entry's host, from the plaintext
    // gate's blocked menu.
    _openTrustDialog() {
        const host = hostFromUrl(this._serverUrl);
        if (!host)
            return;
        showTrustDialog(
            trustDialogCopy(host, `${_('Server URL')}: ${this._serverUrl}`,
                _, ownerTrustNote(_)),
            () => this._controller.addTrustedHost(host));
    }

    // The certificate approval dialog for this entry's host, from the
    // certificate gate's blocked menu: it names the certificate the
    // handshake presented and what approving means.
    _openTlsTrustDialog() {
        const host = hostFromUrl(this._serverUrl);
        if (!host)
            return;
        const issue = this._controller.tlsIssue || {};
        // The shared trusted list: the certificate endorsement and the
        // plaintext approval are one host-level vouch.
        showTrustDialog(
            tlsTrustDialogCopy(host, `${_('Server URL')}: ${this._serverUrl}`,
                { subject: issue.subject || null,
                  issuer: issue.issuer || null,
                  notAfter: issue.notAfter || null },
                issue.reason, _),
            () => this._controller.addTrustedHost(host));
    }
}
