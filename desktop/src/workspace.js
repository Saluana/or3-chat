(() => {
    'use strict';
    // OPTIONS is written by the shell: {origin, agents, signIn}.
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
            ...(options.agents && {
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
})();
