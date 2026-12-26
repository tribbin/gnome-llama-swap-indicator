// Pure drag-reorder math for the prefs server list: the new list after
// moving the item at fromIndex to sit immediately before (insertBefore
// true) or after toIndex. Pure and free of config and widget calls, so
// the test harness loads this directly; a real drag cannot be
// simulated headlessly.

export function computeReorder(list, fromIndex, toIndex, insertBefore) {
    const out = list.slice();
    const item = out.splice(fromIndex, 1)[0];
    // After removing the dragged item, the target's index shifts down by one if
    // it sat after the dragged one.
    const toAdj = (fromIndex < toIndex) ? toIndex - 1 : toIndex;
    const insertIdx = insertBefore ? toAdj : toAdj + 1;
    out.splice(insertIdx, 0, item);
    return out;
}