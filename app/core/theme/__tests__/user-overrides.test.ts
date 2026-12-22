import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { effectScope } from 'vue';
import { backgroundInvalidationRevision } from '../backgrounds';
import { useThemeEditTimers, useUserThemeOverrides } from '../useUserThemeOverrides';
import type {
    UserFontChoice,
    UserThemeOverrides,
} from '../user-overrides-types';

// Mock localStorage
const localStorageMock = (() => {
    let store: Record<string, string> = {};
    return {
        getItem: (key: string) => store[key] || null,
        setItem: (key: string, value: string) => {
            store[key] = value;
        },
        removeItem: (key: string) => {
            delete store[key];
        },
        clear: () => {
            store = {};
        },
    };
})();

// Mock global objects
const setupBrowserMocks = () => {
    Object.defineProperty(global, 'window', {
        value: {},
        writable: true,
    });
    Object.defineProperty(global, 'localStorage', {
        value: localStorageMock,
        writable: true,
    });
    Object.defineProperty(global, 'document', {
        value: {
            documentElement: {
                className: '',
                style: {
                    setProperty: vi.fn(),
                    removeProperty: vi.fn(),
                    getPropertyValue: vi.fn(() => ''),
                },
            },
        },
        writable: true,
    });
    // Mock MutationObserver
  global.MutationObserver = vi.fn().mockImplementation(function () {
    return {
      observe: vi.fn(),
      disconnect: vi.fn(),
    };
  });
};

