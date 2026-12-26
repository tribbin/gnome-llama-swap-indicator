// The prefs dialog's display-global CSS: the drag-reorder drop hints,
// the route-warning tints and the sharing card. Gtk-only, so the
// headless prefs test can load this (it needs a display).
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';

// The drop-hint CSS is display-global, so register it only once even if the
// dialog is filled more than once in the same process.
let dropHintCssAdded = false;
// Same for the plaintext-warning tint.
let warnTintCssAdded = false;
// Same for the sharing card and arrow.
let sharingCssAdded = false;

export function ensurePrefsCss() {
    // Drop-position feedback: while a drag hovers a row, mark the edge
    // the row would be inserted at (top = before, bottom = after), the
    // same y < h/2 decision the drop handler makes. Each row's
    // DropTarget toggles the classes.
    if (!dropHintCssAdded) {
        const dropHintCss = new Gtk.CssProvider();
        dropHintCss.load_from_string(
            '.drop-before { box-shadow: inset 0 3px 0 0 #3584e4; }'
            + '.drop-after { box-shadow: inset 0 -3px 0 0 #3584e4; }');
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(), dropHintCss,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        dropHintCssAdded = true;
    }
    if (!warnTintCssAdded) {
        // The plaintext and certificate tints, and the blocked marking.
        // The expander row's title label carries the `title` class
        // inside the row's header, which is what the gray scopes to;
        // #9a9996 is a legacy GTK gray that reads as dimmed on light
        // and dark alike.
        const warnTintCss = new Gtk.CssProvider();
        warnTintCss.load_from_string(
            '.plaintext-warning { color: #cd9309; }'
            + '.tls-warning { color: #cd9309; }'
            + '.route-blocked label.title { color: #9a9996; }');
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(), warnTintCss,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        warnTintCssAdded = true;
    }
    if (!sharingCssAdded) {
        // The sharing unit, header and commands alike, is one tinted
        // card: the tint and the inset live on the expander's own box,
        // a plain child, because GtkListBox ignores margins on its rows
        // and the header is not a row of the content list. currentColor
        // keeps the tint right in light and dark, the idiom the theme
        // uses for row hover.
        const sharingCss = new Gtk.CssProvider();
        sharingCss.load_from_string(
            '.sharing-expander > box { background-color:'
            + ' color-mix(in srgb, currentColor 6%, transparent);'
            + ' border-radius: 10px;'
            + ' margin-left: 7px; margin-right: 7px;'
            + ' margin-top: 7px; margin-bottom: 7px; }'
            + '.sharing-expander list.nested { background-color: transparent; }'
            + '.sharing-expander row.header { border-bottom: none; }'
            + '.sharing-expander list.nested > row'
            + ' { border-bottom: none; }'
            + '.sharing-arrow-accent { color: var(--accent-color); }');
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(), sharingCss,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        sharingCssAdded = true;
    }
}