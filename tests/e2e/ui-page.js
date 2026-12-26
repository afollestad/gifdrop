// Drives the real page in a same-origin frame, the way someone would: picking and
// dropping files, using the controls and keyboard, and downloading the result. This
// avoids browser-specific automation, so it runs alike in every browser.
import { finishReport } from '/tests/e2e/finish.js';
import { loadFixture } from '/tests/e2e/fixture.js';
import { createTrim } from '/scripts/ui/trim.js';

const reportName = new URLSearchParams(location.search).get('report') ?? 'ui';
const browser = reportName.split('-')[1];
const frame = document.getElementById('app');
const results = [];

function log(line) {
    document.getElementById('log').textContent += `${line}\n`;
}

async function post(name, ext, body) {
    await fetch(`/report?name=${encodeURIComponent(name)}&ext=${ext}`, { method: 'POST', body });
}

function pause(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition, what, timeoutMs = 20000) {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
        if (condition()) return;
        await pause(25);
    }
    throw new Error(`Timed out waiting for ${what}`);
}

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function equal(actual, expected, what) {
    assert(actual === expected, `${what}: got ${actual}, expected ${expected}`);
}

// The page's warnings during the current test, such as a failed estimate's error, which
// it handles rather than throwing. A failing test reports them.
let pageWarnings = [];

function describe(value) {
    return value?.message === undefined ? String(value) : `${value.name}: ${value.message}`;
}

async function openApp() {
    // Replacing rather than setting `src` keeps the page's history at one entry, which
    // WebKit on iOS requires before the page can close its own tab.
    await new Promise((resolve) => {
        frame.onload = resolve;
        frame.contentWindow.location.replace('/index.html');
    });
    const { console: pageConsole } = frame.contentWindow;
    const warn = pageConsole.warn;
    pageConsole.warn = (...args) => {
        pageWarnings.push(args.map(describe).join(' '));
        warn.apply(pageConsole, args);
    };
    const { document: doc } = frame.contentWindow;
    await until(() => doc.body.dataset.view === 'empty', 'the page to start');
    return { win: frame.contentWindow, doc, byId: (id) => doc.getElementById(id) };
}

// Built in the frame's own realm, since browsers reject a DataTransfer from another.
function transferOf(win, files) {
    const transfer = new win.DataTransfer();
    for (const file of files) transfer.items.add(new win.File([file], file.name, { type: file.type }));
    return transfer;
}

function dragEvent(win, type, dataTransfer) {
    return new win.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
}

async function drop({ win, doc, byId }, files) {
    const dataTransfer = transferOf(win, files);
    const entered = dragEvent(win, 'dragenter', dataTransfer);
    win.dispatchEvent(entered);
    assert(entered.defaultPrevented, 'entering should claim the drag, or WebKit can navigate on a quick drop');
    assert(!byId('drop-overlay').hidden, 'the overlay should show during a drag');
    const dropped = dragEvent(win, 'drop', dataTransfer);
    byId('drop-overlay').dispatchEvent(dropped);
    assert(dropped.defaultPrevented, 'the drop should be handled, not left to navigate');
    assert(byId('drop-overlay').hidden, 'the overlay should hide after a drop');
    return doc;
}

function pick({ win, byId }, file) {
    const input = byId('file-input');
    input.files = transferOf(win, [file]).files;
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
}

function waitForEditing({ doc }) {
    return until(() => doc.body.dataset.screen === 'editing', 'the editor');
}

// Says what showed instead: blank for an estimate that failed or was ruled out, and
// "Estimating size…" for one still running.
async function waitForEstimate({ byId }) {
    try {
        await until(() => /^About/.test(byId('estimate-value').textContent), 'an estimate');
    } catch (error) {
        throw new Error(`${error.message}, showing "${byId('estimate-value').textContent.trim()}"`);
    }
}

function setRange({ win }, input, value) {
    input.value = value;
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
}

// The handles count in steps, not seconds.
function secondsAt({ doc }, handle) {
    return handle.value / handle.max * doc.querySelector('.stage-preview').duration;
}

function setTrim(app, handle, time) {
    setRange(app, handle, time / app.doc.querySelector('.stage-preview').duration * handle.max);
}

// Dispatched by hand, since calling blur() fires nothing in a frame without focus.
function leave({ win }, input) {
    input.blur();
    input.dispatchEvent(new win.FocusEvent('blur'));
}

function setField(app, input, value) {
    input.focus();
    input.value = value;
    input.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    leave(app, input);
}

function choose({ win, doc }, name, value) {
    const radio = doc.querySelector(`input[name="${name}"][value="${value}"]`);
    radio.checked = true;
    radio.dispatchEvent(new win.Event('change', { bubbles: true }));
}

function press({ win }, target, key, options = {}) {
    target.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
}

// Starts dragging `element` from `target` inside it, and returns what sends the pointer's
// next events, by how far it has moved.
function grab({ win }, element, target = element) {
    const { left, top } = element.getBoundingClientRect();
    const fire = (type, moved) => target.dispatchEvent(new win.PointerEvent(type, { bubbles: true, cancelable: true, clientX: left + moved, clientY: top + moved, button: 0, pointerId: 1, pointerType: 'touch' }));
    // Real pointer capture needs a real pointer.
    element.setPointerCapture = () => {};
    element.hasPointerCapture = () => false;
    fire('pointerdown', 0);
    fire('pointermove', 60);
    return fire;
}

async function downloadBytes({ byId }) {
    const response = await fetch(byId('download-link').href);
    return response.blob();
}

// Whether the header's logo and buttons are clear of each other, and of the hero's icon and
// title, with the frame at each width and the text at each size. The frame can't be wider
// than the window, so on a phone the widest of these checks the window's own width.
async function checkHeader({ doc, win }, sizes) {
    // By size, since an element hidden by its parent keeps its own `display`.
    const shown = (selector) => [...doc.querySelectorAll(selector)]
        .map((element) => element.getBoundingClientRect())
        .filter((box) => box.width > 0 && box.height > 0);
    const apart = (a, b) => a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom;
    const button = doc.querySelector('.top-actions .support-toggle');
    const panel = doc.getElementById('support-options');
    const links = panel.querySelectorAll('a');
    equal(links.length, 2, 'both support options present');
    const { width } = frame.style;
    try {
        for (const [frameWidth, textSize] of sizes) {
            frame.style.width = `${frameWidth}px`;
            doc.documentElement.style.fontSize = `${textSize}%`;
            // The parent resizes the iframe, but the header's container queries run in the child.
            await new Promise((done) => win.requestAnimationFrame(() => win.requestAnimationFrame(done)));
            const at = `at ${frameWidth}px with ${textSize}% text`;
            const controls = shown('.top-brand > *, .top-actions > *');
            const title = shown('.hero-copy .app-icon, .hero-copy h1');
            equal(shown('.brand-logo, #theme-toggle').length, 2, `logo and theme toggle showing ${at}`);
            assert(button.getBoundingClientRect().width > 0, `support button showing ${at}`);
            equal(title.length, 2, `the hero's icon and title showing ${at}`);
            controls.forEach((control, index) => {
                assert(controls.slice(index + 1).every((other) => apart(control, other)), `the header's controls should be clear of each other ${at}`);
                const overlap = title.find((part) => !apart(control, part));
                if (overlap) {
                    const bounds = (box) => `(${box.left}, ${box.top}) to (${box.right}, ${box.bottom})`;
                    throw new Error(`Title ${bounds(overlap)} overlaps header control ${bounds(control)} ${at}`);
                }
            });

            button.click();
            const bounds = panel.getBoundingClientRect();
            const pageWidth = doc.documentElement.clientWidth;
            assert(bounds.width && bounds.left >= 0 && bounds.right <= pageWidth,
                `support panel from ${bounds.left} to ${bounds.right} should fit within ${pageWidth}px ${at}`);
            assert(panel.scrollWidth <= panel.clientWidth, `support items fit ${at}`);
            for (const link of links) {
                const box = link.getBoundingClientRect();
                const hit = doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
                assert(link.contains(hit), `support item reachable ${at}`);
            }
            button.click();
            equal(panel.getBoundingClientRect().width, 0, `support panel closes ${at}`);
        }
    } finally {
        frame.style.width = width;
    }
}

