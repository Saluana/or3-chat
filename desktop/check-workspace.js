// Runs in the server's own page, only in a check build. Fixed kinds of action, with the words as data.
window.checkMac ??= async (step) => {
    const [, action, value] = /^(\w+) ?([^]*)$/.exec(step) ?? [];
    const shown = (el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const visible = (selector) => [...document.querySelectorAll(selector)].filter(shown);
    if (action === 'text') return visible('body')[0]?.innerText.includes(value) ? 'ok' : undefined;
    if (action === 'count') {
        const [words, wanted] = value.split('|');
        return visible('.chat-container-root').some((el) => el.innerText.split(words).length - 1 === Number(wanted)) ? 'ok' : undefined;
    }
    if (action === 'gone') return visible(value).length ? undefined : 'ok';
    if (action === 'dom') return visible(value)[0]?.innerText || (visible(value).length ? 'ok' : undefined);
    if (action === 'press' || action === 'tap') {
        const button = action === 'tap' ? visible(value)[0] : visible('button, a').find((el) => el.innerText.trim() === value || el.ariaLabel === value);
        if (!button || button.disabled) return;
        button.click();
        return 'ok';
    }
    if (action === 'write' || action === 'writeDocument') {
        const editor = visible(action === 'writeDocument'
            ? '[aria-label="Document body"][contenteditable=true]'
            : '.agent-composer .tiptap.ProseMirror[contenteditable=true]')[0];
        if (!editor) return;
        editor.focus();
        return document.execCommand('insertText', false, value) ? 'ok' : undefined;
    }
    if (action === 'path') return location.pathname;
    if (action === 'mark') return (window.checkDocument ??= value);
    return 'failed';
};
