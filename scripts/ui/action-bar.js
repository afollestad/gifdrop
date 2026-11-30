// Marks the bar's backdrop as docked while the card's end is on screen, which is where the
// bar comes to rest. Anywhere else the bar is pinned to the screen's bottom edge, or out of
// sight, and the stylesheet widens the backdrop to the screen's edges.

export function watchActionBar({ backdrop, cardEnd }) {
    const observer = new IntersectionObserver((entries) => {
        backdrop.classList.toggle('is-docked', entries[entries.length - 1].isIntersecting);
    });
    observer.observe(cardEnd);
}
