// Pending-unload marks for the per-model Unload chips, and the chip state
// they drive. Plain data in, plain data out, so the gjs harness can test
// what the Shell side cannot.

// The chip for one model. A pending mark reads "Unloading ..." and is inert
// until the unload is confirmed; otherwise it offers Unload, clickable only
// while the model is ready.
export function unloadChip(model, unloadable, pending) {
    return {
        label: pending ? 'Unloading ...' : `Unload ${model}`,
        active: unloadable && !pending,
    };
}

// The pending marks that survive a status update: those whose model the
// server still lists. A model that left the list has no block, so its mark
// is moot. Returns a new set; `pending` is not mutated.
export function pruneUnloading(models, pending) {
    const listed = new Set(models.map(m => m.model));
    const kept = new Set();
    for (const model of pending) {
        if (listed.has(model))
            kept.add(model);
    }
    return kept;
}