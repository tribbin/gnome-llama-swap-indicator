// Headless verification for prefs.js.
//
// Run with:  gjs -m test/prefs-headless.mjs
// (needs Gtk 4 and libadwaita typelibs and a display; Gtk.init() is
// mandatory, so run it under xvfb-run when headless).
//
// prefs.js imports the shell-only ExtensionPreferences (resource:///...), so
// this script rewrites that import plus the config and keyring imports to
// in-memory stubs (test/config-stub.mjs, test/keyring-stub.mjs), writes the
// result to test/prefs-under-test.mjs, imports it, and exercises the dialog
// against a real, never-presented Adw.PreferencesWindow. A run never touches
// the live dconf or Secret Service; the real backends are covered by
// test/test.mjs. On failure the script throws so gjs exits nonzero (this
// build does not expose GLib.exit).
//
// What it checks:
//   - fillPreferencesWindow builds without throwing (the main signal).
//   - computeReorder, the pure drag-reorder math, on hand-checked cases.
//   - each row's DragSource prepare handler runs and returns a GValue (a real
//     drag cannot be simulated headlessly, but the handler body can).
//   - the "Add server" button adds a row, and a row's delete button removes
//     one, via simulated clicks, observed through the stub store; deleting
//     clears the server's keyring slot.
//   - the persist debounce: a field edit does not persist until the
//     debounce pause, and a window close flushes pending field and API
//     key writes.
//   - isPlaintextRemote on hand-checked cases, and the row's plaintext
//     warning badge following the URL field.
//   - the trusted-route gate: the blocked row state (gray title plus the
//     approve button), approval adding the host to the trusted list, Forget
//     removing it again without collapsing an expanded server row, and the
//     proxy approval row.
import Gtk from 'gi://Gtk';
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import { readConfig, writeConfig, normalizeEntry, bumps,
         simulateExternalChange } from './config-stub.mjs';
import { writes as keyringWrites, seedKey } from './keyring-stub.mjs';
import { isPlaintextRemote } from '../extension/js/io/config.js';
import { computeReorder } from '../extension/js/state/reorder.js';

const _url = import.meta.url.replace(/^file:\/\//, '');
const HERE = GLib.path_get_dirname(_url);            // test/
const EXT = GLib.build_filenamev([HERE, '..', 'extension']);
const UNDER_TEST = GLib.build_filenamev([HERE, 'prefs-under-test.mjs']);

let passes = 0;
let failures = 0;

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

// Rewrite prefs.js into a gjs-loadable module. Returns true on success.
function generate() {
    const [ok, bytes] = GLib.file_get_contents(
        GLib.build_filenamev([EXT, 'prefs.js']));
    if (!ok) {
        print('FATAL: cannot read ' + EXT + '/prefs.js');
        return false;
    }
    let src = new TextDecoder().decode(bytes);

    const extImport = "import { ExtensionPreferences, gettext as _ } from "
        + "'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';";
    if (!src.includes(extImport)) {
        print('FATAL: ExtensionPreferences import not found in prefs.js');
        return false;
    }
    // Stub with the real extension path baked in, so readConfig finds the
    // JSON.stringify gives a correctly quoted JS string. The identity _
    // stands in for the module's gettext: untranslated text keeps the
    // prefs checks meaningful without translations.
    const stub = 'class ExtensionPreferences {\n'
        + '    constructor() {\n'
        + '        this.path = ' + JSON.stringify(EXT) + ';\n'
        + '        this.dir = this.path;\n'
        + '    }\n'
        + '}\n'
        + 'const _ = (s) => s;';
    src = src.replace(extImport, stub);
    // The config store is the in-memory stub (see the header note), so the
    // harness can never write the live dconf; the keyring is stubbed too, so
    // a key-row write stays in memory as well. trust.js is pure and stays
    // real; only its relative path needs rebasing for test/.
    src = src.replace("from './js/io/config.js'", "from './config-stub.mjs'");
    src = src.replace("from './js/io/keyring.js'", "from './keyring-stub.mjs'");
    src = src.replace("from './js/state/trust.js'", "from '../extension/js/state/trust.js'");
    src = src.replace("from './js/state/fmt.js'", "from '../extension/js/state/fmt.js'");
    src = src.replace("from './js/state/reorder.js'", "from '../extension/js/state/reorder.js'");
    src = src.replace("from './js/prefs/css.js'", "from '../extension/js/prefs/css.js'");
    src = src.replace("from './js/prefs/sharing.js'", "from '../extension/js/prefs/sharing.js'");
    src = src.replace("from './js/prefs/keyrow.js'", "from '../extension/js/prefs/keyrow.js'");

    GLib.file_set_contents(UNDER_TEST, src, -1);
    return true;
}

// Pump the main loop briefly so pending async Secret Service reads (the key
// rows) settle instead of being abandoned mid-D-Bus-call.
function pump(ms) {
    return new Promise(resolve => {
        const loop = GLib.MainLoop.new(null, false);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            loop.quit();
            return false;
        });
        loop.run();
        resolve();
    });
}

