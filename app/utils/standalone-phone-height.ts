/** Installed WebKit may exclude the status bar from both viewport heights. */
export function standalonePhoneHeight(height: number) {
    return /iPhone/.test(navigator.userAgent) && window.innerWidth === screen.width
        && screen.height > height && screen.height - height < 100 ? screen.height : height;
}
