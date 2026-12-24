// Approval dialogs for the route gates. Shell widgets at runtime: like
// the UI module, the gjs harness cannot load this and tests must not
// import it.
import Clutter from 'gi://Clutter';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import { gettext as _ }
    from 'resource:///org/gnome/shell/extensions/extension.js';

// The approval dialog's Shell shape, shared by both gates: the copy
// and the confirm action differ, the dialog does not. The Shell's
// ModalDialog, the same pattern the access dialog uses.
export function showTrustDialog(copy, onConfirm) {
    const dialog = new ModalDialog.ModalDialog();
    const content = new Dialog.MessageDialogContent({
        title: copy.heading,
        description: copy.body,
    });
    dialog.contentLayout.add_child(content);
    dialog.addButton({
        label: _('Cancel'),
        action: () => dialog.close(),
        key: Clutter.KEY_Escape,
    });
    dialog.addButton({
        label: copy.confirm,
        action: () => {
            onConfirm();
            dialog.close();
        },
    });
    // A failed grab leaves the dialog unshown; destroy it so it does
    // not linger in the modal group.
    if (!dialog.open())
        dialog.destroy();
}
