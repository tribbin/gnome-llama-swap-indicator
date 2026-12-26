// The API key row of the prefs dialog: a password entry bound to one
// server's keyring slot. Populated asynchronously; writes are
// debounced, and the programmatic fill does not trigger a redundant
// write.
//
// The keyring and config functions and the translation function are
// injected, so the headless prefs test can load this against stubs and
// the module never touches a live dconf or Secret Service on its own.
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';

// After every successful write the key-generation counter is bumped
// (bumpKeyGeneration): the Secret Service gives the shell no change
// signal, and the counter is how the prefs process tells the shell to
// drop its keyring cache and re-poll. onWritten, when given, runs
// after a successful write too: the trusted-route gate needs key
// presence, so a key edit re-evaluates the row's gate state.
//
// pendingFlushes is the window-level list the close flush drains, so a
// key typed within the debounce window of closing the dialog still
// lands.
export function makeKeyRow(entry, {
    getKey, setKey, bumpKeyGeneration, pendingFlushes, onWritten, _,
}) {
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
                bumpKeyGeneration();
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