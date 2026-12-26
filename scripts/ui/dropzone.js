// Getting a file in, by the picker or by dropping anywhere on the page. A full-page overlay
// shows while dragging, until the drag leaves what it entered last, which avoids the
// counting that drifts when moving between child elements.
import { checkFiles } from '../app/file-check.js';

function describeDropped(dataTransfer) {
    const files = [...dataTransfer.files];
    const items = [...(dataTransfer.items ?? [])].filter((item) => item.kind === 'file');
    return files.map((file, i) => {
        const entry = items[i]?.webkitGetAsEntry?.();
        return { name: file.name, type: file.type, size: file.size, isDirectory: Boolean(entry?.isDirectory), original: file };
    });
}

// `canAccept` says whether a file can start now, `onFile` and `onRejected` get the
// outcome, and `onPickerClosed` hears of the picker closing with nothing chosen.
export function createDropzone({ button, input, overlay, canAccept, onFile, onRejected, onPickerClosed }) {
    function accept(described) {
        const { file, error } = checkFiles(described);
        if (error) onRejected(error);
        else onFile(file.original);
    }

    button.addEventListener('click', () => input.click());

    input.addEventListener('change', () => {
        const [file] = input.files;
        // Cleared so choosing the same file again still counts as a change.
        const described = file ? [{ name: file.name, type: file.type, size: file.size, isDirectory: false, original: file }] : [];
        input.value = '';
        if (described.length > 0) accept(described);
    });

    input.addEventListener('cancel', () => onPickerClosed());

    // Browsers list `Files` for an image dragged from the page too, such as the finished GIF.
    let fromPage = false;

    function bringsFiles(event) {
        return !fromPage && [...(event.dataTransfer?.types ?? [])].includes('Files');
    }

    let entered = null;

    function hideOverlay() {
        overlay.hidden = true;
        entered = null;
    }

    // Without this on both events, the browser would navigate away to the dropped file.
    // WebKit goes by whichever event it fired last, and showing the overlay changes the
    // target, so a drop can follow a `dragenter` with no `dragover` since.
    function claimDrag(event) {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
    }

    window.addEventListener('dragenter', (event) => {
        if (!bringsFiles(event)) return;
        claimDrag(event);
        entered = event.target;
        overlay.hidden = false;
    });

    // Moving between elements enters the new one before leaving the old, so this only matches
    // on leaving the window. A quick drag can do that before ever reaching the overlay.
    window.addEventListener('dragleave', (event) => {
        if (event.target === entered) hideOverlay();
    });

    window.addEventListener('dragover', (event) => {
        if (bringsFiles(event)) claimDrag(event);
    });

    window.addEventListener('drop', (event) => {
        if (!bringsFiles(event)) return;
        event.preventDefault();
        hideOverlay();
        if (!canAccept()) {
            onRejected('Finish or cancel this GIF before starting another.');
            return;
        }
        accept(describeDropped(event.dataTransfer));
    });

    // The end is heard on what's dragged, since it can't bubble here from text that was
    // replaced during the drag.
    window.addEventListener('dragstart', ({ target }) => {
        fromPage = true;
        target.addEventListener('dragend', () => {
            fromPage = false;
        }, { once: true });
    });

    return {
        openPicker() {
            input.click();
        },
    };
}
