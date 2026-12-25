/** The first question is asked once. */
const WELCOMED_KEY = 'or3:desktop:welcomed';
export function needsWelcome() {
    try {
        return !localStorage.getItem(WELCOMED_KEY);
    } catch {
        return false;
    }
}
export function finishWelcome() {
    try {
        localStorage.setItem(WELCOMED_KEY, 'yes');
    } catch { /* Asked again next time. */ }
}