const TESTS = {
    async 'starts on the picker, with the editor out of the way'(app) {
        assert(!app.byId('picker').hidden, 'picker visible');
        assert(app.byId('workspace').hidden, 'workspace hidden');
        equal(app.byId('choose-file').tagName, 'BUTTON', 'the dropzone is a button');
    },

    async 'picking a file opens it and offers the defaults'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        assert(app.byId('picker').hidden, 'picker hidden');
        assert(!app.byId('workspace').hidden, 'workspace visible');
        equal(app.byId('size-output').textContent, '480 × 270', 'default size');
        equal(app.byId('fps-select').value, '15', 'default FPS');
        equal(app.byId('trim-end-text').value, '0:04.0', 'trim of a clip shorter than the default');
        equal(app.doc.activeElement.id, 'editor-heading', 'focus moves to the editor');
        await waitForEstimate(app);
        assert(!app.byId('convert-button').disabled, 'can convert');
    },

    async 'dropping a file opens it'(app) {
        await drop(app, [await loadFixture('barcode.mp4')]);
        await waitForEditing(app);
    },

    async 'the same file can be picked twice'(app) {
        const file = await loadFixture('barcode.mp4');
        pick(app, file);
        await waitForEditing(app);
        equal(app.byId('file-input').value, '', 'the input resets');
        pick(app, file);
        await until(() => app.doc.body.dataset.screen === 'editing' && !app.byId('convert-button').disabled, 'the editor again');
    },

    async 'a portrait video gets a sensible default size'(app) {
        pick(app, await loadFixture('barcode-rotated.mp4'));
        await waitForEditing(app);
        equal(app.byId('size-output').textContent, '270 × 480', 'portrait default');
    },

    async 'rejects several files, wrong types and empty files, and says why'(app) {
        await drop(app, [await loadFixture('barcode.mp4'), await loadFixture('barcode.webm', 'video/webm')]);
        assert(!app.byId('error-panel').hidden, 'shows the error');
        assert(/one video at a time/.test(app.byId('error-message').textContent), 'names the problem');
        equal(app.doc.body.dataset.screen, 'empty', 'stays on the picker');
        assert(/one video/.test(app.byId('status-region').textContent), 'announces it');

        await drop(app, [new File(['text'], 'notes.txt', { type: 'text/plain' })]);
        assert(/notes\.txt isn't a video/.test(app.byId('error-message').textContent), 'rejects a text file');

        await drop(app, [new File([], 'empty.mp4', { type: 'video/mp4' })]);
        assert(/empty\.mp4 is empty/.test(app.byId('error-message').textContent), 'rejects an empty file');

        app.byId('error-dismiss').click();
        await until(() => app.byId('error-panel').hidden, 'the error to clear');
    },

    async 'closing the picker empty-handed is explained where Photos converts first'(app) {
        app.byId('file-input').dispatchEvent(new app.win.Event('cancel', { bubbles: true }));
        if (!reportName.endsWith('-ios')) {
            assert(app.byId('error-panel').hidden, 'nothing to say in this browser');
            return;
        }
        assert(!app.byId('error-panel').hidden, 'shows the reason');
        assert(/Photos/.test(app.byId('error-message').textContent), 'names Photos');
        assert(/Photos/.test(app.byId('status-region').textContent), 'announces it');
        equal(app.doc.body.dataset.screen, 'empty', 'stays on the picker');

        await drop(app, [new File(['text'], 'notes.txt', { type: 'text/plain' })]);
        app.byId('file-input').dispatchEvent(new app.win.Event('cancel', { bubbles: true }));
        assert(/notes\.txt isn't a video/.test(app.byId('error-message').textContent), 'leaves an error in place');
    },

    async 'a non-file drag is left alone'(app) {
        const dataTransfer = new app.win.DataTransfer();
        dataTransfer.setData('text/plain', 'hello');
        const entered = dragEvent(app.win, 'dragenter', dataTransfer);
        app.win.dispatchEvent(entered);
        assert(!entered.defaultPrevented, 'not claimed on entering');
        assert(app.byId('drop-overlay').hidden, 'no overlay for text');
        const over = dragEvent(app.win, 'dragover', dataTransfer);
        app.win.dispatchEvent(over);
        assert(!over.defaultPrevented, 'not claimed');
    },

    async 'the overlay stays while a drag moves around, and hides once it leaves'(app) {
        const { body } = app.doc;
        const overlay = app.byId('drop-overlay');
        const dataTransfer = transferOf(app.win, [new File(['x'], 'a.mp4', { type: 'video/mp4' })]);
        const send = (target, type) => target.dispatchEvent(dragEvent(app.win, type, dataTransfer));

        send(body, 'dragenter');
        assert(!overlay.hidden, 'shows');
        send(body, 'dragleave');
        assert(overlay.hidden, 'hides when a quick drag leaves before reaching it');

        send(body, 'dragenter');
        send(overlay, 'dragenter');
        send(body, 'dragleave');
        assert(!overlay.hidden, 'stays while the drag moves onto it');
        // The open support options are above it, in the top layer.
        send(app.byId('support-options'), 'dragenter');
        send(overlay, 'dragleave');
        assert(!overlay.hidden, 'stays while the drag moves over something above it');
        send(overlay, 'dragenter');
        send(app.byId('support-options'), 'dragleave');
        assert(!overlay.hidden, 'stays while the drag moves back');
        send(overlay, 'dragleave');
        assert(overlay.hidden, 'hides once the drag leaves');
    },

    async 'dragging something of the page\'s own is not a file drop'(app) {
        const image = app.byId('result-image');
        const overlay = app.byId('drop-overlay');
        const dataTransfer = transferOf(app.win, [new File(['x'], 'a1b2.gif', { type: 'image/gif' })]);
        const send = (target, type) => {
            const event = dragEvent(app.win, type, dataTransfer);
            target.dispatchEvent(event);
            return event;
        };

        send(image, 'dragstart');
        assert(!send(image, 'dragenter').defaultPrevented, 'not claimed on entering');
        assert(overlay.hidden, 'no overlay');
        assert(!send(image, 'dragover').defaultPrevented, 'not claimed');
        send(image, 'drop');
        assert(app.byId('error-panel').hidden, 'nothing to complain about');
        send(image, 'dragend');

        await drop(app, [new File(['text'], 'notes.txt', { type: 'text/plain' })]);
        assert(/notes\.txt isn't a video/.test(app.byId('error-message').textContent), 'a file still drops afterward');

        // Selected text that updates while it's dragged.
        const label = app.byId('estimate-value');
        label.textContent = 'Estimating size…';
        const text = label.firstChild;
        send(text, 'dragstart');
        label.textContent = 'About 1 MB';
        send(text, 'dragend');
        await drop(app, [new File(['text'], 'more.txt', { type: 'text/plain' })]);
        assert(/more\.txt isn't a video/.test(app.byId('error-message').textContent), 'and after dragging text that was replaced');
    },

    async 'a video picked just before leaving the tab opens on the way back'(app) {
        const setHidden = (hidden) => {
            Object.defineProperty(app.doc, 'hidden', { value: hidden, configurable: true });
            app.doc.dispatchEvent(new app.win.Event('visibilitychange'));
        };
        setHidden(true);
        pick(app, await loadFixture('barcode.mp4'));
        await until(() => app.doc.querySelector('.stage-preview'), 'the preview');
        await pause(300);
        equal(app.doc.querySelector('.stage-preview').src, '', 'nothing loads meanwhile');
        setHidden(false);
        await waitForEditing(app);
    },

    async 'a video with no length says so, or opens where the browser gives it one'(app) {
        pick(app, await loadFixture('one-frame.webm', 'video/webm'));
        // Outlasts the app's load timeout, which is what ends it in the iOS 26 simulator, since
        // that doesn't open VP9. Firefox can't seek so short a WebM, so gives up on its length.
        await until(() => ['editing', 'error'].includes(app.doc.body.dataset.screen), 'the editor or an error', 40000);
        if (app.doc.body.dataset.screen === 'editing') {
            await waitForEstimate(app);
            return;
        }
        assert(/no length|too long to open/.test(app.byId('error-message').textContent), 'says why');
    },

    async 'the preview can go back to the start of a video whose first frame comes late'(app) {
        pick(app, await loadFixture('barcode-late.webm'));
        // The iOS Simulator on CI can't open VP9, and takes its time to say so.
        await until(() => ['editing', 'error'].includes(app.doc.body.dataset.screen), 'the outcome', 40000);
        if (browser === 'ios' && app.doc.body.dataset.screen === 'error') return;
        equal(app.doc.body.dataset.screen, 'editing', 'the outcome');
        const preview = app.doc.querySelector('.stage-preview');
        const isAt = (time) => !preview.seeking && Math.abs(preview.currentTime - time) < .05;
        for (const time of [2, 0, 1]) {
            setTrim(app, app.byId('trim-start'), time);
            await until(() => isAt(time) || isAt(Math.max(time, .6)), `the preview to get to ${time}`);
        }

        setTrim(app, app.byId('trim-start'), 0);
        setTrim(app, app.byId('trim-end'), .3);
        let seeks = 0;
        let played = false;
        preview.addEventListener('seeking', () => { seeks++; });
        preview.addEventListener('play', () => { played = true; });
        app.byId('play-toggle').click();
        await pause(1500);
        assert(played, 'the preview plays');
        assert(seeks < 10, `a trim before the first frame plays without seeking on and on, not ${seeks} times`);
    },

    async 'a file with no video track fails clearly and can be dismissed'(app) {
        pick(app, await loadFixture('audio-only.m4a', 'video/mp4'));
        await until(() => app.doc.body.dataset.screen === 'error', 'the error');
        assert(/no video/.test(app.byId('error-message').textContent), 'says why');
        equal(app.doc.activeElement.id, 'error-panel', 'focus moves to the error');
        assert(!app.byId('picker').hidden, 'can pick again');
        app.byId('error-dismiss').click();
        await until(() => app.doc.body.dataset.screen === 'empty', 'the picker');
        equal(app.doc.activeElement.id, 'choose-file', 'focus returns to the picker');
    },

    async 'a file the browser cannot read fails clearly'(app) {
        pick(app, await loadFixture('truncated.mp4'));
        await until(() => app.doc.body.dataset.screen === 'error', 'the error');
        assert(/can't open/.test(app.byId('error-message').textContent), 'says why');
    },

    async 'trim handles stay apart and feed the text fields'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        const start = app.byId('trim-start');
        const end = app.byId('trim-end');
        setTrim(app, start, 1);
        equal(app.byId('trim-start-text').value, '0:01.0', 'start text');
        assert(/1 second/.test(start.getAttribute('aria-valuetext')), 'spoken start');
        setTrim(app, end, 0.5);
        assert(Number(start.value) < Number(end.value), `start ${start.value} stays before end ${end.value}`);
        equal(secondsAt(app, end), 0.5, 'the dragged end wins');
    },

    // On its own rather than in the page, since it takes videos of particular lengths.
    async 'the trim handles reach both ends of a video, whatever its length'() {
        const [track, selection, length, startText, endText] = ['div', 'div', 'span', 'input', 'input'].map((name) => document.createElement(name));
        const [startRange, endRange] = [0, 1].map(() => Object.assign(document.createElement('input'), { type: 'range' }));
        let chosen = null;
        const trim = createTrim({ track, selection, startRange, endRange, startText, endText, length, onChange: (...range) => { chosen = range; }, onSlide() {} });
        for (const duration of [4, 9.531, 16.838, 3600]) {
            trim.setDuration(duration);
            trim.setRange(.1, duration - .1);
            for (const [handle, i, end] of [[startRange, 0, 0], [endRange, 1, duration]]) {
                const before = handle.value;
                handle.dispatchEvent(new Event('pointerdown'));
                handle.value = end === 0 ? 0 : handle.max;
                assert(handle.value !== before, `a handle close to ${end} of ${duration}s has room to move there`);
                handle.dispatchEvent(new Event('input'));
                equal(chosen[i], end, `as far as it goes in ${duration}s`);
            }
        }
    },

    async 'the preview still follows the trim after a seek goes unreported'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        const preview = app.doc.querySelector('.stage-preview');
        await until(() => !preview.seeking, 'the preview to settle');
        app.doc.addEventListener('seeked', (event) => {
            if (event.target === preview) event.stopImmediatePropagation();
        }, true);
        for (const time of [1, 1.5, 2]) setTrim(app, app.byId('trim-start'), time);
        await until(() => Math.abs(preview.currentTime - 2) < .1, 'the preview to reach the last one');
    },

    async 'the trimmed stretch can be dragged, keeping its length'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        // Long enough for touch handles, whose hit areas are wide, to leave some of it uncovered.
        setField(app, app.byId('trim-end-text'), '0:02.0');
        const selection = app.byId('trim-selection');
        // From the track, since Safari can report the selection's old size until the next frame.
        const track = app.byId('trim-track').getBoundingClientRect();
        const perSecond = track.width / app.doc.querySelector('.stage-preview').duration;
        const y = track.top + track.height / 2;
        const x = track.left + perSecond;
        equal(app.doc.elementFromPoint(x, y), selection, 'reachable through the handles\' inputs');
        const fire = (type, clientX, pointerId = 1) => selection.dispatchEvent(new app.win.PointerEvent(type, { bubbles: true, cancelable: true, clientX, clientY: y, button: 0, pointerId, pointerType: 'mouse' }));
        // Real pointer capture needs a real pointer, so a synthetic one is allowed to refuse.
        selection.setPointerCapture = () => {};
        selection.releasePointerCapture = () => {};
        selection.hasPointerCapture = () => false;
        const slide = (to, end) => {
            fire('pointerdown', x);
            fire('pointermove', x + to * perSecond);
            fire(end, x + to * perSecond);
        };

        fire('pointerdown', x);
        fire('pointermove', x + perSecond / 2);
        await new Promise((done) => app.win.requestAnimationFrame(done));
        equal(app.byId('trim-start-text').value, '0:00.5', 'follows along during the drag');
        fire('pointerup', x + perSecond / 2);

        slide(0.5, 'pointerup');
        equal(app.byId('trim-start-text').value, '0:01.0', 'moved along');
        equal(app.byId('trim-end-text').value, '0:03.0', 'the end comes with it');
        equal(app.byId('trim-length').textContent, '0:02.0 selected', 'same length');

        fire('pointerdown', x);
        fire('pointermove', x + perSecond, 2);
        fire('pointerup', x + perSecond, 2);
        equal(app.byId('trim-start-text').value, '0:01.0', 'another pointer has no say');
        fire('pointercancel', x);

        const field = app.byId('trim-start-text');
        field.focus();
        slide(-0.5, 'pointerup');
        equal(field.value, '0:00.5', 'a field that had focus follows along too');

        slide(100, 'pointerup');
        equal(Number(app.byId('trim-end').value), Number(app.byId('trim-end').max), 'stops at the end');
        equal(app.byId('trim-length').textContent, '0:02.0 selected', 'still the same length');

        const before = app.byId('trim-start').value;
        slide(-100, 'pointercancel');
        equal(app.byId('trim-start').value, before, 'a cancelled drag changes nothing');
    },

    async 'the preview loops at the end of the video, and its button follows it'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        const toggle = app.byId('play-toggle');
        const label = () => toggle.getAttribute('aria-label');
        const preview = app.doc.querySelector('.stage-preview');
        setField(app, app.byId('trim-end-text'), '0:04.0');
        setField(app, app.byId('trim-start-text'), '0:03.5');

        toggle.click();
        await until(() => label() === 'Pause preview', 'the button to say it is playing');
        let ends = 0;
        preview.addEventListener('ended', () => { ends++; });
        await until(() => ends >= 2, 'the preview to loop');
        await until(() => !preview.paused && preview.currentTime < 3.9, 'it to play again');
        equal(label(), 'Pause preview', 'still playing');

        preview.pause();
        await until(() => label() === 'Play preview', 'the button to follow a pause from elsewhere');
        // A seek still finishing keeps this waiting, and the click below then refuses it.
        preview.play().catch(() => {});
        await until(() => label() === 'Pause preview', 'the button to follow it playing again');
        toggle.click();
        assert(preview.paused, 'the button pauses it');
        equal(label(), 'Play preview', 'and says so');
    },

    async 'playing right after moving the trim starts from its beginning'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        const preview = app.doc.querySelector('.stage-preview');
        await until(() => !preview.seeking, 'the preview to settle');
        const end = app.byId('trim-end');
        // The second waits for the first, so the preview is still headed for a time inside the trim.
        setTrim(app, end, 2);
        setTrim(app, end, 3);
        const positions = [];
        for (const type of ['seeking', 'seeked']) preview.addEventListener(type, () => positions.push(preview.currentTime));
        app.byId('play-toggle').click();
        await until(() => !preview.paused && preview.currentTime > .3 && preview.currentTime < 1, 'it to play from the start');
        assert(positions.every((time) => time < 1), `never sent to the trim's end, not ${positions}`);
    },

    async 'trim times can be typed, and bad ones are rejected'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        setField(app, app.byId('trim-start-text'), '0:01.5');
        equal(secondsAt(app, app.byId('trim-start')), 1.5, 'typed start');
        const before = app.byId('trim-end').value;
        const end = app.byId('trim-end-text');
        end.focus();
        end.value = 'nonsense';
        end.dispatchEvent(new app.win.Event('change', { bubbles: true }));
        equal(end.getAttribute('aria-invalid'), 'true', 'marked invalid');
        equal(app.byId('trim-end').value, before, 'unchanged');
        leave(app, end);
        equal(end.getAttribute('aria-invalid'), null, 'cleared on leaving');
        equal(end.value, '0:04.0', 'restored on leaving');

        const start = app.byId('trim-start-text');
        start.focus();
        start.value = '99';
        start.dispatchEvent(new app.win.Event('change', { bubbles: true }));
        equal(start.value, '0:03.9', 'shows the time a too-late one became, before leaving');
    },

    async 'choosing a shape shows the crop tools, which respond to the keyboard'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        assert(app.byId('crop-layer').hidden, 'no overlay until asked for');
        choose(app, 'aspect', '1');
        assert(!app.byId('crop-layer').hidden, 'overlay shows');
        equal(app.byId('crop-width').value, '360', 'square width');
        equal(app.byId('crop-x').value, '140', 'centered');
        equal(app.byId('size-output').textContent, '360 × 360', 'size follows the crop');

        const box = app.byId('crop-box');
        press(app, box, 'ArrowRight');
        equal(app.byId('crop-x').value, '141', 'arrow moves one');
        press(app, box, 'ArrowRight', { shiftKey: true });
        equal(app.byId('crop-x').value, '151', 'shift moves ten');
        press(app, box, 'ArrowLeft', { altKey: true });
        equal(app.byId('crop-width').value, app.byId('crop-height').value, 'alt resizes, keeping the shape');
        assert(Number(app.byId('crop-width').value) < 360, 'alt shrinks it');

        choose(app, 'aspect', 'original');
        assert(app.byId('crop-layer').hidden, 'overlay hides again');
        equal(app.byId('size-output').textContent, '480 × 270', 'back to the width asked for');
    },

    async 'trim arrow keys move a useful distance, and hold off during a conversion'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        const start = app.byId('trim-start');
        press(app, start, 'ArrowRight');
        equal(app.byId('trim-start-text').value, '0:00.1', 'a tenth of a second');
        press(app, start, 'ArrowRight', { shiftKey: true });
        equal(app.byId('trim-start-text').value, '0:01.1', 'shift moves a second');
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'converting', 'the conversion');
        assert(app.byId('trim-section').inert, 'trim is out of reach while converting');
        await until(() => app.doc.body.dataset.screen === 'done', 'the result', 60000);
        assert(!app.byId('trim-section').inert, 'trim is back afterward');
    },

    async 'trim arrow keys move just as far in a long video'(app) {
        pick(app, await loadFixture('hour.mp4'));
        await waitForEditing(app);
        const start = app.byId('trim-start');
        for (let i = 0; i < 10; i++) press(app, start, 'ArrowRight');
        equal(app.byId('trim-start-text').value, '0:01.0', 'ten presses forward');
        for (let i = 0; i < 5; i++) press(app, start, 'ArrowLeft');
        equal(app.byId('trim-start-text').value, '0:00.5', 'and five back');
        press(app, app.byId('trim-end'), 'ArrowRight');
        equal(app.byId('trim-end-text').value, '0:05.1', 'the end moves the same way');
    },

    async 'the hero starts in its full size, before any script has run'(app) {
        const source = await (await fetch('/index.html')).text();
        assert(/<body[^>]*data-view="empty"/.test(source), 'the markup says so');
        assert(app.byId('overview').getBoundingClientRect().height > 200, 'it is full size');
    },

    async 'a crop can be dragged with a pointer'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        choose(app, 'aspect', 'free');
        const box = app.byId('crop-box');
        const handle = box.querySelector('[data-handle="se"]');
        const rect = app.byId('crop-layer').getBoundingClientRect();
        const fire = (target, type, x, y) => target.dispatchEvent(new app.win.PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerId: 1, pointerType: 'mouse' }));
        // Real pointer capture needs a real pointer, so a synthetic one is allowed to refuse.
        box.setPointerCapture = () => {};
        box.releasePointerCapture = () => {};
        box.hasPointerCapture = () => false;
        fire(handle, 'pointerdown', rect.right, rect.bottom);
        fire(box, 'pointermove', rect.right - rect.width / 2, rect.bottom - rect.height / 2);
        fire(box, 'pointerup', rect.right - rect.width / 2, rect.bottom - rect.height / 2);
        equal(app.byId('crop-width').value, '320', 'dragged to half the width');
        equal(app.byId('crop-height').value, '180', 'and half the height');
    },

    async 'one adjustment from VoiceOver moves a trim handle as far as an arrow key'(app) {
        pick(app, await loadFixture('hour.mp4'));
        await waitForEditing(app);
        const start = app.byId('trim-start');
        const text = () => app.byId('trim-start-text').value;
        const adjust = (steps) => setRange(app, start, Number(start.value) + steps * start.getAttribute('step'));
        for (let i = 0; i < 5; i++) adjust(1);
        equal(text(), '0:00.5', 'five up');
        for (let i = 0; i < 5; i++) adjust(-1);
        equal(text(), '0:00.0', 'and five back');
        press(app, start, 'Home');
        adjust(200);
        equal(text(), '6:00.0', 'a larger move goes where it says');
        press(app, start, 'PageDown');
        equal(text(), '0:00.0', 'Page Down goes back a tenth, or to the start');
        adjust(200);
        press(app, start, 'Home');
        equal(text(), '0:00.0', 'Home goes to the start');

        start.dispatchEvent(new app.win.PointerEvent('pointerdown', { bubbles: true }));
        adjust(1);
        equal(text(), '0:01.8', 'a drag keeps the fine steps');
    },

    async 'a small crop on a phone can be moved by its middle and resized by every handle'(app) {
        const frameWidth = frame.style.width;
        frame.style.width = '390px';
        try {
            pick(app, await loadFixture('barcode.mp4'));
            await waitForEditing(app);
            choose(app, 'aspect', 'free');
            const box = app.byId('crop-box');
            const handles = [...box.querySelectorAll('[data-handle]')];
            const hit = handles[0].getBoundingClientRect();
            equal(`${hit.width} × ${hit.height}`, '44 × 44', 'a full-size target when there is room');

            // The second is the smallest there can be.
            for (const [cropWidth, cropHeight] of [['160', '120'], ['16', '16']]) {
                setField(app, app.byId('crop-width'), cropWidth);
                setField(app, app.byId('crop-height'), cropHeight);
                setField(app, app.byId('crop-x'), '280');
                setField(app, app.byId('crop-y'), '150');
                box.scrollIntoView({ block: 'center', behavior: 'instant' });
                const { left, top, width, height } = box.getBoundingClientRect();
                // Shares of the way from the middle to the edge, or to that of a touch target if it's wider.
                const at = (x, y) => app.doc.elementFromPoint(left + width / 2 + x * Math.max(width, 44) / 2, top + height / 2 + y * Math.max(height, 44) / 2);
                const size = `${cropWidth} × ${cropHeight}`;
                equal(at(.25, .25), box, `the middle of ${size} moves it`);
                const across = { w: -.8, e: .8 };
                const down = { n: -.8, s: .8 };
                for (const handle of handles) {
                    const name = handle.dataset.handle;
                    const [vertical, horizontal] = name.length === 2 ? name : [name, name];
                    equal(at(across[horizontal] ?? 0, down[vertical] ?? 0), handle, `the ${name} handle of ${size} is in reach`);
                }
            }
        } finally {
            frame.style.width = frameWidth;
        }
    },

    async 'an escape during a drag puts the crop back'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        choose(app, 'aspect', 'free');
        const box = app.byId('crop-box');
        const rect = app.byId('crop-layer').getBoundingClientRect();
        const fire = (type, x, y) => box.querySelector('[data-handle="e"]').dispatchEvent(new app.win.PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerId: 1, pointerType: 'mouse' }));
        box.setPointerCapture = () => {};
        box.releasePointerCapture = () => {};
        box.hasPointerCapture = () => false;
        fire('pointerdown', rect.right, rect.top + 10);
        box.dispatchEvent(new app.win.PointerEvent('pointermove', { bubbles: true, clientX: rect.left + 50, clientY: rect.top + 10, pointerId: 1 }));
        press(app, box, 'Escape');
        equal(app.byId('crop-width').value, '640', 'restored');
    },

    async 'a drag still going when a conversion starts changes nothing'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        choose(app, 'aspect', 'free');
        setField(app, app.byId('trim-end-text'), '0:02.0');
        await waitForEstimate(app);

        const box = app.byId('crop-box');
        const dragCrop = grab(app, box, box.querySelector('[data-handle="nw"]'));
        const dragTrim = grab(app, app.byId('trim-selection'));

        app.byId('convert-button').click();
        equal(app.doc.body.dataset.screen, 'converting', 'screen');
        dragTrim('pointerup', 60);
        equal(app.byId('trim-start-text').value, '0:00.0', 'the trim stays');
        setRange(app, app.byId('size-range'), 100);
        equal(app.byId('size-output').textContent, '480 × 270', 'the size stays');
        equal(app.byId('size-range').value, '480', 'and its slider is put back');

        await until(() => app.doc.body.dataset.screen === 'done', 'the result', 60000);
        dragCrop('pointerup', 60);
        equal(app.byId('crop-width').value, '640', 'the crop stays');
        assert(!app.byId('estimate').hasAttribute('aria-busy'), 'no estimate starts over the result');
    },

    async 'typed crop numbers are fitted to the video'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        choose(app, 'aspect', 'free');
        setField(app, app.byId('crop-width'), '100');
        setField(app, app.byId('crop-x'), '9999');
        equal(app.byId('crop-x').value, '540', 'kept inside the frame');
        equal(app.byId('size-output').textContent, '100 × 360', 'size follows');
    },

    async 'settings over the limit say why and block converting'(app) {
        pick(app, await loadFixture('barcode-longgop.mp4'));
        await waitForEditing(app);
        setField(app, app.byId('trim-end-text'), '0:20');
        const fps = app.byId('fps-select');
        fps.value = '30';
        fps.dispatchEvent(new app.win.Event('change', { bubbles: true }));
        const speed = app.byId('speed-select');
        speed.value = '0.25';
        speed.dispatchEvent(new app.win.Event('change', { bubbles: true }));
        assert(/2400 frames/.test(app.byId('notice-messages').textContent), app.byId('notice-messages').textContent);
        assert(app.byId('convert-button').disabled, 'cannot convert');
        speed.value = '1';
        speed.dispatchEvent(new app.win.Event('change', { bubbles: true }));
        assert(!app.byId('convert-button').disabled, 'can convert again');
    },

    async 'converting shows progress, then the finished GIF to download'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'converting', 'the conversion to start');
        equal(app.doc.activeElement.id, 'cancel-button', 'focus moves to cancel');
        assert(!app.byId('progress-panel').hidden, 'progress shows');
        await until(() => app.doc.body.dataset.screen === 'done', 'the result', 60000);
        equal(app.doc.activeElement.id, 'result-heading', 'focus moves to the result');
        assert(!app.byId('result-figure').hidden, 'GIF shows');
        assert(app.byId('stage-frame').hidden, 'stage steps aside');
        equal(app.byId('download-link').download, 'barcode.gif', 'download name');
        const blob = await downloadBytes(app);
        equal(blob.type, 'image/gif', 'download type');
        const bytes = new Uint8Array(await blob.arrayBuffer());
        equal(String.fromCharCode(...bytes.subarray(0, 6)), 'GIF89a', 'a real GIF');
        assert(/KB/.test(app.byId('result-size').textContent), 'shows the size');
        equal(app.byId('result-frames').textContent, '60', 'shows the frames');
        equal(app.byId('result-length').textContent, '0:04.0', 'shows how long it plays');
        equal(app.byId('result-dimensions').textContent, '480 × 270', 'shows the dimensions');
        assert(!app.byId('result-figure').classList.contains('has-transparency'), 'no checkerboard behind an opaque GIF');
        assert(!app.doc.querySelector('.stage-preview').classList.contains('has-transparency'), 'no checkerboard behind an opaque video');
    },

    // A browser may decode VP9 but not its alpha, as Safari does, or not open VP9 at all,
    // as the iOS 26 simulator doesn't, so it tries HEVC too, on a fresh page. The wait
    // outlasts the app's load timeout, so a VP9 that never plays ends in the app's own
    // error. The first frame is checked before the estimate captures anything, so the
    // checkerboard comes first.
    async 'a video with transparency shows a checkerboard behind it and its GIF'(first) {
        const tries = [['barcode-alpha.webm', 'video/webm'], ['barcode-alpha.mov', 'video/quicktime']];
        let app = first;
        let preview = null;
        for (const [i, [name, type]] of tries.entries()) {
            if (i > 0) app = await openApp();
            pick(app, await loadFixture(name, type));
            const screen = () => app.doc.body.dataset.screen;
            await until(() => screen() === 'editing' || screen() === 'error', 'the editor or an error', 40000);
            if (screen() === 'error') continue;
            const shown = app.doc.querySelector('.stage-preview');
            const estimated = () => /^About/.test(app.byId('estimate-value').textContent);
            await until(() => shown.classList.contains('has-transparency') || estimated(), 'a checkerboard or an estimate');
            if (shown.classList.contains('has-transparency')) {
                assert(!estimated(), 'the first frame shows the checkerboard before the estimate');
                preview = shown;
                break;
            }
        }
        assert(preview, 'neither alpha video showed a checkerboard');
        assert(app.win.getComputedStyle(preview).backgroundImage.includes('gradient'), 'the preview has the pattern');
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'done', 'the result', 60000);
        assert(app.byId('result-figure').classList.contains('has-transparency'), 'checkerboard behind the GIF');
        assert(app.win.getComputedStyle(app.byId('result-image')).backgroundImage.includes('gradient'), 'the GIF has the pattern');
    },

    async 'the GIF can be paused and replayed'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'done', 'the result', 60000);
        const toggle = app.byId('result-toggle');
        // Starts paused for anyone who has asked for reduced motion, as CI's macOS has.
        if (app.win.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            equal(toggle.getAttribute('aria-label'), 'Play GIF', 'starts paused with reduced motion');
        } else {
            equal(toggle.getAttribute('aria-label'), 'Pause GIF', 'plays by default');
            toggle.click();
        }
        equal(toggle.getAttribute('aria-label'), 'Play GIF', 'pauses');
        assert(app.byId('result-image').hidden, 'GIF hides');
        assert(!app.byId('result-poster').hidden, 'still shows');
        toggle.click();
        assert(!app.byId('result-image').hidden, 'GIF returns');
        const blob = await downloadBytes(app);
        assert(blob.size > 0, 'the download still works after replaying');
    },

    async 'adjusting returns to the same video and settings, without picking it again'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        choose(app, 'loop', 'boomerang');
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'done', 'the result', 60000);
        app.byId('adjust-button').click();
        await until(() => app.doc.body.dataset.screen === 'editing', 'the editor');
        equal(app.doc.querySelector('input[name="loop"]:checked').value, 'boomerang', 'kept the setting');
        assert(!app.byId('stage-frame').hidden, 'stage returns');
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'done', 'a second result', 60000);
        equal(app.byId('result-frames').textContent, '118', 'converted again');
    },

    async 'cancelling returns to editing, ready to go again'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'converting', 'the conversion');
        await until(() => Number(app.byId('progress-bar').value) > 0, 'some progress');
        app.byId('cancel-button').click();
        await until(() => app.doc.body.dataset.screen === 'editing', 'the editor');
        equal(app.doc.activeElement.id, 'convert-button', 'focus returns to convert');
        await pause(300);
        equal(app.doc.body.dataset.screen, 'editing', 'stays cancelled');
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'done', 'a result', 60000);
    },

    async 'a drop during a conversion is turned away, and the job carries on'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'converting', 'the conversion');
        await drop(app, [await loadFixture('barcode.webm', 'video/webm')]);
        assert(/Finish or cancel/.test(app.byId('error-message').textContent), 'says why');
        equal(app.doc.body.dataset.screen, 'converting', 'still converting');
        await until(() => app.doc.body.dataset.screen === 'done', 'the result', 60000);
        equal(app.byId('download-link').download, 'barcode.gif', 'the original job finished');
    },

    async 'replacing a file clears the old crop and keeps the page working'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        choose(app, 'aspect', '1');
        const box = app.byId('crop-box');
        const drag = grab(app, box, box.querySelector('[data-handle="nw"]'));
        pick(app, await loadFixture('barcode-rotated.mp4'));
        await pause(0);
        assert(app.byId('crop-layer').hidden, 'the old crop goes straight away');
        press(app, box, 'ArrowRight');
        await until(() => app.byId('size-output').textContent === '270 × 480', 'the new video');
        drag('pointermove', 90);
        drag('pointerup', 90);
        equal(app.byId('size-output').textContent, '270 × 480', 'a drag from the old video has no say');
        equal(app.doc.querySelector('input[name="aspect"]:checked').value, 'original', 'starts over');
        equal(app.doc.querySelectorAll('video').length, 2, 'the old elements are gone');
    },

    async 'converting again from a failed conversion shows its progress and result'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        const RealWorker = app.win.Worker;
        app.win.Worker = class extends RealWorker {
            constructor(...args) {
                super(...args);
                queueMicrotask(() => this.onerror?.({ message: 'Forced', preventDefault() {} }));
            }
        };
        await until(() => app.byId('estimate').hasAttribute('aria-busy'), 'an estimate to be underway');
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'error', 'the failure');
        assert(!app.byId('error-panel').hidden, 'says so');
        assert(!app.byId('estimate').hasAttribute('aria-busy'), 'the abandoned estimate is no longer underway');
        equal(app.byId('estimate-value').textContent.trim(), '', 'and says nothing');
        app.win.Worker = RealWorker;
        app.byId('convert-button').click();
        equal(app.doc.body.dataset.screen, 'converting', 'shows the conversion');
        assert(app.byId('error-panel').hidden, 'and clears the error');
        await until(() => app.doc.body.dataset.screen === 'done', 'the result', 60000);
    },

    async 'damage in one part of a video leaves the rest usable'(app) {
        pick(app, await loadFixture('barcode-damaged.mp4'));
        await waitForEditing(app);
        const { dataset } = app.doc.body;
        const convertTo = async (end) => {
            setField(app, app.byId('trim-end-text'), end);
            app.byId('convert-button').click();
            await until(() => dataset.screen === 'converting', 'the conversion');
            await until(() => dataset.screen !== 'converting', 'it to end', 60000);
        };
        for (const end of ['0:02.0', '0:03.3']) {
            await convertTo(end);
            equal(dataset.screen, 'done', `the good part converts to ${end}, after the check of its end`);
            app.byId('adjust-button').click();
        }

        // A browser that reads past the damage gets a GIF here too.
        await convertTo('0:04.0');
        app.byId(dataset.screen === 'error' ? 'error-dismiss' : 'adjust-button').click();
        await until(() => dataset.screen === 'editing', 'the editor');
        await convertTo('0:02.0');
        equal(dataset.screen, 'done', 'and after a conversion that met the damage');
        app.byId('adjust-button').click();

        const preview = app.doc.querySelector('.stage-preview');
        for (let time = 4; time > 2.9; time -= .05) {
            setTrim(app, app.byId('trim-end'), time);
            await pause(16);
        }
        setTrim(app, app.byId('trim-start'), 1);
        await until(() => !preview.error && !preview.seeking && Math.abs(preview.currentTime - 1) < .1, 'the preview to follow the trim after a drag over the damage');
        equal(app.byId('trim-start-text').value, '0:01.0', 'the trim stays right');

        // Decoding ahead from here meets the damage, and the next seek takes the blame.
        setTrim(app, app.byId('trim-end'), 3.3);
        await pause(500);
        app.byId('play-toggle').click();
        await until(() => !preview.paused && preview.currentTime > 1.5 && preview.currentTime < 3, 'the good part to play');

        setTrim(app, app.byId('trim-end'), 4);
        const playToDamage = async (what) => {
            app.byId('play-toggle').click();
            let still = 0;
            await until(() => {
                // It's also paused for a moment before it tries again.
                still = preview.paused ? still + 1 : 0;
                return (still > 20 && preview.currentTime > .9) || preview.currentTime > 3.6;
            }, what);
        };
        await playToDamage('the preview to stop inside the trim, or play past the damage');
        const stops = preview.paused;
        let reloads = 0;
        preview.addEventListener('emptied', () => { reloads += 1; });
        await playToDamage('it to stop there again');
        assert(stops ? reloads > 1 : reloads === 0, `pressing Play again gets a second try too, not ${reloads} reloads`);
        setTrim(app, app.byId('trim-end'), 3.3);
        await pause(500);
        setTrim(app, app.byId('trim-start'), .5);
        await until(() => !preview.error && !preview.seeking && Math.abs(preview.currentTime - .5) < .1, 'the preview to follow the trim again');
        await pause(300);
        assert(preview.paused, 'moving the trim never starts the preview');
    },

    async 'the time left ignores the wait for an earlier check of the video'(app) {
        // Checking that this one plays to its end takes seconds, since it doesn't.
        pick(app, await loadFixture('barcode-cutoff.mp4'));
        await waitForEditing(app);
        const detail = app.byId('progress-detail');
        let first = null;
        new app.win.MutationObserver(() => {
            first ??= /about (\d+):\d\d left/.exec(detail.textContent);
        }).observe(detail, { childList: true });
        app.byId('convert-button').click();
        await until(() => first || app.doc.body.dataset.screen !== 'converting', 'a time left, or the end', 60000);
        // Software decoders, as on CI, fail on the frame the cut runs through, which ends the
        // conversion before there's enough to go by.
        assert(first || app.doc.body.dataset.screen === 'error', 'a time left shows, unless the conversion fails first');
        if (first) equal(first[1], '0', `the minutes in "${first[0]}"`);
        if (app.doc.body.dataset.screen === 'converting') app.byId('cancel-button').click();
    },

    async 'quick cancels and restarts leave only the latest job in charge'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        app.byId('convert-button').click();
        await pause(30);
        app.byId('cancel-button').click();
        app.byId('convert-button').click();
        await pause(60);
        app.byId('cancel-button').click();
        await until(() => app.doc.body.dataset.screen === 'editing', 'the editor');
        await pause(2500);
        equal(app.doc.body.dataset.screen, 'editing', 'the cancelled jobs stay cancelled');
    },

    async 'a rejected file says so on screen, however far down the page is'(app) {
        const { width } = frame.style;
        try {
            frame.style.width = '375px';
            pick(app, await loadFixture('barcode.mp4'));
            await waitForEditing(app);
            const scrollDown = () => {
                app.win.scrollTo({ top: app.doc.documentElement.scrollHeight, behavior: 'instant' });
                assert(app.win.scrollY > 300, 'scrolled well down the page');
            };
            const assertOnScreen = () => {
                const { top, bottom } = app.byId('error-panel').getBoundingClientRect();
                assert(top >= 0 && bottom <= app.win.innerHeight, `the message is on screen, not from ${top} to ${bottom} of ${app.win.innerHeight}`);
            };
            scrollDown();
            await drop(app, [new File(['text'], 'notes.txt', { type: 'text/plain' })]);
            assertOnScreen();
            if (reportName.endsWith('-ios')) {
                app.byId('error-dismiss').click();
                // The second time, the message is still up.
                for (let i = 0; i < 2; i++) {
                    scrollDown();
                    app.byId('file-input').dispatchEvent(new app.win.Event('cancel', { bubbles: true }));
                    assertOnScreen();
                }
            }

            await drop(app, [new File(['text'], `${'x'.repeat(80)}.txt`, { type: 'text/plain' })]);
            const { scrollWidth, clientWidth } = app.doc.documentElement;
            assert(scrollWidth <= clientWidth, `a long name wraps, rather than making the page ${scrollWidth}px wide in ${clientWidth}px`);
        } finally {
            frame.style.width = width;
        }
    },

    async 'a dismissed rejection leaves focus somewhere useful'(app) {
        await drop(app, [new File(['text'], 'notes.txt', { type: 'text/plain' })]);
        app.byId('error-dismiss').focus();
        app.byId('error-dismiss').click();
        equal(app.doc.activeElement.id, 'choose-file', 'back on the picker');
    },

    async 'a new video replaces one already open'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        pick(app, await loadFixture('barcode-rotated.mp4'));
        await until(() => app.byId('size-output').textContent === '270 × 480', 'the new video');
        equal(app.doc.body.dataset.screen, 'editing', 'editing it');
    },

    async 'the theme toggle switches and reports its state'(app) {
        const toggle = app.byId('theme-toggle');
        const before = toggle.getAttribute('aria-pressed');
        toggle.click();
        assert(toggle.getAttribute('aria-pressed') !== before, 'pressed state flips');
        toggle.click();
        equal(toggle.getAttribute('aria-pressed'), before, 'and back');
        try {
            app.win.localStorage.removeItem('theme');
        } catch {
            // Nothing stored if storage is blocked.
        }
    },

    async 'every control has a name'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        choose(app, 'aspect', 'free');
        const unnamed = [...app.doc.querySelectorAll('button, input, select, a[href]')].filter((element) => {
            if (element.id === 'file-input') return false;
            const labelled = element.labels?.length > 0 || element.getAttribute('aria-label') || element.getAttribute('aria-labelledby');
            return !labelled && !element.textContent.trim();
        });
        equal(unnamed.map((element) => element.id || element.name || element.tagName).join(), '', 'unnamed controls');
    },

    async 'nothing goes over the network once the page has loaded, other than page files'(app) {
        const entriesBefore = app.win.performance.getEntriesByType('resource').length;
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        app.byId('convert-button').click();
        await until(() => app.doc.body.dataset.screen === 'done', 'the result', 60000);
        const external = app.win.performance.getEntriesByType('resource').slice(entriesBefore)
            .filter((entry) => !entry.name.startsWith(app.win.location.origin) && !entry.name.startsWith('blob:'));
        equal(external.map((entry) => entry.name).join(), '', 'external requests');
        const uploads = app.win.performance.getEntriesByType('resource').slice(entriesBefore)
            .filter((entry) => entry.initiatorType === 'fetch' || entry.initiatorType === 'xmlhttprequest' || entry.initiatorType === 'beacon');
        equal(uploads.map((entry) => entry.name).join(), '', 'requests made by the app');
    },

    // A phone's width, and no taller than the window, since what's on screen is judged
    // against the top window rather than the frame: Chrome's on CI is 437px tall, where a
    // taller frame left the card's end below it for good.
    async 'the Convert bar spans the screen until the card ends'(app) {
        const { width, height } = frame.style;
        scrollTo(0, 0);
        frame.style.width = '390px';
        frame.style.height = `${Math.min(480, innerHeight)}px`;
        try {
            pick(app, await loadFixture('barcode.mp4'));
            await waitForEditing(app);
            const bar = app.byId('action-bar');
            const backdrop = app.byId('action-backdrop');
            const card = app.byId('controls');
            const docked = () => backdrop.classList.contains('is-docked');
            // Measured rather than read from its style, so it's where the backdrop is drawn.
            const sides = () => [backdrop.getBoundingClientRect(), card.getBoundingClientRect()].map(({ left, right }) => [left, right]);
            const spansScreen = () => sides()[0][0] <= 0 && sides()[0][1] >= app.doc.documentElement.clientWidth;
            const liesOnCard = () => sides()[0].every((side, index) => Math.abs(side - sides()[1][index]) < .5);
            const shadow = () => app.win.getComputedStyle(backdrop).boxShadow;
            const describe = () => `${docked() ? 'docked' : 'not docked'}, with the backdrop from ${sides()[0].join(' to ')} and the card from ${sides()[1].join(' to ')}, its end at ${Math.round(card.getBoundingClientRect().bottom)} of ${app.win.innerHeight}, in a window ${innerHeight} tall`;
            const settle = async (settled, what) => {
                try {
                    await until(settled, what);
                } catch (error) {
                    throw new Error(`${error.message}, ${describe()}`);
                }
            };
            equal(app.win.getComputedStyle(bar).position, 'sticky', 'the bar is pinned at this width');
            assert(app.doc.documentElement.scrollHeight > app.win.innerHeight, 'the settings run past the screen');
            // The card starts below this short screen, where it can't hold the bar itself.
            assert(card.getBoundingClientRect().top > app.win.innerHeight, 'the card starts below the screen');
            await settle(() => !docked() && spansScreen(), 'the backdrop to span the screen while the card runs on below');
            const { bottom } = bar.getBoundingClientRect();
            assert(Math.abs(bottom - app.win.innerHeight) <= 1, `pinned to the screen's bottom before the card is reached, not at ${bottom} of ${app.win.innerHeight}`);
            assert(shadow() !== 'none', 'the pinned bar casts a shadow');
            equal(app.doc.documentElement.scrollWidth, app.doc.documentElement.clientWidth, 'nothing is wider than the screen');

            // Scrolled on every look, in case the page grows after the first, as when a
            // notice arrives, which would leave the card's end below the screen again.
            const toBottom = () => app.win.scrollTo({ top: app.doc.documentElement.scrollHeight, behavior: 'instant' });
            await settle(() => { toBottom(); return docked() && liesOnCard() && shadow() === 'none'; }, 'the backdrop to draw in over the card\'s bottom edge, without its shadow');
            const label = app.byId('loop-label').getBoundingClientRect();
            const hit = app.doc.elementFromPoint(label.left + label.width / 2, label.top + label.height / 2);
            equal(hit?.id, 'loop-label', 'what a tap reaches through the room the bar is pinned in');

            app.win.scrollTo({ top: 0, behavior: 'instant' });
            await settle(() => !docked() && spansScreen(), 'the backdrop to span the screen again');
        } finally {
            frame.style.width = width;
            frame.style.height = height;
        }
    },

    async 'neither the page nor its worker can send anything'({ win }) {
        // Otherwise reported as an error in the page.
        win.addEventListener('securitypolicyviolation', (event) => event.stopPropagation(), { capture: true });
        const target = new URL('/report?name=leak', location.href).href;
        const refused = await win.fetch(target).then(() => false, () => true);
        assert(refused, 'the page is refused');

        // Started as encoder-client.js starts its own.
        const source = `fetch(${JSON.stringify(target)}).then(() => postMessage('sent'), () => postMessage('refused'));`;
        const worker = new win.Worker(win.URL.createObjectURL(new win.Blob([source], { type: 'text/javascript' })), { type: 'module' });
        const answer = await new Promise((resolve) => {
            worker.onmessage = ({ data }) => resolve(data);
            worker.onerror = () => resolve('did not start');
        });
        worker.terminate();
        equal(answer, 'refused', 'the worker');
    },

    // The title is below the header here, so it's the logo and the buttons that could meet.
    async 'the header stays clear on the empty screen, however large the text'(app) {
        await checkHeader(app, [[320, 100], [320, 150], [320, 200], [390, 150], [390, 200], [600, 100]]);
    },

    async 'support options fit beside a wide scrollbar'(app) {
        // Force a non-overlay scrollbar even on Macs that hide it by default. The page's policy
        // blocks a <style>.
        const sheet = new app.win.CSSStyleSheet();
        sheet.replaceSync('html { overflow-y: scroll; } html::-webkit-scrollbar { width: 20px; }');
        app.doc.adoptedStyleSheets = [sheet];
        await checkHeader(app, [[320, 150]]);
    },

    // Text is enlarged once the video is open, since Chrome kept a container query's old
    // answer when the root font size changed on the empty screen.
    async 'the collapsed title stays clear of the header, however large the text'(app) {
        pick(app, await loadFixture('barcode.mp4'));
        await waitForEditing(app);
        await checkHeader(app, [[320, 100], [320, 150], [320, 200], [390, 150], [390, 200], [600, 100], [600, 175]]);
    },
};

