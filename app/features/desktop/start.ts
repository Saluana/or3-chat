/** The app opens on signing in until somebody signs in or chooses to do without. After that it opens on the chats. */
const ANSWERED_KEY = 'or3:desktop:signed-in-or-without';
export function needsSignIn() {
    try {
        return !localStorage.getItem(ANSWERED_KEY);
    } catch {
        return false;
    }
}
export function finishSignIn() {
    try {
        localStorage.setItem(ANSWERED_KEY, 'yes');
    } catch { /* Asked again next time. */ }
}
export function askToSignIn() {
    try {
        localStorage.removeItem(ANSWERED_KEY);
    } catch { /* The account menu still offers it. */ }
}
