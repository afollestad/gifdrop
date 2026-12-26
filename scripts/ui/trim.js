// The trim control: two native range inputs sharing a track, since mobile screen readers
// can operate those with their adjust gestures and can't operate custom sliders, plus
// text fields for precise times. The stretch between the handles can also be dragged, which
// keeps its length, and is only a shortcut for what the handles and fields can already do.
import { formatTime, parseTime, spokenTime } from '../app/format.js';

// The handles' ranges count in steps rather than seconds, since a step in seconds rounds, and
// can leave the last one short of the video's end.
const STEPS = 2000;
const KEY_STEP = 0.1;
const LARGE_KEY_STEP = 1;
const PAGE_SHARE = 0.1;

export function createTrim({ track, selection, startRange, endRange, startText, endText, length, onChange, onSlide }) {
    let duration = 1;
    let start = 0;
    let end = 1;
    let slide = null;
    let slideFrame = 0;
    let pressed = false;

    for (const range of [startRange, endRange]) {
        range.max = STEPS;
        // Without one of its own, WebKit moves a range by 5% for a screen reader.
        range.step = 1;
    }

    // Only the video's own ends round to the range's, or a handle near one couldn't be moved
    // to it.
    function stepAt(time) {
        if (time <= 0) return 0;
        if (time >= duration) return STEPS;
        return Math.max(1, Math.min(STEPS - 1, Math.round(time / duration * STEPS)));
    }

    function render() {
        startRange.value = stepAt(start);
        endRange.value = stepAt(end);
        startRange.setAttribute('aria-valuetext', spokenTime(start));
        endRange.setAttribute('aria-valuetext', spokenTime(end));
        if (document.activeElement !== startText) startText.value = formatTime(start);
        if (document.activeElement !== endText) endText.value = formatTime(end);
        length.textContent = `${formatTime(end - start)} selected`;
        track.style.setProperty('--trim-start', start / duration);
        track.style.setProperty('--trim-end', end / duration);
        selection.classList.toggle('is-movable', end - start < duration);
    }

    // Whichever handle was touched last sits on top, so both stay reachable when they
    // meet at either end of the track.
    function raise(range) {
        startRange.classList.toggle('is-raised', range === startRange);
        endRange.classList.toggle('is-raised', range === endRange);
    }

    function bindRange(range, moved) {
        const current = () => (moved === 'start' ? start : end);
        const moveTo = (time) => onChange(moved === 'start' ? time : start, moved === 'end' ? time : end, moved);

        range.addEventListener('input', () => {
            const steps = range.value - stepAt(current());
            // VoiceOver's adjust gestures move a range by one step, with no key or pointer.
            // TalkBack's move it by 5%, however small the step.
            if (!pressed && Math.abs(steps) === 1) moveTo(current() + steps * KEY_STEP);
            else moveTo(duration * (range.value / STEPS));
        });
        // The range's own step is fine for dragging but far too small for a key press, and on a
        // long video too coarse, so its rounded value can't be what the press adds to. The other
        // keys are here since the range could move by one step for them, as for a gesture.
        range.addEventListener('keydown', (event) => {
            const step = event.shiftKey ? LARGE_KEY_STEP : KEY_STEP;
            const back = current() - step;
            const forward = current() + step;
            const time = {
                ArrowLeft: back,
                ArrowDown: back,
                ArrowRight: forward,
                ArrowUp: forward,
                PageDown: current() - duration * PAGE_SHARE,
                PageUp: current() + duration * PAGE_SHARE,
                Home: 0,
                End: duration,
            }[event.key];
            if (time === undefined) return;
            event.preventDefault();
            moveTo(time);
        });
        range.addEventListener('pointerdown', () => {
            pressed = true;
            raise(range);
        });
        range.addEventListener('focus', () => raise(range));
    }

    function bindText(text, moved) {
        const shown = () => formatTime(moved === 'start' ? start : end);

        // Enter fires this too.
        text.addEventListener('change', () => {
            const parsed = parseTime(text.value);
            if (parsed === null) {
                text.setAttribute('aria-invalid', 'true');
                return;
            }
            text.removeAttribute('aria-invalid');
            onChange(moved === 'start' ? parsed : start, moved === 'end' ? parsed : end, moved);
            // The time can have been out of range, and `render` skips a field with focus.
            text.value = shown();
        });
        text.addEventListener('blur', () => {
            text.removeAttribute('aria-invalid');
            text.value = shown();
        });
    }

    // `render` skips a field with focus, and neither dragging the selection nor, on iOS, a
    // handle would take it away.
    track.addEventListener('pointerdown', () => {
        for (const text of [startText, endText]) {
            if (document.activeElement === text) text.blur();
        }
    }, { capture: true });

    function slideTo(time) {
        if (time !== start) onSlide(time);
    }

    function endSlide(time) {
        const { pointerId } = slide;
        slide = null;
        selection.classList.remove('is-dragging');
        if (selection.hasPointerCapture(pointerId)) selection.releasePointerCapture(pointerId);
        slideTo(time);
    }

    selection.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || slide || end - start >= duration) return;
        event.preventDefault();
        slide = {
            pointerId: event.pointerId,
            startX: event.clientX,
            original: start,
            latest: start,
            secondsPerPixel: duration / track.getBoundingClientRect().width,
        };
        selection.setPointerCapture(event.pointerId);
        selection.classList.add('is-dragging');
    });

    selection.addEventListener('pointermove', (event) => {
        if (event.pointerId !== slide?.pointerId) return;
        slide.latest = slide.original + (event.clientX - slide.startX) * slide.secondsPerPixel;
        if (slideFrame) return;
        slideFrame = requestAnimationFrame(() => {
            slideFrame = 0;
            if (slide) slideTo(slide.latest);
        });
    }, { passive: true });

    // Only the pointer doing the dragging can end it, not a second finger.
    selection.addEventListener('pointerup', (event) => {
        if (event.pointerId === slide?.pointerId) endSlide(slide.latest);
    });

    selection.addEventListener('pointercancel', (event) => {
        if (event.pointerId === slide?.pointerId) endSlide(slide.original);
    });

    for (const release of ['pointerup', 'pointercancel']) document.addEventListener(release, () => { pressed = false; });
    bindRange(startRange, 'start');
    bindRange(endRange, 'end');
    bindText(startText, 'start');
    bindText(endText, 'end');

    return {
        setDuration(newDuration) {
            duration = newDuration;
            slide = null;
            selection.classList.remove('is-dragging');
        },
        setRange(newStart, newEnd) {
            start = newStart;
            end = newEnd;
            render();
        },
    };
}
