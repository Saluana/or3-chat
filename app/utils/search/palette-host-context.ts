import type { PaletteHostContext } from '~/core/search/command-palette/types';

let hostContext: PaletteHostContext | null = null;
let hostContextOwner: symbol | null = null;

export function setPaletteHostContext(
    context: PaletteHostContext | null
): () => void {
    if (context === null) {
        hostContext = null;
        hostContextOwner = null;
        return () => undefined;
    }
    const owner = Symbol('palette-host-context');
    hostContext = context;
    hostContextOwner = owner;
    return () => {
        if (hostContextOwner !== owner) return;
        hostContext = null;
        hostContextOwner = null;
    };
}

export function getPaletteHostContext(): PaletteHostContext | null {
    return hostContext;
}
