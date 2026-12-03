import { inject, provide, shallowRef, type InjectionKey, type ShallowRef } from 'vue';

/** Keep playback and capture mutually exclusive within one rendered pane. */
interface PaneAudio {
    capturing: ShallowRef<symbol | undefined>;
    stopPlayback: ShallowRef<(() => void) | undefined>;
}
const key: InjectionKey<PaneAudio> = Symbol('portable-pane-audio');

export function providePaneAudio() {
    provide(key, { capturing: shallowRef(), stopPlayback: shallowRef() });
}
export function usePaneAudio(): PaneAudio {
    const audio = inject(key);
    if (!audio) throw new Error('Audio controls require a plugin pane.');
    return audio;
}
