/** Where the Mac app opens. It starts on the agents until the person has gone to their chats once. */
const START_KEY = 'or3:desktop:start';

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
