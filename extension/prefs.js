// Prefs for the llama-swap indicator, a separate process from the shell.
// Settings go through config.js, API keys through keyring.js. Structural
// edits write dconf immediately; field edits are debounced so the panel
// does not rebuild on every keystroke. A blocked server row comes from
// js/trust.js and the shell's tls-observations record.
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import { readConfig, writeConfig, normalizeEntry, displayName, urlParses,
         bumpKeyGeneration, readReportedProxyHosts,
         writeReportedProxyHosts, readTlsObservations, onChange }
    from './js/io/config.js';
import { getKey, setKey, clearKey } from './js/io/keyring.js';
import { isTrusted, blockDecision, hostFromUrl, trustDialogCopy,
         isHttpsUrl, tlsCertReason, tlsTrustDialogCopy, ownerTrustNote }
    from './js/state/trust.js';
import { fmt } from './js/state/fmt.js';

// Pure reorder: the new list after moving the item at fromIndex to sit
// immediately before (insertBefore true) or after toIndex. Exported so the
// headless prefs test can exercise it (a real drag cannot be simulated
// headlessly). Kept free of config and widget calls on purpose.
export function computeReorder(list, fromIndex, toIndex, insertBefore) {
    const out = list.slice();
    const item = out.splice(fromIndex, 1)[0];
    // After removing the dragged item, the target's index shifts down by one if
    // it sat after the dragged one.
    const toAdj = (fromIndex < toIndex) ? toIndex - 1 : toIndex;
    const insertIdx = insertBefore ? toAdj : toAdj + 1;
    out.splice(insertIdx, 0, item);
    return out;
}

// The drop-hint CSS is display-global, so register it only once even if the
// dialog is filled more than once in the same process.
let dropHintCssAdded = false;
// Same for the plaintext-warning tint.
let warnTintCssAdded = false;
// Same for the sharing card and arrow.
let sharingCssAdded = false;

// The expander arrow is a template child; find it by its CSS class
// rather than reaching into privates. Returns null when the tree holds
// no arrow.
function findArrowImage(widget) {
    if (widget.get_css_classes().includes('expander-row-arrow'))
        return widget;
    for (let c = widget.get_first_child(); c; c = c.get_next_sibling()) {
        const found = findArrowImage(c);
        if (found)
            return found;
    }
    return null;
}

export default class LlamaSwapIndicatorPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const extPath = this.path;
        const cfg = readConfig(extPath);
        // local working copy; the rows mutate these entries and the whole list
        // is written back on every change
        const servers = cfg.servers.map(normalizeEntry);
        // The trusted-host list is a separate structural key: approvals and
        // forgets write it immediately, unlike the debounced field edits.
        let trustedHosts = cfg.trustedHosts || [];

        const page = new Adw.PreferencesPage();

        // ---- Servers ------------------------------------------------------
        // "Add server" is the last item of the list, not a header button: it
        // reads as the row that turns into a new server. Re-appended after
        // the rows on every render so it stays at the bottom.
        const addBtn = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            label: _('Add server'),
        });
        addBtn.add_css_class('flat');
        addBtn.set_margin_top(6);
        addBtn.halign = Gtk.Align.FILL;

        const serverGroup = new Adw.PreferencesGroup({
            title: _('Servers'),
            description: _('One panel icon per enabled server, in this '
                + 'order. Drag the handle on the left to reorder.'),
        });
        page.add(serverGroup);

        // All rows currently in serverGroup. Structural changes rebuild them;
        // field edits mutate the entries in place so focus is not lost.
        let serverRows = [];
        // The entry ids of serverRows, in order. renderServers pairs each old
        // row with its id here, so the expanded state survives a rebuild even
        // when the list was mutated first, as remove() does.
        let serverRowIds = [];
        // The entry to expand after the next render, set by addServer so a
        // new server opens ready to fill in.
        let expandId = null;

        // ---- trusted-route gate -------------------------------------------

        // Per-row route widgets, keyed by entry id, refilled on every
        // renderServers so a re-render never leaves a stale handle.
        const routeStates = new Map();

        // Set one server row's badges, approve button and gray title from
        // the gate decisions. In place, never a re-render: a key edit or
        // URL edit must not drop focus out of the entry. st.mode records
        // which gate blocks the row ('plain', 'tls', or null), so the
        // approve button opens the matching dialog.
        const refreshRouteState = (entry) => {
            const st = routeStates.get(entry.id);
            if (!st)
                return;
            getKey(entry.keySlot, key => {
                const decision = blockDecision(entry.url, Boolean(key),
                    trustedHosts);
                // A record for another host must not decide this row. Prefs
                // cannot handshake, so a missing record shows nothing.
                const tlsHost = isHttpsUrl(entry.url)
                    ? hostFromUrl(entry.url) : null;
                const rec = (st.tlsRecord && st.tlsRecord.host === tlsHost)
                    ? st.tlsRecord : null;
                // The approve button reads this host-matched record.
                st.tlsRecord = rec;
                const tlsBlocked = tlsHost !== null && rec
                    && rec.flags !== 0 && !isTrusted(tlsHost, trustedHosts);
                st.mode = tlsBlocked ? 'tls'
                    : (decision.blocked ? 'plain' : null);
                st.warnBadge.set_visible(decision.warning && !decision.blocked);
                st.approveBtn.set_visible(st.mode !== null);
                if (st.mode)
                    st.approveBtn.set_tooltip_text(
                        st.mode === 'tls'
                            ? _('Review and approve this HTTPS certificate')
                            : _('Review and approve this plain-HTTP route'));
                if (st.mode)
                    st.row.add_css_class('route-blocked');
                else
                    st.row.remove_css_class('route-blocked');
                // Same tlsCertReason text as the menu badge.
                const tls = tlsCertReason(rec ? rec.flags : null, _);
                const showTls = st.mode === null && tlsHost !== null
                    && isTrusted(tlsHost, trustedHosts)
                    && Boolean(tls.badge);
                st.tlsBadge.set_visible(showTls);
                if (showTls)
                    st.tlsBadgeLabel.set_label(tls.badge);
            });
        };

        const addTrustedHost = (host) => {
            const h = (host || '').toLowerCase();
            if (!h || isTrusted(h, trustedHosts))
                return;
            trustedHosts = [...trustedHosts, h];
            writeConfig(extPath, { trustedHosts });
        };

        // One dialog for both gates and the proxy row. onTrust runs after
        // the host is added.
        const openTrustDialog = (copy, host, onTrust) => {
            const dialog = new Adw.MessageDialog({
                transient_for: window,
                modal: true,
                heading: copy.heading,
                body: copy.body,
            });
            dialog.add_response('cancel', _('Cancel'));
            dialog.add_response('trust', copy.confirm);
            dialog.connect('response', (d, response) => {
                d.destroy();
                if (response === 'trust') {
                    addTrustedHost(host);
                    if (onTrust)
                        onTrust();
                }
            });
            dialog.present();
        };

        // The certificate approval dialog: the prefs-side counterpart of
        // the Shell menu dialog for a blocked HTTPS row. The certificate
        // details come from the shell's observation record; a record
        // without them reads sparse, never broken.
        const openTlsTrustDialog = (entry, rec) => {
            const host = hostFromUrl(entry.url);
            if (!host)
                return;
            openTrustDialog(
                tlsTrustDialogCopy(host, `${_('Server URL')}: ${entry.url}`, {
                    subject: (rec && rec.subject) || null,
                    issuer: (rec && rec.issuer) || null,
                    notAfter: (rec && rec.notAfter) || null,
                }, tlsCertReason(rec ? rec.flags : null).reason, _),
                host,
                () => {
                    // The row updates in place through the same evaluation
                    // a key edit uses; renderTrustedHosts adds the host to
                    // the list group.
                    refreshRouteState(entry);
                    renderTrustedHosts();
                });
        };

        // Config writes: field edits are debounced so a burst of typing
        // collapses into one dconf write, hence one panel rebuild in the
        // shell. Structural changes write immediately. Any pending debounced
        // write is flushed on window close so the last edit is not lost.
        let persistId = 0;
        // The API key rows debounce their keyring writes the same way, but
        // each holds its pending write in its own closure, so each registers
        // a flush here and the close flush drains the list; otherwise a key
        // typed just before closing would be silently lost.
        const keyFlushes = [];
        const flushPersist = () => {
            if (persistId) {
                GLib.source_remove(persistId);
                persistId = 0;
            }
            writeConfig(extPath, { servers });
            for (const flush of keyFlushes)
                flush();
        };
        const persist = () => {
            if (persistId)
                GLib.source_remove(persistId);
            persistId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                persistId = 0;
                writeConfig(extPath, { servers });
                return false;
            });
        };
        // Flush on close, however it happens: close-request covers the
        // window manager's close button, destroy and hide cover the
        // programmatic paths. An early flush is harmless.
        window.connect('close-request', flushPersist);
        window.connect('destroy', flushPersist);
        window.connect('hide', flushPersist);

        // Drag-reorder state: the id of the entry being dragged, set by the
        // handle's DragSource prepare and read by the row's DropTarget drop.
        // It doubles as the guard against unrelated drags (foreign drags never
        // run prepare, so this stays null and drop returns false).
        let draggingId = null;

        // Drop handler for one row: move the dragged entry to before (pointer in
        // the top half) or after (bottom half) this row. Returns whether the
        // drop was consumed.
        const handleDrop = (toIndex, row, y) => {
            const fromIndex = servers.findIndex(s => s.id === draggingId);
            draggingId = null;
            if (fromIndex < 0 || fromIndex === toIndex)
                return false;
            const h = row.get_height() || 1;
            const insertBefore = y < h / 2;
            const next = computeReorder(servers, fromIndex, toIndex,
                insertBefore);
            servers.length = 0;
            servers.push(...next);
            flushPersist();
            renderServers();
            return true;
        };

        // Drop-position feedback: while a drag hovers a row, mark the edge
        // the row would be inserted at (top = before, bottom = after), the
        // same y < h/2 decision handleDrop makes. The CSS is registered once;
        // each row's DropTarget toggles the classes.
        if (!dropHintCssAdded) {
            const dropHintCss = new Gtk.CssProvider();
            dropHintCss.load_from_string(
                '.drop-before { box-shadow: inset 0 3px 0 0 #3584e4; }'
                + '.drop-after { box-shadow: inset 0 -3px 0 0 #3584e4; }');
            Gtk.StyleContext.add_provider_for_display(
                Gdk.Display.get_default(), dropHintCss,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
            dropHintCssAdded = true;
        }
        if (!warnTintCssAdded) {
            // The plaintext and certificate tints, and the blocked marking.
            // The expander row's title label carries the `title` class
            // inside the row's header, which is what the gray scopes to;
            // #9a9996 is a legacy GTK gray that reads as dimmed on light
            // and dark alike.
            const warnTintCss = new Gtk.CssProvider();
            warnTintCss.load_from_string(
                '.plaintext-warning { color: #cd9309; }'
                + '.tls-warning { color: #cd9309; }'
                + '.route-blocked label.title { color: #9a9996; }');
            Gtk.StyleContext.add_provider_for_display(
                Gdk.Display.get_default(), warnTintCss,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
            warnTintCssAdded = true;
        }
        if (!sharingCssAdded) {
            // The sharing unit, header and commands alike, is one tinted
            // card: the tint and the inset live on the expander's own box,
            // a plain child, because GtkListBox ignores margins on its rows
            // and the header is not a row of the content list. currentColor
            // keeps the tint right in light and dark, the idiom the theme
            // uses for row hover.
            const sharingCss = new Gtk.CssProvider();
            sharingCss.load_from_string(
                '.sharing-expander > box { background-color:'
                + ' color-mix(in srgb, currentColor 6%, transparent);'
                + ' border-radius: 10px;'
                + ' margin-left: 7px; margin-right: 7px;'
                + ' margin-top: 7px; margin-bottom: 7px; }'
                + '.sharing-expander list.nested { background-color: transparent; }'
                + '.sharing-expander row.header { border-bottom: none; }'
                + '.sharing-expander list.nested > row'
                + ' { border-bottom: none; }'
                + '.sharing-arrow-accent { color: var(--accent-color); }');
            Gtk.StyleContext.add_provider_for_display(
                Gdk.Display.get_default(), sharingCss,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
            sharingCssAdded = true;
        }

        const setDropHint = (row, y) => {
            const h = row.get_height() || 1;
            row.remove_css_class('drop-before');
            row.remove_css_class('drop-after');
            row.add_css_class(y < h / 2 ? 'drop-before' : 'drop-after');
        };
        const clearDropHint = (row) => {
            row.remove_css_class('drop-before');
            row.remove_css_class('drop-after');
        };

        const remove = (index) => {
            const [gone] = servers.splice(index, 1);
            flushPersist();
            renderServers();
            // Drop the deleted server's keyring entry: nothing else removes
            // one, and a re-added server gets a fresh id and slot, so the
            // key would otherwise stay stored forever. No key-generation
            // bump: the shell rebuilds on the config change and the slot's
            // cache entry expires on its own.
            if (gone)
                clearKey(gone.keySlot);
        };

        const addServer = () => {
            const entry = normalizeEntry({});
            servers.push(entry);
            flushPersist();
            expandId = entry.id;
            renderServers();
        };
        addBtn.connect('clicked', addServer);

        // A yellow warning badge for the row suffixes: icon + label, the
        // plaintext badge static, the certificate one's label set per
        // observation. Both gates share the look and the #cd9309 tint;
        // the CSS classes stay separate so the rows remain addressable.
        const makeWarningBadge = (tooltip, cssClass, text) => {
            const badge = new Gtk.Box({
                spacing: 4,
                valign: Gtk.Align.CENTER,
                tooltip_text: tooltip,
            });
            badge.append(new Gtk.Image({
                icon_name: 'dialog-warning-symbolic',
            }));
            const label = new Gtk.Label({ label: text || '' });
            badge.append(label);
            badge.add_css_class(cssClass);
            return { badge, label };
        };

        const buildServerRow = (entry, index, proxyMap, tlsObs) => {
            const isNew = !entry.name && !entry.url;
            const row = new Adw.ExpanderRow({
                title: isNew ? _('New server') : displayName(entry),
                subtitle: entry.url,
            });

            // Drag handle on the left: grab it to reorder this server. The
            // id (not the index) survives a mid-drag rebuild.
            const handle = new Gtk.Button({
                icon_name: 'list-drag-handle-symbolic',
                tooltip_text: _('Drag to reorder'),
            });
            // Icon-only buttons need an explicit accessible label.
            handle.update_property([Gtk.AccessibleProperty.LABEL],
                [handle.tooltip_text]);
            handle.add_css_class('flat');
            const drag = new Gtk.DragSource({ actions: Gdk.DragAction.MOVE });
            drag.connect('prepare', () => {
                draggingId = entry.id;
                // The drag payload must NOT be plain text: the row's
                // Gtk.Entries are text drop targets, so a text payload gets
                // pasted into whichever entry is under the pointer. A
                // G_TYPE_INT marker satisfies prepare's content contract and
                // is rejected by the string-only entries, so the drop falls
                // through to the row DropTarget below.
                const value = new GObject.Value();
                value.init(GObject.TYPE_INT);
                value.set_int(0);
                return Gdk.ContentProvider.new_for_value(value);
            });
            handle.add_controller(drag);
            row.add_prefix(handle);

            // Adw places the last suffix closest to the title. Keep this
            // after the switch and trash so neither control is displaced.
            // The yellow badges (plaintext warning, certificate warning)
            // and the approve button are never visible at once; the two
            // badges are mutually exclusive by scheme. refreshRouteState
            // decides which shows, once the key read lands.
            const warnBadge = makeWarningBadge(
                _('Plain HTTP sends the API key and prompts unencrypted.'),
                'plaintext-warning', _('Unencrypted')).badge;

            // The certificate warning badge: same yellow, label is the
            // observed certificate problem. refreshRouteState sets the text
            // and visibility (the label comes from the same tlsCertReason
            // the menu badge uses); created hidden, no observation yet.
            const tlsWarn = makeWarningBadge(
                _('The server\'s HTTPS certificate is not verified by the '
                    + 'system trust store.'),
                'tls-warning', '');
            const tlsBadge = tlsWarn.badge;
            const tlsBadgeLabel = tlsWarn.label;
            tlsBadge.set_visible(false);

            // The record the shell last observed for this entry's
            // certificate ({ flags, subject?, issuer?, notAfter? }); null
            // until observed.
            const tlsRecord = (tlsObs && tlsObs[entry.id]) || null;

            const approveBtn = new Gtk.Button({
                label: _('Approve route'),
                tooltip_text: _('Review and approve this plain-HTTP route'),
            });
            approveBtn.add_css_class('flat');
            // One button for both gates: refreshRouteState records which
            // one blocks the row (st.mode), and the click opens the
            // matching dialog. Hidden until the first evaluation lands,
            // like the badges.
            approveBtn.set_visible(false);
            approveBtn.connect('clicked', () => {
                const st = routeStates.get(entry.id);
                if (st && st.mode === 'tls') {
                    openTlsTrustDialog(entry, st.tlsRecord);
                    return;
                }
                const host = hostFromUrl(entry.url);
                if (!host)
                    return;
                openTrustDialog(
                    trustDialogCopy(host, `${_('Server URL')}: ${entry.url}`,
                        _, ownerTrustNote(_)),
                    host, () => {
                        // The row turns yellow through the same in-place
                        // evaluation a key edit uses.
                        refreshRouteState(entry);
                        renderTrustedHosts();
                    });
            });

            // Drop target for reordering: dropping onto this row moves the
            // dragged server to before (top half) or after (bottom half) it.
            // set_gtypes is load-bearing, not cosmetic: with no formats set
            // the format intersection at drop time is empty, the value load
            // fails, and the drop signal is never emitted (and the accept
            // step hides this until drop time). The type must match the
            // G_TYPE_INT payload from prepare above.
            const drop = new Gtk.DropTarget({ actions: Gdk.DragAction.MOVE });
            drop.set_gtypes([GObject.TYPE_INT]);
            drop.connect('enter', (target, x, y) => {
                setDropHint(row, y);
                return Gdk.DragAction.MOVE;
            });
            drop.connect('motion', (target, x, y) => {
                setDropHint(row, y);
                return Gdk.DragAction.MOVE;
            });
            drop.connect('leave', () => {
                clearDropHint(row);
            });
            drop.connect('drop', (target, value, x, y) => {
                clearDropHint(row);
                return handleDrop(index, row, y);
            });
            row.add_controller(drop);

            // Enabled switch on the row itself, so which servers are on is
            // visible without expanding anything.
            const enabledSw = new Gtk.Switch({
                active: entry.enabled,
                tooltip_text: _('Show a panel icon and poll this server'),
                valign: Gtk.Align.CENTER,
            });
            enabledSw.connect('notify::active', () => {
                entry.enabled = enabledSw.get_active();
                flushPersist();
            });
            row.add_suffix(enabledSw);

            // Delete button on the right.
            // Gtk.Button.from_icon_name is not a constructor in this GJS
            // build, so use the icon_name property.
            const deleteBtn = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                tooltip_text: _('Remove server'),
            });
            // Icon-only buttons need an explicit accessible label.
            deleteBtn.update_property([Gtk.AccessibleProperty.LABEL],
                [deleteBtn.tooltip_text]);
            deleteBtn.add_css_class('flat');
            deleteBtn.connect('clicked', () => remove(index));
            row.add_suffix(deleteBtn);
            row.add_suffix(approveBtn);
            row.add_suffix(warnBadge);
            row.add_suffix(tlsBadge);
            routeStates.set(entry.id, {
                row, warnBadge, approveBtn,
                tlsBadge, tlsBadgeLabel, tlsRecord, mode: null,
            });

            // The row header and subtitle mirror the name and URL. The list
            // is not re-rendered mid-edit (that would rebuild the row and
            // drop focus), so the header is updated in place here instead.
            const refreshHeader = () => {
                row.title = (!entry.name && !entry.url) ? _('New server')
                    : displayName(entry);
                row.subtitle = entry.url;
            };

            const nameRow = new Adw.EntryRow({ title: _('Name'),
                text: entry.name });
            nameRow.connect('changed', () => {
                entry.name = nameRow.get_text();
                refreshHeader();
                persist();
            });
            row.add_row(nameRow);

            const urlRow = new Adw.EntryRow({ title: _('URL'),
                text: entry.url });
            urlRow.connect('changed', () => {
                const text = urlRow.get_text();
                entry.url = text;
                refreshHeader();
                // The gate state follows the URL through the same
                // evaluation a key edit uses.
                refreshRouteState(entry);
                // inline validation: error styling when the text is present
                // but libsoup cannot parse it
                if (text !== '' && !urlParses(text))
                    urlRow.add_css_class('error');
                else
                    urlRow.remove_css_class('error');
                persist();
            });
            row.add_row(urlRow);

            // The shell records an untrusted plaintext proxy host it skipped
            // for this server (the fetch through it would carry the key):
            // offer to approve that host too.
            const proxyHost = (typeof proxyMap === 'object' && proxyMap)
                ? proxyMap[entry.id] : null;
            if (typeof proxyHost === 'string' && proxyHost) {
                const proxyRow = new Adw.ActionRow({
                    title: fmt(_('Server reports a proxy at %s, not trusted'),
                        proxyHost),
                    subtitle: _('The metrics fetch through that proxy would '
                        + 'send the API key there, so it stays blocked. '
                        + 'Approve the host to allow it.'),
                });
                const proxyApprove = new Gtk.Button({
                    label: _('Approve'),
                    tooltip_text: fmt(
                        _('Review and approve the proxy host %s'), proxyHost),
                });
                proxyApprove.add_css_class('flat');
                proxyApprove.connect('clicked', () => {
                    openTrustDialog(
                        trustDialogCopy(proxyHost, fmt(
                            _('Server "%s" reports this host as its metrics '
                                + 'proxy (%s).'),
                            displayName(entry), entry.url), _),
                        proxyHost, () => {
                            // Clear the record; the shell re-records it only
                            // if the server reports the host again while it
                            // is still untrusted.
                            const map = readReportedProxyHosts(extPath);
                            if (entry.id in map) {
                                delete map[entry.id];
                                writeReportedProxyHosts(extPath, map);
                            }
                            renderServers();
                            renderTrustedHosts();
                        });
                });
                proxyRow.add_suffix(proxyApprove);
                row.add_row(proxyRow);
            }

            row.add_row(this._makeKeyRow(entry, extPath, keyFlushes,
                () => refreshRouteState(entry)));

            // Sharing commands: optional, per server. Stored as
            // shareStart/shareStop/shareStatus on the entry. The collapsible
            // group starts open only when the server has commands, so an
            // unconfigured section stays quiet.
            const hasShareCommands = ['shareStart', 'shareStop', 'shareStatus']
                .some(f => (entry[f] || '').trim() !== '');
            const sharingExpander = new Adw.ExpanderRow({
                title: _('Sharing control (optional)'),
                subtitle: _('Scripts the menu runs to allow, block, and '
                    + 'check access to this server.'),
                expanded: hasShareCommands,
            });
            sharingExpander.add_css_class('sharing-expander');
            // The nested expander's built-in arrow does not visually follow
            // the expanded state in this stack, so it is hidden and a
            // suffix arrow of ours carries the state by direct call on the
            // property the revealer already follows: up, accented and full
            // when expanded; down and dim when collapsed, like the server
            // rows.
            const builtInArrow = findArrowImage(sharingExpander);
            if (builtInArrow)
                builtInArrow.set_visible(false);
            const stateArrow = new Gtk.Image({
                icon_name: 'pan-down-symbolic',
            });
            sharingExpander.add_suffix(stateArrow);
            const paintStateArrow = () => {
                const expanded = sharingExpander.get_expanded();
                stateArrow.icon_name = expanded
                    ? 'pan-up-symbolic' : 'pan-down-symbolic';
                // 0.55 is the theme's dim level for the collapsed arrow.
                stateArrow.set_opacity(expanded ? 1 : 0.55);
                if (expanded)
                    stateArrow.add_css_class('sharing-arrow-accent');
                else
                    stateArrow.remove_css_class('sharing-arrow-accent');
            };
            paintStateArrow();
            sharingExpander.connect('notify::expanded', paintStateArrow);
            // Title-only rows: Adw.EntryRow has no subtitle property, so a
            // r.subtitle assignment would be an inert JS property.
            const commandRow = (field, title) => {
                const r = new Adw.EntryRow({ title, text: entry[field] || '' });
                r.connect('changed', () => {
                    entry[field] = r.get_text();
                    persist();
                });
                return r;
            };
            sharingExpander.add_row(commandRow('shareStart',
                _('Allow command')));
            sharingExpander.add_row(commandRow('shareStop',
                _('Block command')));
            sharingExpander.add_row(commandRow('shareStatus',
                _('Status command')));
            row.add_row(sharingExpander);

            // Initial badge state: the gate decision needs the key presence,
            // so it lands when the keyring read does.
            refreshRouteState(entry);

            return row;
        };

        const renderServers = () => {
            // Remove rows through the group, not the widget. Two traps
            // appear headlessly on GNOME 48 / libadwaita 1.7:
            // GtkWidget.destroy() does not exist in this GJS build (the
            // TypeError is swallowed, so add/move/remove look dead), and a
            // bare unparent() desyncs the group's listbox so the next add()
            // fails an insert_after assertion. AdwPreferencesGroup.remove()
            // is the public way out.
            //
            // Capture which rows are open before the rebuild: Forget and the
            // proxy approval re-render while a server row may be expanded,
            // and dropping it closed loses the user's place.
            const expandedIds = new Set();
            serverRows.forEach((row, i) => {
                const id = serverRowIds[i];
                if (id !== undefined && row.get_expanded())
                    expandedIds.add(id);
            });
            for (const r of serverRows)
                serverGroup.remove(r);
            serverRows = [];
            serverRowIds = [];
            routeStates.clear();
            // The proxy records and the TLS observations are the shell's
            // observation caches: read them fresh per render so an approval
            // or a new skip shows up.
            const proxyMap = readReportedProxyHosts(extPath);
            const tlsObs = readTlsObservations(extPath);
            // Take the add button out so it can be re-appended below the rows
            // and stay last.
            if (addBtn.get_parent())
                serverGroup.remove(addBtn);
            servers.forEach((entry, index) => {
                const row = buildServerRow(entry, index, proxyMap, tlsObs);
                if (entry.id === expandId) {
                    row.set_expanded(true);
                    expandId = null;
                } else if (expandedIds.has(entry.id)) {
                    row.set_expanded(true);
                }
                serverRows.push(row);
                serverRowIds.push(entry.id);
                serverGroup.add(row);
            });
            serverGroup.add(addBtn);
        };
        renderServers();

        // ---- trusted hosts --------------------------------------------------
        // The global approval list both gates read: plaintext routes and
        // unverified HTTPS certificates. Certificate approval happens on
        // the server row (fed by the shell's tls-observations record);
        // this group only lists and forgets. Forgetting a host also
        // clears the recorded proxy entries for it; the shell re-records
        // one only if a server still reports the (now untrusted) host.
        const trustGroup = new Adw.PreferencesGroup({
            title: _('Trusted hosts'),
            description: _('Hosts you approved even though the system '
                + 'cannot verify the route: plain-HTTP hosts, and HTTPS '
                + 'hosts with a self-signed or private-CA certificate. An '
                + 'entry on an unapproved host is blocked until you approve '
                + 'it (plain HTTP only when it would carry an API key).'),
        });
        page.add(trustGroup);

        let trustRows = [];
        const renderTrustedHosts = () => {
            for (const r of trustRows)
                trustGroup.remove(r);
            trustRows = [];
            for (const host of trustedHosts) {
                const row = new Adw.ActionRow({ title: host });
                const forgetBtn = new Gtk.Button({
                    label: _('Forget'),
                    tooltip_text: _('Remove this host from the trusted list'),
                });
                forgetBtn.add_css_class('flat');
                forgetBtn.connect('clicked', () => forgetHost(host));
                row.add_suffix(forgetBtn);
                trustRows.push(row);
                trustGroup.add(row);
            }
        };
        const forgetHost = (host) => {
            const h = (host || '').toLowerCase();
            trustedHosts = trustedHosts
                .filter(t => typeof t === 'string' && t.toLowerCase() !== h);
            writeConfig(extPath, { trustedHosts });
            const map = readReportedProxyHosts(extPath);
            let changed = false;
            for (const id of Object.keys(map)) {
                if (typeof map[id] === 'string' && map[id].toLowerCase() === h) {
                    delete map[id];
                    changed = true;
                }
            }
            if (changed)
                writeReportedProxyHosts(extPath, map);
            renderTrustedHosts();
            renderServers();
        };
        renderTrustedHosts();

        // The Shell can approve a route from the orb menu, writing
        // trusted-hosts from another process; an open window would
        // otherwise keep the stale list and the blocked row state. Watch
        // the key: refresh the trusted-hosts group and update each server
        // row's badge, approve button and gray title in place. The server
        // rows are never rebuilt here, which would drop focus out of a
        // field being edited.
        const unsubConfig = onChange(extPath, (cfg, key) => {
            if (key !== 'trusted-hosts')
                return;
            trustedHosts = cfg.trustedHosts || [];
            renderTrustedHosts();
            for (const entry of servers)
                refreshRouteState(entry);
        });
        window.connect('destroy', () => unsubConfig());

        // No General group: poll seconds is deliberately not in the dialog
        // (with the event stream connected it is only a backstop). The
        // poll-seconds key stays in the schema, settable via dconf.

        // No project-link footer: the Extensions app already shows a native
        // Website button next to Settings, driven by the metadata.json url.

        window.add(page);
    }

    // A password entry row bound to one server's keyring slot. Populated
    // asynchronously; writes are debounced, and the programmatic fill does
    // not trigger a redundant write.
    //
    // After every successful write the key-generation counter is bumped
    // (config.js bumpKeyGeneration): the Secret Service gives the shell no
    // change signal, and the counter is how the prefs process tells the
    // shell to drop its keyring cache and re-poll. onWritten, when given,
    // runs after a successful write too: the trusted-route gate needs key
    // presence, so a key edit re-evaluates the row's gate state.
    //
    // pendingFlushes is the window-level list the close flush drains, so a
    // key typed within the debounce window of closing the dialog still lands.
    _makeKeyRow(entry, extPath, pendingFlushes, onWritten) {
        const row = new Adw.PasswordEntryRow({ title: _('API key') });
        let populating = false;
        // Set once the user edits the field, so a slow keyring read landing
        // afterwards does not overwrite what they typed.
        let userTyped = false;
        // Set while an edit has not been written yet, so the close flush
        // only fires for rows with something pending.
        let dirty = false;
        let debounceId = 0;
        getKey(entry.keySlot, key => {
            if (userTyped)
                return;
            if (key) {
                populating = true;
                row.set_text(key);
                populating = false;
            }
        });
        const writeNow = () => {
            if (debounceId) {
                GLib.source_remove(debounceId);
                debounceId = 0;
            }
            dirty = false;
            setKey(entry.keySlot, row.get_text(), ok => {
                if (ok) {
                    row.subtitle = '';
                    bumpKeyGeneration(extPath);
                    if (onWritten)
                        onWritten();
                } else {
                    // Not stored: stay dirty for the close-flush retry, and
                    // mark the row, or the field's text reads as a save.
                    dirty = true;
                    row.subtitle =
                        _('Not saved: the keyring is unavailable');
                }
            });
        };
        row.connect('changed', () => {
            if (populating)
                return;
            userTyped = true;
            dirty = true;
            if (debounceId)
                GLib.source_remove(debounceId);
            debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                debounceId = 0;
                writeNow();
                return false;
            });
        });
        pendingFlushes.push(() => {
            if (dirty)
                writeNow();
        });
        return row;
    }
}
