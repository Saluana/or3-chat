(() => {
    'use strict';
    // OPTIONS is written by the shell: {origin, agents, signIn, managedLocal}.
    const options = OPTIONS;
    if (window !== window.top || location.origin !== options.origin) return;
    const port = window.webkit.messageHandlers.or3mac;
    const send = port.postMessage.bind(port);
    const quietly = (message) => void send(message).catch(() => {});
    const pipes = new Map();
    let serial = 0;
    function end(id, reason) {
        const listener = pipes.get(id);
        pipes.delete(id);
        listener?.ended(reason);
    }
    Object.defineProperty(window, '__or3MacPipe', {
        value: (id, data, reason) => (reason ? end(id, reason) : pipes.get(id)?.message(data)),
    });
    Object.defineProperty(window, '__OR3_THIS_MAC__', {
        value: Object.freeze({
            version: 1,
            ...(options.managedLocal && { managedLocal: true }),
            ...(options.agents && {
                showBird: (bindingId) => quietly({ cmd: 'showBird', bindingId }),
                showRename: (bindingId) => quietly({ cmd: 'showRename', bindingId }),
                openPipe(listener) {
                    const id = ++serial;
                    pipes.set(id, listener);
                    send({ cmd: 'open', id }).catch(() => end(id, 'lost'));
                    return {
                        send: (data) => send({ cmd: 'data', id, data }),
                        close() {
                            if (pipes.delete(id)) quietly({ cmd: 'close', id });
                        },
                    };
                },
            }),
            showAgents: () => quietly({ cmd: 'showAgents' }),
            ...(options.signIn && { signIn: () => quietly({ cmd: 'signIn' }) }),
            takeSignIn: () => send({ cmd: 'takeSignIn' }),
        }),
    });
    // The app's screens open over this page, so they take its mode and theme. Only the two names are sent.
    const modes = ['light', 'dark', 'light-high-contrast', 'dark-high-contrast', 'light-medium-contrast', 'dark-medium-contrast'];
    let told;
    function look() {
        const root = document.documentElement;
        const mode = modes.find((name) => root.classList.contains(name));
        const theme = root.getAttribute('data-theme') ?? undefined;
        if (!mode || told === mode + ' ' + theme) return;
        told = mode + ' ' + theme;
        // One that didn't arrive counts as untold.
        send({ cmd: 'look', mode, ...(theme && { theme }) }).catch(() => (told = undefined));
    }
    // The page's first script may still change what the server wrote, so this waits for the finished page.
    addEventListener('DOMContentLoaded', () => {
        look();
        new MutationObserver(look).observe(document.documentElement, { attributeFilter: ['class', 'data-theme'] });
    }, { once: true });
})();
