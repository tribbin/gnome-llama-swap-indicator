// Verify that an unavailable schema cannot crash configuration loading or
// touch a legacy JSON file. Run with HOME set to a fresh temp directory.
import GLib from 'gi://GLib';
import { readConfig, writeConfig, bumpKeyGeneration, onChange, dispose,
         normalizeEntry } from '../extension/js/io/config.js';

const home = GLib.getenv('LLAMA_SWAP_TEST_HOME');
if (!home || home === '/' || GLib.get_home_dir() !== home)
    throw new Error('refusing to test the fallback outside its isolated HOME');

const dir = GLib.build_filenamev([home, '.config', 'llama-swap-indicator']);
const file = GLib.build_filenamev([dir, 'config.json']);
if (GLib.file_test(file, GLib.FileTest.EXISTS))
    throw new Error('refusing to overwrite an existing config file');

GLib.mkdir_with_parents(dir, 0o700);
const oldConfig = JSON.stringify({ servers: [
    { id: 'legacy-file', url: 'http://old.example.invalid' },
] });
GLib.file_set_contents(file, oldConfig);

const missingExtension = GLib.build_filenamev([home, 'no-compiled-schema']);
let passes = 0;
function check(label, condition) {
    print(`  ${condition ? 'ok  ' : 'FAIL'} ${label}`);
    if (!condition)
        throw new Error(label);
    passes++;
}

const initial = readConfig(missingExtension);
check('missing schema returns safe defaults', initial.servers.length === 0
    && initial.pollSeconds === 5 && initial.keyGeneration === 0
    && initial.trustedHosts.length === 0
    && Object.keys(initial.reportedProxyHosts).length === 0);

const entry = normalizeEntry({ id: 'fallback-test', url: 'http://example.invalid:8080' });
const result = writeConfig(missingExtension, { servers: [entry], pollSeconds: 8,
    trustedHosts: ['should-not-persist.example'] });
check('unavailable schema does not pretend to persist settings',
    result.servers.length === 0 && result.pollSeconds === 5
    && result.trustedHosts.length === 0);

bumpKeyGeneration(missingExtension);
check('missing schema leaves key-change counter at default',
    readConfig(missingExtension).keyGeneration === 0);

check('unavailable schema has a harmless unsubscribe',
    typeof onChange(missingExtension, () => {}) === 'function');

dispose();
check('a fresh schema attempt still returns safe defaults',
    readConfig(missingExtension).servers.length === 0);

const [ok, bytes] = GLib.file_get_contents(file);
check('legacy JSON file is not read or overwritten',
    ok && new TextDecoder().decode(bytes) === oldConfig);

print(`  ${passes} passed, 0 failed`);
