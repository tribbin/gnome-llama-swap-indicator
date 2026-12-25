// The panel button and the menu row and chip widgets for the server
// indicator: the read-only data rows, the route-badge warning rows, and
// the per-model Unload chip. Shell widgets at runtime, so like the UI
// module the gjs harness cannot load this and tests must not import it.
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { gettext as _ }
    from 'resource:///org/gnome/shell/extensions/extension.js';
import { unloadChip } from '../state/unloadstate.js';

// Center the dropdown on the orb; BoxPointer clamps it at screen edges.
export function makeButton(label) {
    const button = new PanelMenu.Button(0.5, label, false);
    const icon = new St.Icon({ icon_size: 16 });
    button.add_child(icon);
    return { button, icon };
}

// The data-row base style; callers compose margins on top of it.
export const DATA_ROW_STYLE = 'padding-top: 2px; padding-bottom: 2px;';

// activate:false instead of the shell's reactive:false read-only pattern:
// reactive:false makes St add :insensitive, and the theme paints
// insensitive menu items muted.
const READ_ONLY = { activate: false, can_focus: false, hover: false };

// The per-model Unload chip: a self-highlighting pill (the theme's row
// highlight would light the whole row); the translucent gray adapts to theme.
const CHIP_STYLE = 'padding: 2px 18px; border-radius: 9999px;'
    + ' background-color: rgba(128, 128, 128, 0.2);'
    + ' border: 1px solid rgba(128, 128, 128, 0.45);';
const CHIP_HOVER_STYLE = 'padding: 2px 18px; border-radius: 9999px;'
    + ' background-color: rgba(128, 128, 128, 0.38);'
    + ' border: 1px solid rgba(128, 128, 128, 0.6);';
// Loading and unloading show the chip disabled rather than absent, so the
// block keeps one shape and the menu does not jump when the model is ready.
const CHIP_DISABLED_STYLE = 'padding: 2px 18px; border-radius: 9999px;'
    + ' background-color: rgba(128, 128, 128, 0.1);'
    + ' border: 1px solid rgba(128, 128, 128, 0.25);';
const CHIP_DISABLED_LABEL_STYLE = 'color: #9a9996;';

// A read-only, full-contrast, centered data row (name, status, and the
// parallel-session rows share this look). Centering needs x_expand on the
// label and its internal ClutterText plus x_align CENTER: the box layout
// only hands extra width to expanding children.
export function makeDataRow(text) {
    const item = new PopupMenu.PopupMenuItem(text, READ_ONLY);
    item.track_hover = false;
    item.style = DATA_ROW_STYLE;
    item.label.x_expand = true;
    item.label.clutter_text.x_expand = true;
    item.label.clutter_text.x_align = Clutter.ActorAlign.CENTER;
    return item;
}

// A read-only, centered warning row (icon + label) for the route
// badges: the plaintext badge is static, the certificate badge's label
// is set per observation. Both gates share the look so the two rows
// cannot drift.
export function makeWarningRow(text) {
    const item = new PopupMenu.PopupBaseMenuItem(READ_ONLY);
    item.track_hover = false;
    item.style = DATA_ROW_STYLE
        + ' margin-bottom: 6px; color: #cd9309;';
    const badge = new St.BoxLayout({
        x_expand: true,
        x_align: Clutter.ActorAlign.CENTER,
        style: 'spacing: 4px;',
    });
    badge.add_child(new St.Icon({
        icon_name: 'dialog-warning-symbolic',
        icon_size: 14,
        y_align: Clutter.ActorAlign.CENTER,
    }));
    const label = new St.Label({
        text: text || '',
        y_align: Clutter.ActorAlign.CENTER,
    });
    badge.add_child(label);
    item.add_child(badge);
    // label_actor names the row for screen readers: the label is nested
    // in the badge box, so the base item does not wire it up itself.
    item.label_actor = label;
    return { item, label };
}

// The Unload chip row. The wrapping row stays inert so only the chip
// highlights, and it never emits 'activate', so the menu stays open on
// click.
export function makeUnloadChip(model, enabled, unloading, onUnload) {
    const { label: text, active } = unloadChip(model, enabled, unloading, _);
    const item = new PopupMenu.PopupBaseMenuItem(READ_ONLY);
    item.track_hover = false;
    // The active chip is a St.Button: its clicked signal is the one click
    // surface present in every supported Shell (the Clutter action classes
    // were removed in 49, and their gesture replacements are newer). The
    // inert chip stays a plain box.
    const chip = active
        ? new St.Button({
            style: CHIP_STYLE,
            track_hover: true,
            can_focus: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        })
        : new St.BoxLayout({
            style: CHIP_DISABLED_STYLE,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
    const label = new St.Label({
        text,
        x_expand: true,
        y_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
    label.clutter_text.x_expand = true;
    label.clutter_text.x_align = Clutter.ActorAlign.CENTER;
    if (!active)
        label.style = CHIP_DISABLED_LABEL_STYLE;
    chip.add_child(label);
    // The label is added by hand, so neither the row nor the chip button
    // gets a name from the defaults: wire label_actor on both.
    item.label_actor = label;
    if (active) {
        chip.label_actor = label;
        chip.connect('clicked', () => onUnload(model));
        chip.connect('notify::hover', () => {
            chip.style = chip.hover ? CHIP_HOVER_STYLE : CHIP_STYLE;
        });
    }
    item.add_child(chip);
    // Compact padding like the data rows; the theme's default would
    // float the chip in extra vertical space.
    item.style = DATA_ROW_STYLE + ' margin-top: 3px;';
    return item;
}
