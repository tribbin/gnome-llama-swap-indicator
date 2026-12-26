// The per-server sharing section of the prefs dialog: the collapsible
// expander holding the three command rows. Adw/Gtk only, with the
// translation function and the debounced persist injected, so the
// headless prefs test can load this.
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

// The expander arrow is a template child; find it by its CSS class
// rather than reaching into privates. Returns null when the tree holds
// no arrow.
function findArrowImage(widget) {
    if (widget.get_css_classes().includes('expander-row-arrow'))
        return widget;
    for (let c = widget.get_first_child(); c; c = c.get_next_sibling()) {
        const found = findArrowImage(c);
        if (found)
            return found;
    }
    return null;
}

// Sharing commands are optional and stored as shareStart/shareStop/
// shareStatus on the entry. The collapsible group starts open only when
// the server has commands, so an unconfigured section stays quiet.
// persist is the caller's debounced write path.
export function makeSharingExpander(entry, { persist, _ }) {
    const hasShareCommands = ['shareStart', 'shareStop', 'shareStatus']
        .some(f => (entry[f] || '').trim() !== '');
    const sharingExpander = new Adw.ExpanderRow({
        title: _('Sharing control (optional)'),
        subtitle: _('Scripts the menu runs to allow, block, and '
            + 'check access to this server.'),
        expanded: hasShareCommands,
    });
    sharingExpander.add_css_class('sharing-expander');
    // The nested expander's built-in arrow does not visually follow
    // the expanded state in this stack, so it is hidden and a
    // suffix arrow of ours carries the state by direct call on the
    // property the revealer already follows: up, accented and full
    // when expanded; down and dim when collapsed, like the server
    // rows.
    const builtInArrow = findArrowImage(sharingExpander);
    if (builtInArrow)
        builtInArrow.set_visible(false);
    const stateArrow = new Gtk.Image({
        icon_name: 'pan-down-symbolic',
    });
    sharingExpander.add_suffix(stateArrow);
    const paintStateArrow = () => {
        const expanded = sharingExpander.get_expanded();
        stateArrow.icon_name = expanded
            ? 'pan-up-symbolic' : 'pan-down-symbolic';
        // 0.55 is the theme's dim level for the collapsed arrow.
        stateArrow.set_opacity(expanded ? 1 : 0.55);
        if (expanded)
            stateArrow.add_css_class('sharing-arrow-accent');
        else
            stateArrow.remove_css_class('sharing-arrow-accent');
    };
    paintStateArrow();
    sharingExpander.connect('notify::expanded', paintStateArrow);
    // Title-only rows: Adw.EntryRow has no subtitle property, so a
    // r.subtitle assignment would be an inert JS property.
    const commandRow = (field, title) => {
        const r = new Adw.EntryRow({ title, text: entry[field] || '' });
        r.connect('changed', () => {
            entry[field] = r.get_text();
            persist();
        });
        return r;
    };
    sharingExpander.add_row(commandRow('shareStart',
        _('Allow command')));
    sharingExpander.add_row(commandRow('shareStop',
        _('Block command')));
    sharingExpander.add_row(commandRow('shareStatus',
        _('Status command')));
    return sharingExpander;
}