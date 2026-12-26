import { picture, clipTool } from './fixture-names';
import { bindMedia } from '../registry';
import { operationParameters, withProvider } from '../operations';

function fixture(kind: 'image' | 'video', { name, label, defaultModel }: typeof picture) {
    return withProvider({ kind, defaultModel, label, icon: 'i-lucide-camera',
        tool: { name, description: 'Test provider operation. Never resubmit failed or uncertain generations.', parameters: operationParameters(kind) },
        actions: kind === 'video' ? [] : [
            { label: 'Edit image', target: 'image', icon: 'i-lucide-pencil', prompt: 'Edit the attached image to ' },
            { label: 'Animate', target: 'video', icon: 'i-lucide-video', prompt: 'Animate the attached image into a short video.' },
            { label: 'Create variation', target: 'image', icon: 'i-lucide-shuffle', prompt: 'Create a new variation of the attached image.' },
        ],
    });
}
export const images = fixture('image', picture);
export const videos = fixture('video', clipTool);
export const fixtures = [images, videos];
export function registerFixtures() {
    const dispose = fixtures.map(bindMedia);
    return () => dispose.forEach(fn => fn());
}
