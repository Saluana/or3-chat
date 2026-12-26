/** Some IMEs report 229 on the key that finishes composition after compositionend. */
export function isComposingKey(event: KeyboardEvent): boolean {
    return event.isComposing || event.keyCode === 229;
}

/** Use on keydown.enter so the IME keeps its native confirmation keystroke. */
export function acceptEnter(event: KeyboardEvent): boolean {
    if (isComposingKey(event)) return false;
    event.preventDefault();
    return true;
}