const pageErrors = [];
for (const [name, run] of Object.entries(TESTS)) {
    log(`Running ${name}...`);
    const result = { name };
    const began = performance.now();
    pageWarnings = [];
    try {
        const app = await openApp();
        app.win.addEventListener('error', (event) => pageErrors.push(`${name}: ${event.message}`));
        app.win.addEventListener('unhandledrejection', (event) => pageErrors.push(`${name}: ${event.reason}`));
        app.doc.addEventListener('securitypolicyviolation', (event) => pageErrors.push(`${name}: ${event.effectiveDirective} blocked ${event.blockedURI}`));
        await run(app);
        result.status = 'pass';
        result.detail = `${Math.round(performance.now() - began)}ms`;
    } catch (error) {
        result.status = 'FAIL';
        result.error = error.message;
        if (pageWarnings.length > 0) result.error += ` | warned: ${pageWarnings.slice(0, 3).join(' | ')}`;
    }
    results.push(result);
    log(`  ${result.status} ${result.error ?? ''}`);
    await post(`${reportName}-progress`, 'json', JSON.stringify({ userAgent: navigator.userAgent, hidden: document.hidden, results }));
}

results.push({
    name: 'no uncaught errors in any test',
    status: pageErrors.length === 0 ? 'pass' : 'FAIL',
    error: pageErrors.length === 0 ? undefined : pageErrors.slice(0, 3).join(' | '),
    detail: pageErrors.length === 0 ? 'clean' : undefined,
});

log('Done.');
await finishReport(reportName, JSON.stringify({ userAgent: navigator.userAgent, hidden: document.hidden, results }));
