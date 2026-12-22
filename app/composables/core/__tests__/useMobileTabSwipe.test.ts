import { readFileSync } from 'node:fs';
import { effectScope, nextTick, ref, shallowRef } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceTab } from '~/core/workspace-tabs/types';
import { useMobileTabSwipe } from '../useMobileTabSwipe';

function mount() {
    const host = document.createElement('main');
    host.innerHTML = `
        <button class="workspace-chrome-active-title">Current</button>
        <div class="pane-container">
            <section class="workspace-pane"></section>
            <div data-swipe-placeholder></div>
        </div>`;
    document.body.append(host);
    const pane = host.querySelector('section')!;
    Object.defineProperty(pane, 'clientWidth', { value: 400 });
    const tabs = shallowRef<WorkspaceTab[]>(['chat', 'document', 'files'].map((id, i) => ({
        id, cachedTitle: id, ephemeral: false, createdAt: i, lastActivatedAt: i,
        resource: i === 0 ? { kind: 'chat', threadId: id } :
            i === 1 ? { kind: 'document', documentId: id } : { kind: 'app', appId: id, instanceKey: id },
    })));
    const active = ref('document');
    const mobile = ref(true);
    const available = ref(true);
    const activate = vi.fn(async (_id: string) => true);
    const scope = effectScope();
    const preview = scope.run(() => useMobileTabSwipe({
        container: shallowRef(host.querySelector<HTMLElement>('.pane-container')),
        active: () => active.value, tabs: () => tabs.value, activate,
        mobile: () => mobile.value, available: () => available.value,
    }))!;
    function fire(type: string, x: number, y = 200, time = 0, target: Element = pane, count = 1) {
        const event = new Event('touch' + type, { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
            timeStamp: { value: time },
            changedTouches: { value: [{ clientX: x, clientY: y }] },
            touches: { value: Array.from({ length: count }, () => ({ clientX: x, clientY: y })) },
        });
        target.dispatchEvent(event);
        return event.defaultPrevented;
    }
    return { host, pane, mobile, available, tabs, active, activate, scope, preview, fire };
}

afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
});

