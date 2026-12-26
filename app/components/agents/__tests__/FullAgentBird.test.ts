import { reactive, ref } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FullAgentBird from '../FullAgentBird.vue';
import birds from '../full-birds.json';
import { birds as presets } from '../birds';

const visible = ref(false);
const visibility = ref('visible');
const motion = ref('no-preference');
const session = vi.hoisted(() => ({ state: { status: 'ready' }, loadBird: vi.fn(), loadBirdAppearance: vi.fn() }));
vi.mock('~/composables/agents/useAgentSession', () => ({ useAgentSession: () => session }));
const studio = vi.hoisted(() => ({ createHomeBird: vi.fn() }));
vi.mock('@vueuse/core', () => ({
    useElementVisibility: () => visible,
    useDocumentVisibility: () => visibility,
    usePreferredReducedMotion: () => motion,
}));
vi.mock('../bird-home.json', () => ({ filename: 'home-test.js' }));
vi.mock('/agent-birds/home-test.js', () => studio);
enableAutoUnmount(afterEach);

const berry = '/agent-birds/' + birds.berry;
const gpt = '/agent-birds/' + birds.gpt;

describe('FullAgentBird', () => {
    it('crops immediately on mount, rapid source changes and remount without any load event', async () => {
        const bird = mount(FullAgentBird, { props: { agentKey: 'codex', animated: true } });
        for (const src of [gpt, berry, gpt, berry]) {
            await bird.setProps({ agentKey: src === gpt ? 'codex' : 'openclaw' });
            expect(bird.get('img.strip.animated').attributes('src')).toBe(src);
        }
        bird.unmount();
        const picker = mount(FullAgentBird, { props: { agentKey: 'openclaw' } });
        expect(picker.get('img.strip').classes()).not.toContain('animated');
        picker.unmount();
    });

    it('shows the matching whole bird for every preset, including previously hatched catalog birds', async () => {
        const bird = mount(FullAgentBird, { props: { agentKey: 'hermes', avatar: 'data:image/png;base64,AAAA' } });
        const files = new Map(Object.entries(birds));
        for (const { id } of presets) {
            expect(files.has(id)).toBe(true);
            await bird.setProps({ bird: { mode: 'preset', id } });
            expect(bird.get('img.strip').attributes('src')).toBe('/agent-birds/' + files.get(id));
        }
        await bird.setProps({ bird: { mode: 'hatched', lastHatch: 'berry' } });
        expect(bird.get('img.strip').attributes('src')).toBe(berry);
    });

    it('keeps the crop when animation is disabled and when the agent rests', async () => {
        const bird = mount(FullAgentBird, { props: { agentKey: 'openclaw', animated: true } });
        await bird.setProps({ animated: false, sleeping: true });
        expect(bird.get('img.strip.resting').classes()).not.toContain('animated');
        await bird.setProps({ agentKey: 'codex', animated: true });
        expect(bird.get('img.strip.resting.animated').attributes('src')).toBe(gpt);
        await bird.setProps({ animated: false, sleeping: false });
        expect(bird.get('img.strip').classes()).not.toContain('resting');
        bird.unmount();
    });
});