describe('useUserThemeOverrides', () => {
    beforeEach(() => {
        // Force delete the singleton completely
        const g: any = globalThis;
        g.__or3UserThemeOverrides?.stopWatch?.();
        g.__or3UserThemeOverrides?.observer?.disconnect?.();
        if (g.__or3UserThemeOverrides?.persistTimer) {
            clearTimeout(g.__or3UserThemeOverrides.persistTimer);
        }
        delete g.__or3UserThemeOverrides;

        setupBrowserMocks();
        localStorageMock.clear();
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('reapplies contrast and mode changes without overwriting another tab', async () => {
        vi.useFakeTimers();
        const writes = vi.spyOn(localStorageMock, 'setItem');
        const api = useUserThemeOverrides();
        const store = (globalThis as any).__or3UserThemeOverrides;
        const observer = vi.mocked(MutationObserver).mock.calls.at(-1)![0];
        const revision = store.revision;
        document.documentElement.className = 'light-high-contrast';
        observer([], store.observer);
        expect(store.revision).toBeGreaterThan(revision);
        store.themePlugin.resolversVersion.value++;
        api.switchMode('dark');
        api.reapply();
        await vi.advanceTimersByTimeAsync(100);
        expect(writes).not.toHaveBeenCalled();
        api.setForMode('light', { typography: { baseFontPx: 20 } });
        await vi.advanceTimersByTimeAsync(100);
        expect(writes).toHaveBeenCalledExactlyOnceWith('or3:user-theme-overrides:light', expect.any(String));
    });

    it('persists only edits across palette revisions, reset, reload and removal', async () => {
        vi.useFakeTimers();
        const api = useUserThemeOverrides();
        const key = 'or3:user-theme-overrides:light:one';
        const original = { light: { primary: '#111111', secondary: '#222222' }, dark: {} };
        const updated = { light: { primary: '#333333', secondary: '#444444' }, dark: {} };
        api.setWorkspacePalette('one', original);
        await vi.advanceTimersByTimeAsync(60);
        expect(localStorageMock.getItem(key)).toBeNull();
        api.set({ colors: { primary: '#abcdef' } });
        api.setWorkspacePalette('one', updated);
        expect(api.light.value.colors).toEqual({ enabled: true, primary: '#abcdef', secondary: '#444444' });
        api.setWorkspacePalette(undefined);
        expect(JSON.parse(localStorageMock.getItem(key)!)).toEqual({ colors: { primary: '#abcdef' } });
        api.setWorkspacePalette('one', updated);
        expect(api.light.value.colors?.primary).toBe('#abcdef');
        api.reset();
        expect(api.light.value.colors).toEqual({ enabled: true, ...updated.light });
        api.setWorkspacePalette('one');
        expect(api.light.value.colors).toEqual({ enabled: false });
    });

    it('retains shared hashes across mode edits and preset moves until the last reference goes', () => {
        const api = useUserThemeOverrides();
        const layer = { url: 'internal-file://shared' };
        const start = backgroundInvalidationRevision.value;
        api.applyPreset({ backgrounds: { sidebar: layer } }, { backgrounds: { sidebar: layer } });
        api.reset('dark');
        api.applyPreset({}, { backgrounds: { content: { base: layer } } });
        expect(backgroundInvalidationRevision.value).toBe(start);
        api.reset('dark');
        expect(backgroundInvalidationRevision.value).toBe(start + 1);
    });

    it('flushes separate slider edits to their original mode and cancels on workspace change', async () => {
        vi.useFakeTimers();
        const api = useUserThemeOverrides();
        const scope = effectScope();
        const edits = scope.run(useThemeEditTimers)!;
        edits.schedule('content:opacity', { backgrounds: { content: { base: { opacity: 0.2 } } } }, 70);
        edits.schedule('sidebar:opacity', { backgrounds: { sidebar: { opacity: 0.4 } } }, 70);
        api.switchMode('dark');
        expect(api.light.value.backgrounds?.sidebar?.opacity).toBe(0.4);
        expect(api.light.value.backgrounds?.content?.base?.opacity).toBe(0.2);
        expect(api.dark.value.backgrounds?.sidebar).toBeUndefined();
        edits.schedule('font', { typography: { baseFontPx: 23 } }, 70);
        api.setWorkspacePalette('other');
        await vi.advanceTimersByTimeAsync(100);
        expect(api.dark.value.typography?.baseFontPx).toBeUndefined();
        scope.stop();
    });

    it('initializes with empty overrides when no data exists', () => {
        const { overrides } = useUserThemeOverrides();
        expect(overrides.value).toBeDefined();
        expect(overrides.value.colors?.enabled).toBeFalsy();
        expect(overrides.value.backgrounds?.enabled).toBeFalsy();
    });

    // Note: This test may fail when run with others due to singleton state sharing
    // Run in isolation: bunx vitest run app/core/theme/__tests__/user-overrides.test.ts -t "overrides load"
    it('overrides load from localStorage on init', () => {
        // Completely reset for this test
        delete (globalThis as any).__or3UserThemeOverrides;
        localStorageMock.clear();

        const testData: UserThemeOverrides = {
            colors: { enabled: true, primary: '#00ff00' },
            backgrounds: { enabled: false },
            typography: { baseFontPx: 22 },
            ui: {},
        };

        localStorageMock.setItem(
            'or3:user-theme-overrides:light',
            JSON.stringify(testData)
        );

        const { overrides } = useUserThemeOverrides();
        expect(overrides.value.colors?.primary).toBe('#00ff00');
        expect(overrides.value.typography?.baseFontPx).toBe(22);
    });

    it('set() merges partial updates correctly', () => {
        const { set, overrides } = useUserThemeOverrides();

        set({ colors: { enabled: true, primary: '#ff0000' } });

        expect(overrides.value.colors?.enabled).toBe(true);
        expect(overrides.value.colors?.primary).toBe('#ff0000');
    });

    it('set() persists to localStorage through one debounced write', async () => {
        vi.useFakeTimers();
        const { set, activeMode } = useUserThemeOverrides();

        set({ typography: { baseFontPx: 18 } });
        await vi.advanceTimersByTimeAsync(60);

        const key = `or3:user-theme-overrides:${activeMode.value}`;
        const stored = localStorageMock.getItem(key);
        expect(stored).toBeTruthy();

        const parsed = JSON.parse(stored!);
        expect(parsed.typography?.baseFontPx).toBe(18);
        vi.useRealTimers();
    });

    it('keeps tiered shape overrides separate per color mode', () => {
        const { set, switchMode, overrides } = useUserThemeOverrides();

        set({
            shape: {
                enabled: true,
                borderWidthSubtlePx: 0.5,
                borderRadiusLargePx: 20,
            },
        });

        switchMode('dark');
        set({
            shape: {
                enabled: true,
                borderWidthStrongPx: 4,
                borderRadiusSmallPx: 2,
            },
        });
        expect(overrides.value.shape?.borderWidthStrongPx).toBe(4);
        expect(overrides.value.shape?.borderWidthSubtlePx).toBeUndefined();

        switchMode('light');
        expect(overrides.value.shape?.borderWidthSubtlePx).toBe(0.5);
        expect(overrides.value.shape?.borderRadiusLargePx).toBe(20);
        expect(overrides.value.shape?.borderWidthStrongPx).toBeUndefined();
    });

    it('reset() clears only active mode', () => {
        const { set, reset, switchMode, overrides } = useUserThemeOverrides();

        // Set data in both modes
        set({ colors: { primary: '#light' } });
        switchMode('dark');
        set({ colors: { primary: '#dark' } });

        // Reset dark mode
        reset();
        expect(overrides.value.colors?.primary).toBeUndefined();

        // Verify light mode still has data
        switchMode('light');
        expect(overrides.value.colors?.primary).toBe('#light');
    });

    it('resetAll() clears both modes', () => {
        const { set, resetAll, switchMode, light, dark } =
            useUserThemeOverrides();

        // Set data in both modes
        set({ colors: { primary: '#light' } });
        switchMode('dark');
        set({ colors: { primary: '#dark' } });

        // Reset all
        resetAll();

        // Verify both cleared - use the refs directly
        expect(dark.value?.colors?.primary).toBeUndefined();
        switchMode('light');
        expect(light.value?.colors?.primary).toBeUndefined();
    });

    it('deep merge preserves unmodified sections', () => {
        const { set, overrides } = useUserThemeOverrides();

        // Set initial data
        set({
            colors: { enabled: true, primary: '#red', secondary: '#blue' },
            typography: { baseFontPx: 20 },
        });

        // Update only primary color
        set({ colors: { primary: '#green' } });

        // Verify secondary and typography preserved
        expect(overrides.value.colors?.secondary).toBe('#blue');
        expect(overrides.value.typography?.baseFontPx).toBe(20);
        expect(overrides.value.colors?.primary).toBe('#green');
    });

    it('validates baseFontPx range (14-24)', () => {
        const { set, overrides } = useUserThemeOverrides();

        set({ typography: { baseFontPx: 30 } });
        expect(overrides.value.typography?.baseFontPx).toBe(24); // clamped to max

        set({ typography: { baseFontPx: 10 } });
        expect(overrides.value.typography?.baseFontPx).toBe(14); // clamped to min

        set({ typography: { baseFontPx: 18 } });
        expect(overrides.value.typography?.baseFontPx).toBe(18); // valid value
    });

    it('accepts supported font choices and rejects unknown values', () => {
        const { set, overrides } = useUserThemeOverrides();

        set({
            typography: {
                bodyFont: 'ibm-plex-sans',
                headingFont: 'press-start-2p',
            },
        });
        expect(overrides.value.typography?.bodyFont).toBe('ibm-plex-sans');
        expect(overrides.value.typography?.headingFont).toBe('press-start-2p');

        set({
            typography: {
                bodyFont: 'unknown-font' as UserFontChoice,
            },
        });
        expect(overrides.value.typography?.bodyFont).toBe('ibm-plex-sans');
    });

    it('validates shared shape ranges', () => {
        const { set, overrides } = useUserThemeOverrides();

        set({
            shape: {
                enabled: true,
                borderWidthSubtlePx: 20,
                borderWidthPx: 20,
                borderWidthStrongPx: 20,
                borderRadiusSmallPx: 80,
                borderRadiusPx: 80,
                borderRadiusLargePx: 80,
            },
        });
        expect(overrides.value.shape?.borderWidthSubtlePx).toBe(6);
        expect(overrides.value.shape?.borderWidthPx).toBe(6);
        expect(overrides.value.shape?.borderWidthStrongPx).toBe(6);
        expect(overrides.value.shape?.borderRadiusSmallPx).toBe(32);
        expect(overrides.value.shape?.borderRadiusPx).toBe(32);
        expect(overrides.value.shape?.borderRadiusLargePx).toBe(32);

        set({
            shape: {
                borderWidthSubtlePx: -1,
                borderWidthPx: -1,
                borderWidthStrongPx: -1,
                borderRadiusSmallPx: -4,
                borderRadiusPx: -4,
                borderRadiusLargePx: -4,
            },
        });
        expect(overrides.value.shape?.borderWidthSubtlePx).toBe(0);
        expect(overrides.value.shape?.borderWidthPx).toBe(0);
        expect(overrides.value.shape?.borderWidthStrongPx).toBe(0);
        expect(overrides.value.shape?.borderRadiusSmallPx).toBe(0);
        expect(overrides.value.shape?.borderRadiusPx).toBe(0);
        expect(overrides.value.shape?.borderRadiusLargePx).toBe(0);
    });

    it('accepts documented density and elevation presets and rejects unknown ones', () => {
        const { set, overrides } = useUserThemeOverrides();

        set({
            density: { enabled: true, preset: 'comfortable' },
            elevation: { enabled: true, preset: 'flat' },
        });
        expect(overrides.value.density).toEqual({
            enabled: true,
            preset: 'comfortable',
        });
        expect(overrides.value.elevation).toEqual({
            enabled: true,
            preset: 'flat',
        });

        set({
            density: { preset: 'unknown' as any },
            elevation: { preset: 'raised' as any },
        });
        expect(overrides.value.density?.preset).toBe('comfortable');
        expect(overrides.value.elevation?.preset).toBe('flat');
    });

    it('drops invalid stored appearance preset values at the storage boundary', () => {
        localStorageMock.setItem(
            'or3:user-theme-overrides:light',
            JSON.stringify({
                density: { enabled: true, preset: 'unknown' },
                elevation: { enabled: 'yes', preset: 'raised' },
            })
        );
        delete (globalThis as any).__or3UserThemeOverrides;

        const { overrides } = useUserThemeOverrides();
        expect(overrides.value.density?.preset).toBeUndefined();
        expect(overrides.value.elevation?.preset).toBeUndefined();
        expect(overrides.value.elevation?.enabled).toBeUndefined();
    });

    it('validates opacity range (0-1)', () => {
        const { set, overrides } = useUserThemeOverrides();

        set({ backgrounds: { content: { base: { opacity: 1.5 } } } });
        expect(overrides.value.backgrounds?.content?.base?.opacity).toBe(1);

        set({ backgrounds: { content: { base: { opacity: -0.5 } } } });
        expect(overrides.value.backgrounds?.content?.base?.opacity).toBe(0);

        set({ backgrounds: { content: { base: { opacity: 0.5 } } } });
        expect(overrides.value.backgrounds?.content?.base?.opacity).toBe(0.5);
    });

    it('handles quota exceeded error gracefully', async () => {
        vi.useFakeTimers();
        const add = vi.fn();
        vi.spyOn(localStorageMock, 'setItem').mockImplementation(() => {
            throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
        });

        const { set } = useUserThemeOverrides();
        (globalThis as any).__or3UserThemeOverrides.toast = { add };
        set({ colors: { primary: '#test' } });
        await vi.advanceTimersByTimeAsync(60);

        expect(add).toHaveBeenCalledWith(
            expect.objectContaining({
                title: 'Storage Full',
                color: 'error',
            })
        );
        vi.useRealTimers();
    });

    // Note: This test may fail when run with others due to singleton state sharing
    it('handles corrupted localStorage data', () => {
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => {});

        localStorageMock.setItem(
            'or3:user-theme-overrides:light',
            'invalid json {'
        );

        // Reset singleton to force reload
        (globalThis as any).__or3UserThemeOverrides = undefined;

        const { overrides } = useUserThemeOverrides();

        // Should fall back to empty
        expect(overrides.value.colors?.enabled).toBeFalsy();
        expect(consoleWarn).toHaveBeenCalled();

        consoleWarn.mockRestore();
    });
});
