// Per-slot signals from llama.cpp log lines. Parallel sessions are parallel
// slots. A line with no slot id is one anonymous bucket.
export function logState(line) {
    const idMatch = /\bid\s+(\d+)/.exec(line);
    const id = idMatch ? Number(idMatch[1]) : null;
    if (/release:/.test(line))
        return { id, end: true };
    if (/launch_slot_:/.test(line))
        return { id, start: true };
    if (/prompt processing/.test(line)) {
        const match = /\bprogress\s*=\s*(\d+(?:\.\d+)?)(?![\d.])/.exec(line);
        if (match && Number(match[1]) <= 1) {
            const progress = Number(match[1]);
            return progress === 1 ? { id, phase: 'generating', rate: null }
                : { id, phase: 'prefill', progress };
        }
        return null;
    }
    if (/prompt eval time/.test(line))
        return { id, phase: 'generating', rate: null };
    if (/\bprint_timing:/.test(line)) {
        const match = /\btg_3s\s*=\s*([0-9]+(?:\.[0-9]+)?)\s+t\/s\b/.exec(line);
        if (match && Number(match[1]) > 0)
            return { id, phase: 'generating', rate: Number(match[1]) };
    }
    return null;
}