describe('mobile tab gestures', () => {
    it('skips cached contents only while outside a swipe preview or active pane', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        const { pane, fire, scope } = mount();
        const shell = readFileSync('app/components/PageShell.vue', 'utf8');
        const style = document.createElement('style');
        style.textContent = shell.split('<style scoped>')[1]!.split('</style>')[0]!;
        document.body.append(style);
        pane.innerHTML = `
            <div class="workspace-pane-cached-view"><div class="home-mobile-scroll"></div></div>
            <div class="workspace-pane-cached-view workspace-pane-cached-hidden" data-tab-id="chat" inert>
                <div class="chat-message-list"></div>
            </div>`;
        const cached = pane.lastElementChild!;
        const visibility = () => getComputedStyle(cached).getPropertyValue('content-visibility');
        try {
            expect(visibility()).toBe('hidden');
            fire('start', 45, 200, 0, pane.firstElementChild!);
            fire('move', 345);
            expect(cached.hasAttribute('data-swipe-preview')).toBe(true);
            expect(visibility()).not.toBe('hidden');
            fire('cancel', 345);
            expect(visibility()).toBe('hidden');
            cached.classList.remove('workspace-pane-cached-hidden');
            expect(visibility()).not.toBe('hidden');
        } finally {
            scope.stop();
            style.remove();
        }
    });

    it('peeks without activating and commits one adjacent tab on release', async () => {
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        const { fire, activate, preview, pane, scope } = mount();
        fire('start', 300);
        expect(fire('move', 130)).toBe(true);
        expect(preview.value?.id).toBe('files');
        expect(activate).not.toHaveBeenCalled();
        fire('end', 130);
        expect(activate).toHaveBeenCalledExactlyOnceWith('files');
        await nextTick();
        expect(preview.value).toBeUndefined();
        expect(pane.style.translate).toBe('');
        scope.stop();
    });

    it('recognizes quick flicks from the header with reduced motion', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const { fire, activate, host, pane, preview, scope } = mount();
        const title = host.querySelector('button')!;
        fire('start', 60, 30, 0, title);
        fire('move', 124, 31, 50, title);
        expect(pane.style.translate).toBe('');
        expect(preview.value).toBeUndefined();
        fire('end', 124, 31, 60, title);
        expect(activate).toHaveBeenCalledExactlyOnceWith('chat');
        scope.stop();
    });

    it('leaves vertical scrolling, short drags, multi-touch and cancellation alone', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        const { fire, activate, scope } = mount();
        fire('start', 240);
        expect(fire('move', 239, 136)).toBe(false);
        fire('move', 24);
        fire('end', 24);
        fire('start', 240);
        fire('move', 170, 204, 420);
        fire('end', 170, 204, 510);
        fire('start', 240);
        fire('move', 30, 200, 100, undefined, 2);
        fire('end', 30);
        fire('start', 240);
        fire('move', 40);
        fire('cancel', 40);
        expect(activate).not.toHaveBeenCalled();
        scope.stop();
    });

    it.each([
        ['fast thumb twitch', 193, 200, 29, 193, 200],
        ['long press followed by a drag', 65, 200, 520, 65, 200],
        ['diagonal swipe', 75, 305, 90, 75, 305],
        ['vertical turn on release', 75, 201, 90, 75, 364],
        ['retraction on release', 75, 201, 90, 220, 200],
    ] as const)('ignores a %s', (_, x, y, t, liftX, liftY) => {
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        const { fire, activate, scope, preview } = mount();
        fire('start', 240);
        fire('move', x, y, t);
        fire('end', liftX, liftY, t + 10);
        expect(activate).not.toHaveBeenCalled();
        expect(preview.value).toBeUndefined();
        scope.stop();
    });

    it('abandons a horizontal peek that turns vertical, reverses or loses its neighbor', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        const { fire, activate, scope, preview, tabs } = mount();
        for (const [x, y] of [[160, 300], [261, 200]] as const) {
            fire('start', 240);
            fire('move', 195, 202, 45);
            expect(preview.value?.id).toBe('files');
            fire('move', x, y, 80);
            expect(preview.value).toBeUndefined();
            fire('move', 52, 200, 160);
            fire('end', 52, 200, 170);
        }
        fire('start', 240);
        fire('move', 52, 200, 180);
        tabs.value = [tabs.value[1]!, tabs.value[0]!, tabs.value[2]!];
        fire('end', 52, 200, 190);
        expect(activate).not.toHaveBeenCalled();
        scope.stop();
    });

    it('does not navigate through editors, controls, nested horizontal scrollers or overlays', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        const { pane, fire, activate, scope, available } = mount();
        pane.innerHTML = '<input><video></video><div contenteditable="true" tabindex="0" class="ProseMirror"></div><div style="overflow-x:auto"></div>';
        Object.defineProperty(pane.lastElementChild!, 'scrollWidth', { value: 900 });
        for (const child of pane.children) {
            (child as HTMLElement).focus();
            expect(fire('start', 4, 200, 0, child)).toBe(false);
            expect(fire('move', 345, 200, 210, child)).toBe(false);
            fire('end', 345, 200, 260, child);
        }
        available.value = false;
        fire('start', 240);
        fire('move', 44);
        fire('end', 44);
        expect(activate).not.toHaveBeenCalled();
        scope.stop();
    });

    it('guards both edges on mobile with one tab and leaves desktop untouched', async () => {
        const { fire, activate, tabs, mobile, scope } = mount();
        tabs.value = tabs.value.slice(1, 2);
        expect(fire('start', 2)).toBe(true);
        expect(fire('start', window.innerWidth - 3)).toBe(true);
        expect(fire('move', 75)).toBe(false);
        fire('end', 75);
        expect(activate).not.toHaveBeenCalled();
        mobile.value = false;
        await nextTick();
        expect(fire('start', 2)).toBe(false);
        scope.stop();
    });

    it('never wraps at the boundary or activates a replaced neighbor and cleans up cached views', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        const { pane, active, tabs, activate, fire, scope } = mount();
        active.value = 'chat';
        fire('start', 45);
        fire('move', 370);
        fire('end', 370);
        fire('start', 345);
        fire('move', 50);
        tabs.value = tabs.value.filter(t => t.id !== 'document');
        fire('end', 50);
        expect(activate).not.toHaveBeenCalled();
        active.value = 'files';
        pane.innerHTML = '<div class="workspace-pane-cached-view"><div class="home-mobile-scroll"></div></div><div class="workspace-pane-cached-hidden" data-tab-id="chat" inert><div class="chat-message-list"></div></div>';
        fire('start', 45, 200, 0, pane.firstElementChild!);
        fire('move', 345);
        expect(pane.querySelector('[data-swipe-preview]')).toBeTruthy();
        scope.stop();
        expect(pane.querySelector('[data-swipe-preview]')).toBeNull();
        fire('end', 345);
        expect(activate).not.toHaveBeenCalled();
    });
});