async function main() {
    if (!generate())
        throw new Error('generation failed');

    Gtk.init();

    // Record every Gtk.Button that connects a 'clicked' handler (Adw
    // containers expose no child access in GJS, so this is the only way to
    // reach the buttons), and every DragSource that connects 'prepare'.
    const buttons = [];
    const origBtnConnect = Gtk.Button.prototype.connect;
    Gtk.Button.prototype.connect = function (signal, handler) {
        if (signal === 'clicked')
            buttons.push(this);
        return origBtnConnect.call(this, signal, handler);
    };
    const dragSources = [];
    const origDsConnect = Gtk.DragSource.prototype.connect;
    Gtk.DragSource.prototype.connect = function (signal, handler) {
        if (signal === 'prepare')
            dragSources.push(this);
        return origDsConnect.call(this, signal, handler);
    };
    // Record every Adw.EntryRow that connects a 'changed' handler, so the
    // field-edit debounce can be exercised through a real row: Adw
    // containers expose no child access in GJS, so this is the only way to
    // reach them. The key rows are EntryRow subclasses too; the checks below
    // filter to the config-backed rows only, so the keyring stays untouched.
    const entryRows = [];
    const origEntryConnect = Adw.EntryRow.prototype.connect;
    Adw.EntryRow.prototype.connect = function (signal, handler) {
        if (signal === 'changed')
            entryRows.push(this);
        return origEntryConnect.call(this, signal, handler);
    };
    // Record header widgets through add_prefix/add_suffix: Adw containers
    // do not expose their contents directly in GJS.
    const expanderRows = [];
    const suffixes = [];
    const origAddPrefix = Adw.ExpanderRow.prototype.add_prefix;
    Adw.ExpanderRow.prototype.add_prefix = function (widget) {
        if (!expanderRows.includes(this))
            expanderRows.push(this);
        return origAddPrefix.call(this, widget);
    };
    const origAddSuffix = Adw.ExpanderRow.prototype.add_suffix;
    Adw.ExpanderRow.prototype.add_suffix = function (widget) {
        suffixes.push({ row: this, widget });
        return origAddSuffix.call(this, widget);
    };
    // Record every widget added to an ExpanderRow, so the sharing section
    // rows can be checked.
    const addedRows = [];
    const origAddRow = Adw.ExpanderRow.prototype.add_row;
    Adw.ExpanderRow.prototype.add_row = function (widget) {
        addedRows.push(widget);
        return origAddRow.call(this, widget);
    };
    // Record every Adw.MessageDialog and its responses (the approval dialog
    // is reachable only through the button that opens it), every widget
    // added to a PreferencesGroup (the trusted-hosts rows), and every
    // ActionRow suffix button (Forget, proxy Approve).
    const dialogs = [];
    const origAddResponse = Adw.MessageDialog.prototype.add_response;
    Adw.MessageDialog.prototype.add_response = function (response, label) {
        dialogs.push({ dialog: this, response, label });
        return origAddResponse.call(this, response, label);
    };
    const groupAdds = [];
    const origGroupAdd = Adw.PreferencesGroup.prototype.add;
    Adw.PreferencesGroup.prototype.add = function (widget) {
        groupAdds.push({ group: this, widget });
        return origGroupAdd.call(this, widget);
    };
    const actionSuffixes = [];
    const origActionAddSuffix = Adw.ActionRow.prototype.add_suffix;
    Adw.ActionRow.prototype.add_suffix = function (widget) {
        actionSuffixes.push({ row: this, widget });
        return origActionAddSuffix.call(this, widget);
    };

    try {
        const mod = await import('./prefs-under-test.mjs');
        const PrefsClass = mod.default;

        section('isPlaintextRemote (pure)');
        const plaintextCases = [
            ['http://example.com/', true],
            ['http://example.com:8080/p?q=1#f', true],
            ['HTTP://EXAMPLE.COM/', true],
            ['http://u:p@remote.example.com/', true],
            ['http://127.0.0.5/', false],
            ['http://127.255.255.254:8080/', false],
            ['http://127.255.255.255/', false],
            ['http://127.0.0.5.example.com/', true],
            ['http://127.256.0.1/', true],
            ['http://128.0.0.1/', true],
            ['http://[2001:db8::1]:8080/', true],
            ['http://localhost:8080/', false],
            ['http://LocalHost/', false],
            ['http://u@localhost/', false],
            ['http://sub.localhost/', false],
            ['http://127.0.0.1:9000/', false],
            ['http://[::1]:9000/x', false],
            ['https://example.com/', false],
            ['ws://example.com/', false],
            ['not a url', false],
            ['', false],
        ];
        for (const [u, want] of plaintextCases)
            check(`isPlaintextRemote(${JSON.stringify(u)}) is ${want}`,
                isPlaintextRemote(u) === want);

        section('build');
        let threw = null;
        const win = new Adw.PreferencesWindow();
        try {
            new PrefsClass().fillPreferencesWindow(win);
        } catch (e) {
            threw = e;
        }
        check('fillPreferencesWindow does not throw', threw === null,
            threw ? threw.message + ' @ ' + (threw.stack || '').split('\n')[1] : '');
        check('buttons were recorded (connect patch works)',
            buttons.length > 0, `${buttons.length} buttons`);
        check('drag sources were recorded',
            dragSources.length > 0, `${dragSources.length} drag sources`);

        section('sharing section');
        // The section header is the inner expander itself; the title
        // filter finds it among the server rows, which are expanders too.
        const shareRow = addedRows.find(w => w instanceof Adw.ExpanderRow
            && w.get_title() === 'Sharing control (optional)');
        check('sharing info row present',
            Boolean(shareRow) && shareRow.title === 'Sharing control (optional)');
        check('sharing explanation is the row subtitle',
            Boolean(shareRow)
            && shareRow.subtitle.includes('Scripts the menu runs'));
        check('subtitle does not repeat the optional hint',
            Boolean(shareRow) && !shareRow.subtitle.startsWith('Optional'));
        // The command rows are title-only (Adw.EntryRow has no subtitle);
        // the grouping contract is that they are the sharing expander's
        // direct content rows.
        const cmdRow = t => entryRows.find(r => r.get_title() === t);
        check('three command rows present',
            Boolean(cmdRow('Allow command'))
            && Boolean(cmdRow('Block command'))
            && Boolean(cmdRow('Status command')));
        check('command rows are the sharing expander content',
            ['Allow command', 'Block command', 'Status command']
                .every(t => addedRows.includes(cmdRow(t))));
        // The built-in template arrow is hidden and a suffix arrow of ours
        // carries the state by direct call; the swap is checked through the
        // harness's add_suffix recording.
        const findBuiltIn = w => {
            if (w.get_css_classes().includes('expander-row-arrow'))
                return w;
            for (let c = w.get_first_child(); c; c = c.get_next_sibling()) {
                const f = findBuiltIn(c);
                if (f)
                    return f;
            }
            return null;
        };
        const builtInArrow = shareRow ? findBuiltIn(shareRow) : null;
        check('built-in expander arrow hidden',
            Boolean(builtInArrow) && !builtInArrow.get_visible());
        const stateArrow = suffixes.find(s => s.row === shareRow
            && s.widget instanceof Gtk.Image);
        check('sharing header carries a state arrow', Boolean(stateArrow));
        if (shareRow && stateArrow) {
            // The harness server has no commands: the section starts
            // collapsed and the arrow starts down.
            check('unconfigured sharing starts collapsed, arrow down',
                !shareRow.get_expanded()
                && stateArrow.widget.get_icon_name() === 'pan-down-symbolic',
                stateArrow.widget.get_icon_name());
            shareRow.set_expanded(true);
            check('state arrow up when expanded',
                stateArrow.widget.get_icon_name() === 'pan-up-symbolic',
                stateArrow.widget.get_icon_name());
            shareRow.set_expanded(false);
            check('state arrow down again when collapsed',
                stateArrow.widget.get_icon_name() === 'pan-down-symbolic',
                stateArrow.widget.get_icon_name());
        }

        await pump(200);

        section('computeReorder (pure drag-reorder math)');
        const ids = ['A', 'B', 'C', 'D'];
        const j = a => JSON.stringify(a);
        check('move A after D  -> B C D A',
            j(computeReorder(ids, 0, 3, false)) === j(['B', 'C', 'D', 'A']),
            j(computeReorder(ids, 0, 3, false)));
        check('move A before C -> B A C D',
            j(computeReorder(ids, 0, 2, true)) === j(['B', 'A', 'C', 'D']),
            j(computeReorder(ids, 0, 2, true)));
        check('move D before A -> D A B C',
            j(computeReorder(ids, 3, 0, true)) === j(['D', 'A', 'B', 'C']),
            j(computeReorder(ids, 3, 0, true)));
        check('move D after B  -> A B D C',
            j(computeReorder(ids, 3, 1, false)) === j(['A', 'B', 'D', 'C']),
            j(computeReorder(ids, 3, 1, false)));
        check('drop on self is identity',
            j(computeReorder(ids, 1, 1, true)) === j(ids),
            j(computeReorder(ids, 1, 1, true)));
        check('does not mutate the input list', (() => {
            const src = ['A', 'B', 'C'];
            computeReorder(src, 0, 2, false);
            return j(src) === j(['A', 'B', 'C']);
        })());

        section('drag handle prepare handler');
        // A real drag cannot be simulated headlessly, but the handler body can
        // be run via emit. GJS logs (and swallows) an exception inside an
        // emit'd handler and returns null, so the reliable signal is the
        // return value: a good handler returns a GValue object, a broken one
        // (wrong GType, throwing) yields null.
        let prepBad = null;
        let prepCount = 0;
        for (const ds of dragSources) {
            let ret = null;
            try {
                ret = ds.emit('prepare', 0, 0);
            } catch (e) {
                prepBad = 'emit threw: ' + e.message;
                break;
            }
            if (ret === null || ret === undefined) {
                prepBad = 'prepare returned ' + ret
                    + ' (handler threw or returned the wrong GType)';
                break;
            }
            prepCount++;
        }
        check('every prepare handler returns a GValue',
            prepBad === null && prepCount === dragSources.length,
            prepBad || `${prepCount}/${dragSources.length}`);

        section('add server button');
        const beforeAdd = readConfig(EXT).servers.length;
        const addBtn = buttons
            .filter(b => {
                try { return b.get_label() === 'Add server'; }
                catch (e) { return false; }
            })
            .pop();
        check('Add server button found', Boolean(addBtn));
        let addThrew = null;
        if (addBtn) {
            try { addBtn.emit('clicked'); }
            catch (e) { addThrew = e; }
        }
        check('add click does not throw', addThrew === null,
            addThrew ? addThrew.message : '');
        const afterAdd = readConfig(EXT).servers.length;
        check('add click adds one server', afterAdd === beforeAdd + 1,
            `before ${beforeAdd}, after ${afterAdd}`);

        section('delete button');
        const beforeList = readConfig(EXT).servers;
        const beforeDel = beforeList.length;
        // After the add re-render the live rows are the newest; take the most
        // recently recorded delete button so we click a live one, not a stale.
        const delBtn = buttons
            .filter(b => {
                try { return b.get_tooltip_text() === 'Remove server'; }
                catch (e) { return false; }
            })
            .pop();
        check('Remove server button found', Boolean(delBtn));
        let delThrew = null;
        if (delBtn) {
            try { delBtn.emit('clicked'); }
            catch (e) { delThrew = e; }
        }
        check('delete click does not throw', delThrew === null,
            delThrew ? delThrew.message : '');
        const afterDel = readConfig(EXT).servers;
        check('delete click removes one server',
            afterDel.length === beforeDel - 1,
            `before ${beforeDel}, after ${afterDel.length}`);
        // Deleting a server must clear its keyring entry: nothing else ever
        // removes one, and a re-added server gets a fresh id and slot, so
        // the key would otherwise stay stored forever.
        const gone = beforeList.find(e => !afterDel.some(a => a.id === e.id));
        check('deleted server clears its keyring slot',
            Boolean(gone)
            && keyringWrites.some(w => w.cleared && w.slot === gone.keySlot),
            JSON.stringify(keyringWrites.filter(w => w.cleared)));

        section('field-edit debounce');
        // The most recent Name row belongs to the last render, i.e. to the
        // current server list. The assertions below are index-independent:
        // they watch for the marker string in the stub store, wherever the row puts
        // it. set_text fires the row's 'changed' natively (verified), which
        // is what a user typing does.
        const nameRow = entryRows
            .filter(r => {
                try { return r.get_title() === 'Name'; }
                catch (e) { return false; }
            })
            .pop();
        check('Name entry row found', Boolean(nameRow));
        const mark1 = 'DEBOUNCE-TYPE-TEST';
        nameRow.set_text(mark1);
        check('typing does not persist immediately',
            !readConfig(EXT).servers.some(s => s.name === mark1));
        await pump(600);
        check('debounced write lands after the pause',
            readConfig(EXT).servers.filter(s => s.name === mark1).length === 1);

        // The row header and subtitle mirror the name and URL as they are
        // typed: the list is not re-rendered mid-edit (that would drop focus
        // out of the entry), so the changed handlers update them in place
        // (otherwise a rename leaves the row header stale).
        const expander = expanderRows[expanderRows.length - 1];
        check('row header follows the name field',
            expander.get_title() === mark1, expander.get_title());
        const urlRow2 = entryRows.filter(r => r.get_title() === 'URL').pop();
        urlRow2.set_text('http://header-test.invalid:1/');
        check('row subtitle follows the URL field',
            expander.get_subtitle() === 'http://header-test.invalid:1/',
            expander.get_subtitle());

        section('plaintext warning badge');
        const badge = suffixes
            .filter(p => p.row === expander
                && p.widget.has_css_class('plaintext-warning'))
            .map(p => p.widget)[0];
        check('warning badge present in the row header', Boolean(badge));
        const rowSuffixes = suffixes.filter(p => p.row === expander)
            .map(p => p.widget);
        check('approve button, badges, trash and switch as suffixes',
            rowSuffixes.length === 5
            && rowSuffixes[2].get_label() === 'Approve route'
            && rowSuffixes[3] === badge
            && rowSuffixes[4].has_css_class('tls-warning'));
        check('badge sits ahead of the approve button',
            Boolean(badge) && badge.get_next_sibling() === rowSuffixes[2]);
        // The label states the exposure without a hover.
        const badgeLabel = badge ? (() => {
            for (let w = badge.get_first_child(); w;
                    w = w.get_next_sibling())
                if (w instanceof Gtk.Label)
                    return w.get_label();
            return null;
        })() : null;
        check('badge carries a visible label',
            badgeLabel === 'Unencrypted', String(badgeLabel));
        check('badge explains the exposure on hover', Boolean(badge)
            && badge.get_tooltip_text() ===
                'Plain HTTP sends the API key and prompts unencrypted.');
        check('badge shown for the remote http URL typed above',
            Boolean(badge) && badge.get_visible() === true);
        const badgeCases = [
            ['https://example.com/', false],
            ['http://localhost:8080/', false],
            ['http://127.0.0.5:8080/', false],
            ['http://[::1]:9000/', false],
            ['http://remote.example.com/', true],
            ['', false],
        ];
        for (const [u, visible] of badgeCases) {
            urlRow2.set_text(u);
            check(`badge ${visible ? 'shown' : 'hidden'} for "${u}"`,
                Boolean(badge) && badge.get_visible() === visible,
                urlRow2.get_text());
        }

        section('API key write bumps the key generation');
        // The API key row is an EntryRow subclass too, so the prototype patch
        // above records it; find it by title. This is the wiring that keeps a
        // key edited in prefs from only reaching the orb at the
        // next poll (a 60 s backstop while the stream is connected): a key
        // write must land in the store and then bump the key-generation
        // counter, which is how the prefs process tells the shell to drop its
        // keyring cache and re-poll (config.js bumpKeyGeneration).
        const keyRow = entryRows
            .filter(r => {
                try { return r.get_title() === 'API key'; }
                catch (e) { return false; }
            })
            .pop();
        check('API key row found', Boolean(keyRow));
        const bumpsBefore = bumps.length;
        const writesBefore = keyringWrites.length;
        if (keyRow)
            keyRow.set_text('harness-key-value');
        check('typing a key does not write immediately',
            keyringWrites.length === writesBefore);
        await pump(600);
        check('key write lands after the debounce pause',
            keyringWrites.length === writesBefore + 1 &&
            keyringWrites[keyringWrites.length - 1].key === 'harness-key-value',
            JSON.stringify(keyringWrites.slice(writesBefore)));
        check('key write bumps the key generation',
            bumps.length === bumpsBefore + 1,
            `bumps ${bumpsBefore} -> ${bumps.length}`);

        section('pending writes before close');
        // Two pending debounced writes at once: a server field edit and an
        // API key edit, neither landed yet. The key write is the one at
        // risk: its debounce timer is row-local, so the close flush must
        // write it as well as the servers list.
        const mark2 = 'CLOSE-FLUSH-TEST';
        nameRow.set_text(mark2);
        check('pending server write not landed yet',
            !readConfig(EXT).servers.some(s => s.name === mark2));
        const markKey = 'CLOSE-FLUSH-KEY';
        const writesBeforeClose = keyringWrites.length;
        const bumpsBeforeClose = bumps.length;
        keyRow.set_text(markKey);
        check('pending key write not landed yet',
            keyringWrites.length === writesBeforeClose);
        check('pending key write has not bumped yet',
            bumps.length === bumpsBeforeClose);

        section('flush on window close');
        // close-request is what the window manager's close button fires;
        // the connected flush handler must land both pending writes at
        // once, and the key flush must bump the generation counter too
        // (that bump is how the shell learns about the key change).
        win.emit('close-request');
        check('close-request flushes the pending server write',
            readConfig(EXT).servers.some(s => s.name === mark2));
        check('close-request flushes the pending key write',
            keyringWrites.length === writesBeforeClose + 1 &&
            keyringWrites[keyringWrites.length - 1].key === markKey,
            JSON.stringify(keyringWrites.slice(writesBeforeClose)));
        check('flushed key write bumps the key generation',
            bumps.length === bumpsBeforeClose + 1,
            `bumps ${bumpsBeforeClose} -> ${bumps.length}`);

        section('sharing default states');
        // A server with commands configured starts its sharing group
        // expanded; the unconfigured default is checked in the sharing
        // section above. Placed after the sections that use the main
        // window's rows on purpose: writeConfig would rebuild that window
        // underneath them.
        const sharingExpanders = () => addedRows.filter(w =>
            w instanceof Adw.ExpanderRow
            && w.get_title() === 'Sharing control (optional)');
        const beforeShareBuild = sharingExpanders().length;
        writeConfig(EXT, { servers: [normalizeEntry({
            id: 'share-1', name: 'Share server',
            url: 'http://share.invalid:9000/', shareStart: '/bin/true',
        })] });
        const shareWin = new Adw.PreferencesWindow();
        new PrefsClass().fillPreferencesWindow(shareWin);
        const shareBuilt = sharingExpanders();
        check('a server with commands starts expanded',
            shareBuilt.length === beforeShareBuild + 1
            && shareBuilt[shareBuilt.length - 1].get_expanded());

        // ---- trusted-route gate -------------------------------------------
        // A clean, explicit state for each flow: one plaintext-remote server
        // with a key stored and an empty trusted list. Fresh windows so the
        // gate is evaluated on build, against the stubbed keyring.
        const gateServer = normalizeEntry({ id: 'gate-1', name: 'Gate server',
            url: 'http://gate-test.invalid:9000/' });
        const badgeFor = cls => suffixes
            .filter(p => p.widget.has_css_class(cls))
            .map(p => p.widget).pop();
        const buttonFor = label => buttons.filter(b => {
            try { return b.get_label() === label; }
            catch (e) { return false; }
        }).pop();

        section('trusted-route gate: the blocked row state');
        seedKey('gate-1', 'gate-key');
        writeConfig(EXT, { servers: [gateServer], trustedHosts: [],
            reportedProxyHosts: {} });
        const gateWin = new Adw.PreferencesWindow();
        new PrefsClass().fillPreferencesWindow(gateWin);
        await pump(200);
        const warnBadge2 = badgeFor('plaintext-warning');
        const approveBtn2 = buttonFor('Approve route');
        const gateRow = expanderRows[expanderRows.length - 1];
        check('the blocked row is marked route-blocked',
            Boolean(gateRow) && gateRow.has_css_class('route-blocked'));
        check('the yellow badge is hidden while blocked',
            Boolean(warnBadge2) && warnBadge2.get_visible() === false);
        check('the approve button shows while blocked',
            Boolean(approveBtn2) && approveBtn2.get_visible() === true);

        section('trusted-route gate: approval adds the host');
        approveBtn2.emit('clicked');
        const gateDialog = dialogs.length
            ? dialogs[dialogs.length - 1].dialog : null;
        check('approval dialog opened', Boolean(gateDialog));
        const trustEntry = dialogs.slice().reverse()
            .find(d => d.dialog === gateDialog && d.response === 'trust');
        check('the dialog names the host on the confirm button',
            Boolean(trustEntry)
            && trustEntry.label === 'I trust this route to gate-test.invalid',
            trustEntry ? trustEntry.label : 'no trust response');
        check('the dialog heading names the host',
            Boolean(gateDialog)
            && gateDialog.heading.includes('gate-test.invalid'));
        check('the dialog body says the key can be used under the user\'s '
            + 'name',
            Boolean(gateDialog)
            && gateDialog.body.includes('API key')
            && gateDialog.body.includes('under your name'),
            gateDialog ? gateDialog.body : '');
        check('the dialog offers no security-notes button',
            !dialogs.slice().reverse()
                .some(d => d.dialog === gateDialog && d.response === 'notes'));
        gateDialog.emit('response', 'trust');
        await pump(100);
        check('approval adds the host to the trusted list',
            readConfig(EXT).trustedHosts.includes('gate-test.invalid'),
            JSON.stringify(readConfig(EXT).trustedHosts));
        check('the row un-blocks after approval',
            Boolean(warnBadge2) && warnBadge2.get_visible() === true
            && Boolean(approveBtn2) && approveBtn2.get_visible() === false
            && !gateRow.has_css_class('route-blocked'));
        const trustRow = groupAdds
            .filter(g => g.group.title === 'Trusted hosts'
                && g.widget instanceof Adw.ActionRow
                && g.widget.title === 'gate-test.invalid').pop();
        check('the trusted-hosts group lists the host', Boolean(trustRow));

        section('trusted-route gate: Forget removes the host');
        // The user may have a server row open while forgetting a host; the
        // rebuild Forget triggers must not collapse it.
        gateRow.set_expanded(true);
        const forgetBtn = trustRow ? actionSuffixes
            .filter(a => a.row === trustRow.widget)
            .map(a => a.widget)
            .find(w => {
                try { return w.get_label() === 'Forget'; }
                catch (e) { return false; }
            }) : null;
        check('Forget button found', Boolean(forgetBtn));
        if (forgetBtn)
            forgetBtn.emit('clicked');
        await pump(100);
        check('Forget removes the host from the list',
            !readConfig(EXT).trustedHosts.includes('gate-test.invalid'));
        // Forget re-renders the server rows, so the live badges are the
        // newest recorded ones, not the approval-flow handles above.
        const warnBadge3 = badgeFor('plaintext-warning');
        check('the yellow badge stays hidden while blocked again',
            Boolean(warnBadge3) && warnBadge3.get_visible() === false);
        const gateRowAfter = expanderRows[expanderRows.length - 1];
        check('the row is marked blocked again after Forget',
            Boolean(gateRowAfter) && gateRowAfter.has_css_class('route-blocked'));
        check('the server row stays expanded across the Forget rebuild',
            Boolean(gateRowAfter) && gateRowAfter.get_expanded() === true,
            String(gateRowAfter && gateRowAfter.get_expanded()));

        section('trusted-route gate: the proxy approval row');
        writeConfig(EXT, { servers: [gateServer], trustedHosts: [],
            reportedProxyHosts: { 'gate-1': 'proxy-test.invalid' } });
        seedKey('gate-1', 'gate-key');
        const proxyWin = new Adw.PreferencesWindow();
        new PrefsClass().fillPreferencesWindow(proxyWin);
        await pump(200);
        const proxyRow = addedRows.find(w => w instanceof Adw.ActionRow
            && w.title.includes('proxy-test.invalid'));
        check('the proxy row names the reported host', Boolean(proxyRow));
        const proxyApprove = proxyRow ? actionSuffixes
            .filter(a => a.row === proxyRow)
            .map(a => a.widget)
            .find(w => {
                try { return w.get_label() === 'Approve'; }
                catch (e) { return false; }
            }) : null;
        check('the proxy row carries an Approve button',
            Boolean(proxyApprove));
        if (proxyApprove)
            proxyApprove.emit('clicked');
        const proxyDialog = dialogs.length
            ? dialogs[dialogs.length - 1].dialog : null;
        check('the proxy approval dialog opened', Boolean(proxyDialog));
        check('the proxy dialog names the proxy host',
            Boolean(proxyDialog)
            && proxyDialog.heading.includes('proxy-test.invalid'));
        if (proxyDialog)
            proxyDialog.emit('response', 'trust');
        await pump(100);
        check('proxy approval adds the host to the trusted list',
            readConfig(EXT).trustedHosts.includes('proxy-test.invalid'));
        check('proxy approval clears the recorded proxy entry',
            !('gate-1' in readConfig(EXT).reportedProxyHosts),
            JSON.stringify(readConfig(EXT).reportedProxyHosts));

        section('trusted-route gate: an external approval updates an open window');
        // The Shell can approve a route from the orb menu, writing
        // trusted-hosts from another process. simulateExternalChange models
        // that write; the open window must reflect it without a rebuild.
        const syncServer = normalizeEntry({ id: 'sync-1',
            name: 'Sync server', url: 'http://sync-test.invalid:9000/' });
        seedKey('sync-1', 'sync-key');
        writeConfig(EXT, { servers: [syncServer], trustedHosts: [],
            reportedProxyHosts: {} });
        const syncWin = new Adw.PreferencesWindow();
        new PrefsClass().fillPreferencesWindow(syncWin);
        await pump(200);
        const syncRow = expanderRows[expanderRows.length - 1];
        check('the row starts blocked',
            Boolean(syncRow) && syncRow.has_css_class('route-blocked'));
        simulateExternalChange(EXT, { trustedHosts: ['sync-test.invalid'] });
        await pump(100);
        check('the external approval un-blocks the open row',
            Boolean(syncRow) && !syncRow.has_css_class('route-blocked'));
        // The row's own widgets, found through the row (not by recency).
        const syncSuffixes = suffixes.filter(p => p.row === syncRow)
            .map(p => p.widget);
        const syncApprove = syncSuffixes.find(w => {
            try { return w.get_label() === 'Approve route'; }
            catch (e) { return false; }
        });
        const syncWarn = syncSuffixes.find(w => w.has_css_class('plaintext-warning'));
        check('the approve button hides after the external approval',
            Boolean(syncApprove) && syncApprove.get_visible() === false);
        check('the yellow badge shows after the external approval',
            Boolean(syncWarn) && syncWarn.get_visible() === true);
        const syncTrustRow = groupAdds
            .filter(g => g.group.title === 'Trusted hosts'
                && g.widget instanceof Adw.ActionRow
                && g.widget.title === 'sync-test.invalid').pop();
        check('the trusted-hosts group lists the externally approved host',
            Boolean(syncTrustRow));

        section('certificate warning badge: the approved-host state');
        // The shell records the observed certificate flags in the
        // observation cache; the row shows the badge for an approved HTTPS
        // host whose problem is not an unknown CA, with the label from the
        // same tlsCertReason the menu badge uses.
        const tlsRowServer = normalizeEntry({ id: 'tls-row-1',
            name: 'TLS row server', url: 'https://tls-row.invalid:8443/' });
        writeConfig(EXT, { servers: [tlsRowServer], trustedHosts: [],
            tlsObservations: { 'tls-row-1': { flags: 3,
                host: 'tls-row.invalid' } },
            reportedProxyHosts: {} });
        const tlsBadgeWin = new Adw.PreferencesWindow();
        new PrefsClass().fillPreferencesWindow(tlsBadgeWin);
        await pump(200);
        const tlsRowBadge = badgeFor('tls-warning');
        check('the certificate badge is hidden while the host is unapproved',
            Boolean(tlsRowBadge) && tlsRowBadge.get_visible() === false);
        simulateExternalChange(EXT, { trustedHosts: ['tls-row.invalid'] });
        await pump(100);
        check('the certificate badge shows after the host is approved',
            Boolean(tlsRowBadge) && tlsRowBadge.get_visible() === true);
        // The label comes from the same tlsCertReason the menu badge uses;
        // GTK4 has no get_children, so walk the badge's widgets as the
        // plaintext-badge check above does.
        const tlsRowLabel = tlsRowBadge ? (() => {
            for (let w = tlsRowBadge.get_first_child(); w;
                    w = w.get_next_sibling())
                if (w instanceof Gtk.Label)
                    return w.get_label();
            return null;
        })() : null;
        check('the badge label is the shared tlsCertReason text',
            tlsRowLabel === 'Hostname mismatch', String(tlsRowLabel));

        section('certificate warning badge: the hidden cases');
        // An unknown-CA-only certificate is the endorsement the user chose:
        // no badge even when trusted. A plaintext entry never shows the
        // certificate badge, whatever the record says.
        writeConfig(EXT, { servers: [tlsRowServer],
            trustedHosts: ['tls-row.invalid'],
            tlsObservations: { 'tls-row-1': { flags: 1,
                host: 'tls-row.invalid' } },
            reportedProxyHosts: {} });
        const ownCaWin = new Adw.PreferencesWindow();
        new PrefsClass().fillPreferencesWindow(ownCaWin);
        await pump(200);
        const ownCaBadge = badgeFor('tls-warning');
        check('the badge stays hidden for an unknown-CA-only certificate',
            Boolean(ownCaBadge) && ownCaBadge.get_visible() === false);
        const httpRowServer = normalizeEntry({ id: 'http-row-1',
            name: 'HTTP row server', url: 'http://http-row.invalid:9000/' });
        writeConfig(EXT, { servers: [httpRowServer],
            trustedHosts: ['http-row.invalid'],
            tlsObservations: { 'http-row-1': { flags: 3,
                host: 'http-row.invalid' } },
            reportedProxyHosts: {} });
        const httpRowWin = new Adw.PreferencesWindow();
        new PrefsClass().fillPreferencesWindow(httpRowWin);
        await pump(200);
        const httpRowBadge = badgeFor('tls-warning');
        check('the badge stays hidden on a plaintext entry',
            Boolean(httpRowBadge) && httpRowBadge.get_visible() === false);

        section('certificate gate: the blocked row in prefs');
        // Full parity with the plaintext block: an unapproved HTTPS host
        // with an observed unverified certificate gets the grayed title
        // and an Approve route button; the button opens the certificate
        // dialog, and approving adds the host to the shared list.
        writeConfig(EXT, { servers: [tlsRowServer], trustedHosts: [],
            tlsObservations: { 'tls-row-1': {
                flags: 3, host: 'tls-row.invalid',
                subject: 'CN=wrong.host.local',
                issuer: 'CN=localhost', notAfter: '2027-12-21' } },
            reportedProxyHosts: {} });
        const tlsBlockWin = new Adw.PreferencesWindow();
        new PrefsClass().fillPreferencesWindow(tlsBlockWin);
        await pump(200);
        const tlsBlockRow = expanderRows[expanderRows.length - 1];
        check('the blocked HTTPS row is marked route-blocked',
            Boolean(tlsBlockRow) && tlsBlockRow.has_css_class('route-blocked'));
        const tlsApproveBtn = buttonFor('Approve route');
        check('the approve button shows for the blocked HTTPS row',
            Boolean(tlsApproveBtn) && tlsApproveBtn.get_visible() === true);
        const tlsBlockBadge = badgeFor('tls-warning');
        check('the certificate badge is hidden while the row is blocked',
            Boolean(tlsBlockBadge) && tlsBlockBadge.get_visible() === false);
        tlsApproveBtn.emit('clicked');
        const tlsBlockDialog = dialogs.length
            ? dialogs[dialogs.length - 1].dialog : null;
        check('the certificate approval dialog opened', Boolean(tlsBlockDialog));
        check('the dialog heading names the host',
            Boolean(tlsBlockDialog)
            && tlsBlockDialog.heading.includes('tls-row.invalid'),
            tlsBlockDialog ? tlsBlockDialog.heading : 'no dialog');
        check('the dialog body names the certificate from the record',
            Boolean(tlsBlockDialog)
            && tlsBlockDialog.body.includes('CN=wrong.host.local')
            && tlsBlockDialog.body.includes('2027-12-21'),
            tlsBlockDialog ? tlsBlockDialog.body : '');
        const tlsBlockTrust = dialogs.slice().reverse()
            .find(d => d.dialog === tlsBlockDialog && d.response === 'trust');
        check('the dialog confirm button names the host',
            Boolean(tlsBlockTrust)
            && tlsBlockTrust.label === "I trust this host's certificate",
            tlsBlockTrust ? tlsBlockTrust.label : 'no trust response');
        tlsBlockDialog.emit('response', 'trust');
        await pump(100);
        check('approval adds the host to the trusted list',
            readConfig(EXT).trustedHosts.includes('tls-row.invalid'),
            JSON.stringify(readConfig(EXT).trustedHosts));
        check('the row un-blocks after approval',
            Boolean(tlsBlockRow)
            && !tlsBlockRow.has_css_class('route-blocked'));
        check('the row shows the certificate badge after approval',
            Boolean(tlsBlockBadge) && tlsBlockBadge.get_visible() === true);

        section('certificate gate: a record for another host is ignored');
        // A URL edit since the observation leaves the record keyed to the
        // old host; it must not decide the row (block or badge) or feed
        // the dialog, until the shell observes the new host.
        writeConfig(EXT, { servers: [tlsRowServer], trustedHosts: [],
            tlsObservations: { 'tls-row-1': {
                flags: 3, host: 'other.invalid' } },
            reportedProxyHosts: {} });
        const tlsMismatchWin = new Adw.PreferencesWindow();
        new PrefsClass().fillPreferencesWindow(tlsMismatchWin);
        await pump(200);
        const tlsMismatchRow = expanderRows[expanderRows.length - 1];
        check('a record for another host does not block the row',
            Boolean(tlsMismatchRow)
            && !tlsMismatchRow.has_css_class('route-blocked'));
        const tlsMismatchBadge = badgeFor('tls-warning');
        check('a record for another host shows no badge',
            Boolean(tlsMismatchBadge)
            && tlsMismatchBadge.get_visible() === false);
    } finally {
        // The config store is the in-memory stub, so there is nothing to
        // restore; only the monkey-patches and the generated file go.
        Gtk.Button.prototype.connect = origBtnConnect;
        Gtk.DragSource.prototype.connect = origDsConnect;
        Adw.EntryRow.prototype.connect = origEntryConnect;
        Adw.ExpanderRow.prototype.add_prefix = origAddPrefix;
        Adw.ExpanderRow.prototype.add_suffix = origAddSuffix;
        Adw.ExpanderRow.prototype.add_row = origAddRow;
        Adw.MessageDialog.prototype.add_response = origAddResponse;
        Adw.PreferencesGroup.prototype.add = origGroupAdd;
        Adw.ActionRow.prototype.add_suffix = origActionAddSuffix;
        try { GLib.unlink(UNDER_TEST); } catch (e) { /* best effort */ }
    }

    section('summary');
    print(`  ${passes} passed, ${failures} failed`);
    if (failures > 0)
        throw new Error(`${failures} prefs-headless check(s) failed`);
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
