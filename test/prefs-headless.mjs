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
import Gtk from 'gi://Gtk';
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import { readConfig, bumps } from './config-stub.mjs';
import { writes as keyringWrites } from './keyring-stub.mjs';
import { isPlaintextRemote } from '../extension/js/config.js';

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

    const extImport = "import { ExtensionPreferences } from "
        + "'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';";
    if (!src.includes(extImport)) {
        print('FATAL: ExtensionPreferences import not found in prefs.js');
        return false;
    }
    // Stub with the real extension path baked in, so readConfig finds the
    // JSON.stringify gives a correctly quoted JS string.
    const stub = 'class ExtensionPreferences {\n'
        + '    constructor() {\n'
        + '        this.path = ' + JSON.stringify(EXT) + ';\n'
        + '        this.dir = this.path;\n'
        + '    }\n'
        + '}';
    src = src.replace(extImport, stub);
    // The config store is the in-memory stub (see the header note), so the
    // harness can never write the live dconf; the keyring is stubbed too, so
    // a key-row write stays in memory as well.
    src = src.replace("from './js/config.js'", "from './config-stub.mjs'");
    src = src.replace("from './js/keyring.js'", "from './keyring-stub.mjs'");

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
    // intro row (an Adw.ActionRow among the EntryRows) can be checked.
    const addedRows = [];
    const origAddRow = Adw.ExpanderRow.prototype.add_row;
    Adw.ExpanderRow.prototype.add_row = function (widget) {
        addedRows.push(widget);
        return origAddRow.call(this, widget);
    };

    try {
        const mod = await import('./prefs-under-test.mjs');
        const computeReorder = mod.computeReorder;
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
        // The section intro is a single Adw.ActionRow (title plus wrapping
        // subtitle); EntryRows are not ActionRows, so this finds it alone.
        const shareRow = addedRows.find(w => w instanceof Adw.ActionRow);
        check('sharing info row present',
            Boolean(shareRow) && shareRow.title === 'Sharing control (optional)');
        check('sharing explanation is the row subtitle',
            Boolean(shareRow)
            && shareRow.subtitle.includes('Scripts the menu runs'));
        check('subtitle does not repeat the optional hint',
            Boolean(shareRow) && !shareRow.subtitle.startsWith('Optional'));
        check('status row subtitle carries the convention',
            entryRows.some(r => (r.subtitle || '').includes('off/blocked')));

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
        check('badge follows switch and trash as a suffix',
            rowSuffixes.length === 3 && rowSuffixes[2] === badge);
        check('badge sits between title and trash',
            Boolean(badge) && badge.get_next_sibling() === rowSuffixes[1]);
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
        // API key edit, neither landed yet. The key write is the one that
        // used to be lost: its debounce timer is row-local and the close
        // flush only wrote the servers list.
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
    } finally {
        // The config store is the in-memory stub, so there is nothing to
        // restore; only the monkey-patches and the generated file go.
        Gtk.Button.prototype.connect = origBtnConnect;
        Gtk.DragSource.prototype.connect = origDsConnect;
        Adw.EntryRow.prototype.connect = origEntryConnect;
        Adw.ExpanderRow.prototype.add_prefix = origAddPrefix;
        Adw.ExpanderRow.prototype.add_suffix = origAddSuffix;
        Adw.ExpanderRow.prototype.add_row = origAddRow;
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
