// Live per-slot signals for the running models: which phase each parallel
// session slot is in, and when a slot stops emitting lines. Plain data in
// and out, no shell imports, so the gjs harness can load this module.

// A slot whose lines stop (finished during a stream gap, so no release
// line arrived) drops out after this window; working slots emit every few
// seconds, so the window only catches stopped ones.
export const SLOT_WINDOW_SEC = 20;

// Drop slots silent past the window. Rendering prunes too, so a stale slot
// leaves the rows without waiting for the next signal.
export function pruneStaleSlots(slots, now) {
    for (const [id, entry] of [...slots]) {
        if (now - entry.at > SLOT_WINDOW_SEC)
            slots.delete(id);
    }
}

// Apply one parsed log signal (logstate.js) to the live-slot map, in
// place.
export function applySlotSignal(slots, model, signal, now) {
    // The model is part of the key because two models can each have a
    // slot 0.
    const key = `${model}|${signal.id}`;
    if (signal.end) {
        slots.delete(key);
    } else if (signal.start) {
        // The slot took a new task: its progress starts from zero.
        slots.set(key, { model,
            phase: 'prefill', progress: null, rate: null, at: now });
    } else {
        const prev = slots.get(key);
        // Once prefill is complete, another old progress line must not
        // move this slot backwards.
        if (signal.phase === 'prefill'
            && prev && prev.phase === 'generating')
            return;
        slots.set(key, {
            model,
            phase: signal.phase,
            progress: signal.phase === 'prefill' ? signal.progress : null,
            rate: signal.phase === 'generating'
                ? (signal.rate || (prev && prev.rate) || null) : null,
            at: now,
        });
    }
    pruneStaleSlots(slots, now);
}
