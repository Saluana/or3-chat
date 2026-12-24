/** Where the Mac app opens. It starts on the agents until the person has gone to their chats once. */
const START_KEY = 'or3:desktop:start';

/** The first question is asked once. Someone who already went to their chats has answered it. */
const WELCOMED_KEY = 'or3:desktop:welcomed';
export function needsWelcome() {
    try {
        return !localStorage.getItem(WELCOMED_KEY) && !localStorage.getItem(START_KEY);
    } catch {
        return false;
    }
}
export function finishWelcome() {
    try {
        localStorage.setItem(WELCOMED_KEY, 'yes');
    } catch { /* Asked again next time. */ }
}

export function startsOnAgents() {
    try {
        return localStorage.getItem(START_KEY) !== 'chats';
    } catch {
        return true;
    }
}

export function chooseChats() {
    try {
        localStorage.setItem(START_KEY, 'chats');
    } catch { /* It opens on the agents again. */ }
}
