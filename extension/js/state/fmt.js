// %s and %d substitution for translatable strings with interpolated values.
// String.prototype.format only exists inside the Shell process, and the pure
// modules must stay loadable in the gjs harness, so the format mechanism is
// one pure helper that works wherever the strings are built.
export function fmt(template, ...args) {
    let i = 0;
    return String(template).replace(/%[sd]/g, () => {
        const v = args[i++];
        return (v === null || v === undefined) ? '' : String(v);
    });
}