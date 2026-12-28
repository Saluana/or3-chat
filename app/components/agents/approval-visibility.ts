/** Even if the buttons are visible, the entire action must be readable above the composer. */
export function approvalVisible(card: Element, viewport: Element, bottomInset: number) {
    const bounds = card.getBoundingClientRect();
    const list = viewport.getBoundingClientRect();
    return bounds.height > 0 && bounds.top >= list.top && bounds.bottom <= list.bottom - bottomInset &&
        !Array.from(card.querySelectorAll('.approval__target')).some(
            target => target.scrollHeight > target.clientHeight || target.scrollWidth > target.clientWidth
        );
}
