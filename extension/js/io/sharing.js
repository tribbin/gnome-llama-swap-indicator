// Optional per-server sharing commands. GLib.shell_parse_argv parses them,
// so no shell is involved. Status output is matched as whole words.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

// Expand a leading ~ in the first argv word: GLib.shell_parse_argv does not
// do tilde expansion (no shell involved), while prefs command fields commonly
// hold ~ paths. Only "~" and "~/" as the whole first word expand; a "~user"
// form is left alone. Returns a copy.
export function expandArgv(argv) {
    if (!argv || argv.length === 0)
        return [];
    const out = argv.slice();
    const first = out[0];
    if (first === '~')
        out[0] = GLib.get_home_dir();
    else if (first.startsWith('~/'))
        out[0] = GLib.build_filenamev([GLib.get_home_dir(), first.slice(2)]);
    return out;
}

// The three command strings for an entry, trimmed; empty string when absent.
export function shareParts(entry) {
    const e = entry || {};
    return {
        status: (e.shareStatus || '').trim(),
        stop: (e.shareStop || '').trim(),
        start: (e.shareStart || '').trim(),
    };
}

// What sharing UI an entry gets:
//   { kind: 'none' }                          no stop and no start: nothing
//   { kind: 'toggle', status, stop, start }   one state row, click toggles
//   { kind: 'actions', stop, start }          one or two action rows
// A lone status command with no stop/start is not actionable, so it shows
// nothing (no stop and start means no sharing row).
export function sharePlan(entry) {
    const p = shareParts(entry);
    if (!p.stop && !p.start)
        return { kind: 'none' };
    if (p.status)
        return { kind: 'toggle', status: p.status, stop: p.stop, start: p.start };
    return { kind: 'actions', stop: p.stop, start: p.start };
}

// Pure status convention. The exit status is honored first: a failed
// command reads as unknown whatever its output says. Output matches whole
// words only (word boundaries), so a bigger word containing off/on does not
// read as that state. Returns 'on', 'off', or null (unknown).
export function parseShareState(stdout, exitStatus) {
    if (exitStatus !== 0)
        return null;
    const out = (stdout || '').trim();
    if (out === '')
        return 'on';
    if (/\b(off|blocked)\b/i.test(out))
        return 'off';
    if (/\b(on|allowed)\b/i.test(out))
        return 'on';
    return null;
}

// Display text for the toggle row. The state words match the status
// command's own vocabulary (allowed/blocked), so the menu shows the same
// words the script prints. No click hint: trial and error is enough.
export function shareRowText(state, _ = (s) => s) {
    if (state === 'on')
        return _('Sharing: allowed');
    if (state === 'off')
        return _('Sharing: blocked');
    return _('Sharing: unknown');
}

// Which command a toggle click should run: 'stop' when on, 'start' when off,
// null when unknown.
export function shareClickAction(state) {
    if (state === 'on')
        return 'stop';
    if (state === 'off')
        return 'start';
    return null;
}

// Whether the toggle row should be clickable for the given state: only when
// the action that state implies is actually configured.
export function shareToggleAvailable(plan, state) {
    if (!plan || plan.kind !== 'toggle')
        return false;
    if (state === 'on')
        return Boolean(plan.stop);
    if (state === 'off')
        return Boolean(plan.start);
    return false;
}

// Bound on a status command: a script that hangs (a lock, a network call)
// must not wedge the sharing row for the session. Longer than the keyring's
// 3 s read timeout because shell scripts can be slower; short enough that a
// hung script cannot freeze the row for long.
export const SHARE_STATUS_TIMEOUT_MS = 10000;
let _statusTimeoutMs = SHARE_STATUS_TIMEOUT_MS;

// Test hook: shrink the timeout so the hang path runs without a long sleep.
export function setStatusTimeoutForTest(ms) {
    _statusTimeoutMs = ms;
}

// Run a command line, capture stdout and the exit status, call cb with
// { stdout, exitStatus } or { error }. A malformed, missing or
// non-executable command is reported through cb, not thrown. A command
// that outlasts the status timeout is answered with an error and its
// process is killed.
function runCommand(cmdline, cb) {
    // shell_parse_argv throws on a malformed line; it must become a cb
    // answer, or the caller's pending guard never clears.
    let parsed;
    try {
        parsed = GLib.shell_parse_argv(cmdline);
    } catch (e) {
        cb({ error: e.message });
        return;
    }
    const argv = expandArgv(parsed[1]);
    let proc;
    try {
        proc = Gio.Subprocess.new(argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    } catch (e) {
        cb({ error: e.message });
        return;
    }
    // First answer wins: the timeout, the command's output or a spawn-time
    // error; the rest drop, the keyring readMap pattern.
    let settled = false;
    let timerId = null;
    const answer = r => {
        if (settled)
            return;
        settled = true;
        if (timerId) {
            GLib.source_remove(timerId);
            timerId = null;
        }
        cb(r);
    };
    timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, _statusTimeoutMs, () => {
        timerId = null;
        // Kill the hung process so it cannot accumulate across the 30 s
        // refreshes. force_exit on a process that has just exited is a
        // no-op; the catch only covers that race.
        try {
            proc.force_exit();
        } catch (e) {
            // already gone
        }
        answer({ error: 'timed out' });
        return false;
    });
    const onDone = (p, res) => {
        // After the timeout the process is killed: get_exit_status() on a
        // signal-killed process journals a GLib-GIO-CRITICAL that try/catch
        // cannot catch, so drop the late callbacks. The guard inside the
        // wait callback below covers a timeout landing mid-wait.
        if (settled)
            return;
        let stdout = '';
        try {
            stdout = p.communicate_utf8_finish(res)[1] || '';
        } catch (e) {
            answer({ error: e.message });
            return;
        }
        // communicate_utf8_finish reads to EOF but the process may not be
        // reaped yet; wait so get_exit_status() is valid.
        try {
            p.wait_async(null, (p2, res2) => {
                if (settled)
                    return;
                let exitStatus = -1;
                try {
                    p2.wait_finish(res2);
                    exitStatus = p2.get_exit_status();
                } catch (e) {
                    // leave -1
                }
                answer({ stdout, exitStatus });
            });
        } catch (e) {
            answer({ stdout, exitStatus: -1 });
        }
    };
    // The first argument is stdin. This command does not write one.
    proc.communicate_utf8_async(null, null, onDone);
}

// Async status read for one entry. cb receives null when the entry has no
// status command, else { state } where state is 'on'/'off'/null. The caller
// re-derives the display text via shareRowText.
export function shareStatusAsync(entry, cb) {
    const p = shareParts(entry);
    if (!p.status) {
        cb(null);
        return;
    }
    runCommand(p.status, (r) => {
        if (r.error) {
            cb({ state: null });
            return;
        }
        cb({ state: parseShareState(r.stdout, r.exitStatus) });
    });
}

// Run an entry's stop or start command via the caller's spawn(cmd, args), so
// the caller controls how subprocesses are launched and logged. Returns
// whether the command launched: a malformed line or a failed spawn both
// report false.
export function shareRun(entry, which, spawn) {
    const p = shareParts(entry);
    const cmdline = which === 'stop' ? p.stop : p.start;
    if (!cmdline)
        return false;
    let parsed;
    try {
        parsed = GLib.shell_parse_argv(cmdline);
    } catch (e) {
        return false;
    }
    const argv = expandArgv(parsed[1]);
    return spawn(argv[0], argv.slice(1));
}
