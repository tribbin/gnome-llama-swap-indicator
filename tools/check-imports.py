#!/usr/bin/env python3
# Check every named import from a relative path resolves to a real file
# and a real export. GJS link-checks named exports at load time, but the
# UI modules and extension.js cannot be loaded headless (the resource://
# dependencies fail first), so this catches the mistake class there.
import re
import os
import sys

root = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), os.pardir, 'extension')
imp_re = re.compile(r"import\s*\{([^}]*)\}\s*from\s*'([^']+)'", re.S)
bad = 0
checked = 0
for dirpath, _, names in os.walk(root):
    for n in sorted(names):
        if not n.endswith('.js'):
            continue
        f = os.path.join(dirpath, n)
        src = open(f).read()
        for m in imp_re.finditer(src):
            raw, target = m.group(1), m.group(2)
            if not target.startswith('.'):
                continue
            checked += 1
            imports = [x.strip().split(' as ')[0].strip()
                       for x in raw.split(',') if x.strip()]
            tpath = os.path.normpath(os.path.join(os.path.dirname(f), target))
            if not os.path.exists(tpath):
                print(f"MISSING FILE: {f} -> {target}")
                bad += 1
                continue
            tsrc = open(tpath).read()
            for nm in imports:
                p1 = re.compile(r"export\s+(function|const|let|var|class)\s+"
                                + re.escape(nm) + r"\b")
                p2 = re.compile(r"export\s*\{[^}]*\b" + re.escape(nm) + r"\b")
                if not p1.search(tsrc) and not p2.search(tsrc):
                    print(f"BAD IMPORT: {f}: '{nm}' not exported by {target}")
                    bad += 1
print(f"checked {checked} relative named imports, {bad} bad")
sys.exit(1 if bad else 0)