describe('live Home bird', () => {
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    beforeEach(() => {
        session.state = reactive({ status: 'ready' });
        visible.value = true;
        motion.value = 'no-preference';
        visibility.value = 'visible';
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frames.set(++id, callback);
            return id;
        });
        vi.stubGlobal('cancelAnimationFrame', (key: number) => frames.delete(key));
        vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
        studio.createHomeBird.mockReset().mockImplementation(() => ({ paint: vi.fn(), dispose: vi.fn() }));
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        frames.clear();
        visible.value = false;
    });

    const hatch = { mode: 'hatched', lastHatch: 'custom-123' } as const;
    const portrait = 'data:image/png;base64,AAAA';
    const appearance = { bodyColor: '#7758bc', hat: 'wingedCap' };

    it('keeps the matching hatch visible through startup and context loss, and retires it on an artwork change', async () => {
        session.loadBird.mockResolvedValue(portrait);
        session.loadBirdAppearance.mockResolvedValue(appearance);
        const bird = mount(FullAgentBird, { props: { agentKey: 'hermes', animated: true, bird: hatch } });
        expect(bird.find('img').exists()).toBe(false);
        await flushPromises();
        expect(bird.get('img.portrait').attributes('src')).toBe(portrait);
        expect(session.loadBird).toHaveBeenCalledWith(hatch.lastHatch, 'portrait');
        expect(studio.createHomeBird).toHaveBeenCalledWith(bird.get('canvas').element, hatch.lastHatch, expect.any(Number), appearance);
        expect(bird.classes()).toContain('live');
        expect(frames.size).toBe(1);
        await bird.get('canvas').trigger('webglcontextlost');
        expect(bird.classes()).not.toContain('live');
        expect(bird.get('img.portrait').attributes('src')).toBe(portrait);
        await bird.setProps({ bird: { mode: 'preset', id: 'gpt' } });
        await flushPromises();
        expect(bird.get('img.strip').attributes('src')).toBe(gpt);
        expect(bird.html()).not.toContain(portrait);
        await bird.setProps({ bird: { mode: 'auto' }, avatar: portrait });
        expect(bird.get('img.picture').attributes('src')).toBe(portrait);
        expect(bird.find('canvas').exists()).toBe(false);
        expect(frames.size).toBe(0);
    });

    it('paints a full hatch once for reduced motion, motion off and sleep, keeping the picker portrait-only', async () => {
        session.loadBird.mockResolvedValue(portrait);
        session.loadBirdAppearance.mockResolvedValue(appearance);
        const bird = mount(FullAgentBird, { props: { animated: true, bird: { ...hatch, animated: false } } });
        await flushPromises();
        expect(studio.createHomeBird.mock.results[0]!.value.paint).toHaveBeenCalledExactlyOnceWith(0);
        expect(frames.size).toBe(0);
        await bird.setProps({ bird: hatch });
        await flushPromises();
        expect(frames.size).toBe(1);
        motion.value = 'reduce';
        await flushPromises();
        expect(studio.createHomeBird.mock.results.at(-1)!.value.paint).toHaveBeenCalledExactlyOnceWith(0);
        expect(frames.size).toBe(0);
        const awake = bird.get('canvas').element;
        await bird.setProps({ sleeping: true });
        await flushPromises();
        expect(bird.get('canvas').element).not.toBe(awake);
        expect(bird.classes()).toContain('live');
        expect(studio.createHomeBird.mock.results.at(-1)!.value.paint).toHaveBeenCalledExactlyOnceWith(3.56);
        expect(frames.size).toBe(0);
        motion.value = 'no-preference';
        await flushPromises();
        expect(frames.size).toBe(0);
        await bird.get('canvas').trigger('webglcontextlost');
        expect(bird.classes()).not.toContain('live');
        expect(bird.get('img.portrait.resting').attributes('src')).toBe(portrait);
        await bird.setProps({ sleeping: false, animated: false });
        expect(bird.find('canvas').exists()).toBe(false);
        expect(bird.get('img.portrait').attributes('src')).toBe(portrait);
    });

    it('upgrades a mounted legacy portrait after reconnect even if the image, hatch and motion settings stay identical', async () => {
        session.loadBird.mockResolvedValue(portrait);
        session.loadBirdAppearance.mockResolvedValue(undefined);
        const bird = mount(FullAgentBird, { props: { animated: true, bird: hatch } });
        await flushPromises();
        expect(bird.get('img.portrait').attributes('src')).toBe(portrait);
        expect(bird.find('canvas').exists()).toBe(false);
        session.state.status = 'reconnecting';
        await flushPromises();
        session.loadBirdAppearance.mockResolvedValue(appearance);
        session.state.status = 'ready';
        await flushPromises();
        expect(bird.classes()).toContain('live');
        expect(studio.createHomeBird).toHaveBeenCalledWith(bird.get('canvas').element, hatch.lastHatch, expect.any(Number), appearance);
        expect(frames.size).toBe(1);
        await bird.setProps({ sleeping: true });
        await flushPromises();
        expect(studio.createHomeBird.mock.results.at(-1)!.value.paint).toHaveBeenCalledExactlyOnceWith(3.56);
        expect(frames.size).toBe(0);
    });

    it('discards a delayed portrait and never substitutes a provider bird when 3D artwork is unavailable', async () => {
        let resolve!: (image: string) => void;
        session.loadBird.mockResolvedValue(portrait).mockReturnValueOnce(new Promise<string>(r => { resolve = r; }));
        session.loadBirdAppearance.mockResolvedValue(undefined);
        const bird = mount(FullAgentBird, { props: { animated: true, bird: hatch } });
        await bird.setProps({ bird: { ...hatch, lastHatch: 'custom-456' } });
        await flushPromises();
        resolve('data:image/png;base64,CCCC');
        await flushPromises();
        expect(bird.get('img.portrait').attributes('src')).toBe(portrait);
        expect(studio.createHomeBird).not.toHaveBeenCalled();
        expect(bird.classes()).not.toContain('live');
        expect(bird.html()).not.toMatch(/barry|custom-|CCCC/);
    });

    it('paints a catalog bird before revealing it, replaces its canvas and stops on context loss', async () => {
        const bird = mount(FullAgentBird, { props: { agentKey: 'openclaw', animated: true } });
        expect(bird.find('.live').exists()).toBe(false);
        await flushPromises();
        const first = bird.get('canvas').element;
        const phase = studio.createHomeBird.mock.calls[0]![2] as number;
        expect(phase).toBeGreaterThanOrEqual(0);
        expect(phase).toBeLessThan(1);
        expect(studio.createHomeBird).toHaveBeenCalledWith(first, 'berry', phase);
        const model = studio.createHomeBird.mock.results[0]!.value;
        expect(model.paint).toHaveBeenCalledWith(0);
        expect(bird.classes()).toContain('live');
        await bird.setProps({ agentKey: 'codex' });
        await flushPromises();
        expect(model.dispose).toHaveBeenCalledOnce();
        expect(bird.get('canvas').element).not.toBe(first);
        expect(studio.createHomeBird).toHaveBeenLastCalledWith(bird.get('canvas').element, 'gpt', phase);
        expect(frames.size).toBe(1);
        await bird.get('canvas').trigger('webglcontextlost');
        expect(frames.size).toBe(0);
        expect(bird.classes()).not.toContain('live');
        expect(bird.get('img.strip.animated').attributes('src')).toBe(gpt);
        bird.unmount();
        expect(studio.createHomeBird.mock.results[1]!.value.dispose).toHaveBeenCalledOnce();
    });

    it('only runs while visible, awake and motion is enabled', async () => {
        const bird = mount(FullAgentBird, { props: { agentKey: 'openclaw' } });
        await flushPromises();
        expect(studio.createHomeBird).not.toHaveBeenCalled();
        motion.value = 'reduce';
        await bird.setProps({ animated: true });
        await flushPromises();
        expect(bird.find('canvas').exists()).toBe(false);
        motion.value = 'no-preference';
        await flushPromises();
        expect(frames.size).toBe(1);
        for (const state of [visible, visibility, motion]) {
            const old = state.value;
            state.value = state === visible ? false : state === motion ? 'reduce' : 'hidden';
            await flushPromises();
            expect(frames.size).toBe(0);
            expect(bird.find('canvas').exists()).toBe(false);
            state.value = old;
            await flushPromises();
            expect(frames.size).toBe(1);
        }
        await bird.setProps({ sleeping: true });
        expect(bird.find('canvas').exists()).toBe(false);
        await bird.setProps({ sleeping: false, animated: false });
        expect(bird.find('canvas').exists()).toBe(false);
        await bird.setProps({ animated: true });
        await flushPromises();
        bird.unmount();
        expect(frames.size).toBe(0);
    });

    it('keeps the fallback during shader preparation and ignores a retired model when it finishes', async () => {
        let finish!: () => void;
        const pending = new Promise<void>(resolve => { finish = resolve; });
        const first = { prepare: vi.fn(() => pending), paint: vi.fn(), dispose: vi.fn() };
        studio.createHomeBird.mockReturnValueOnce(first);
        const bird = mount(FullAgentBird, { props: { agentKey: 'openclaw', animated: true } });
        await flushPromises();
        expect(first.prepare).toHaveBeenCalledOnce();
        expect(bird.classes()).not.toContain('live');
        expect(frames.size).toBe(0);
        await bird.setProps({ agentKey: 'codex' });
        await flushPromises();
        expect(first.dispose).toHaveBeenCalledOnce();
        expect(bird.classes()).toContain('live');
        finish();
        await flushPromises();
        expect(first.paint).not.toHaveBeenCalled();
        expect(frames.size).toBe(1);
        expect(bird.get('img.strip').attributes('src')).toBe(gpt);
    });

    it('retires the underlying Home while Customize is open and never restarts a stale callback', async () => {
        const host = document.createElement('div');
        const bird = mount(FullAgentBird, { attachTo: host, props: { agentKey: 'openclaw', animated: true } });
        await flushPromises();
        const callback = frames.get(id)!;
        const model = studio.createHomeBird.mock.results[0]!.value;
        host.setAttribute('aria-hidden', 'true');
        await flushPromises();
        expect(bird.find('canvas').exists()).toBe(false);
        expect(model.dispose).toHaveBeenCalledOnce();
        callback(performance.now());
        expect(model.paint).toHaveBeenCalledTimes(1);
        expect(frames.size).toBe(0);
        host.removeAttribute('aria-hidden');
        await flushPromises();
        expect(studio.createHomeBird).toHaveBeenCalledTimes(2);
        expect(bird.classes()).toContain('live');
    });

    it('switches to the cropped image if a later frame cannot be drawn', async () => {
        const bird = mount(FullAgentBird, { props: { agentKey: 'openclaw', animated: true } });
        await flushPromises();
        const model = studio.createHomeBird.mock.results[0]!.value;
        model.paint.mockImplementationOnce(() => { throw Error('WebGL context lost'); });
        frames.get(id)!(performance.now());
        await flushPromises();
        expect(bird.classes()).not.toContain('live');
        expect(model.dispose).toHaveBeenCalledOnce();
        expect(frames.size).toBe(0);
    });

    it('keeps a cropped fallback when WebGL cannot start', async () => {
        studio.createHomeBird.mockImplementationOnce(() => { throw Error('No WebGL'); });
        const bird = mount(FullAgentBird, { props: { agentKey: 'codex', animated: true } });
        await flushPromises();
        expect(studio.createHomeBird).toHaveBeenCalledOnce();
        expect(frames.size).toBe(0);
        expect(bird.classes()).not.toContain('live');
        expect(bird.get('img.strip.animated').attributes('src')).toBe(gpt);
    });
});
