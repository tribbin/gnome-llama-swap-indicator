// Extract live per-slot signals from llama.cpp log lines. Slot lines carry
// the slot id ("id  0 | task 2759"); parallel sessions are parallel slots,
// so the caller keys live state by it (id null on older log formats, which
// then behave like a single anonymous bucket). Returns one of:
//   { id, start: true }                launch_slot_: progress starts from zero
//   { id, end: true }                  release: the slot finished its task
//   { id, phase: 'prefill', progress } prompt processing line, progress 0..1
//   { id, phase: 'generating', rate }  tg_3s line; rate null until the first
//                                      timed sample
//   null                               unrelated or unparseable line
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
