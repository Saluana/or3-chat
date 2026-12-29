import { expect, it } from 'vitest';
import { acceptsPortableFile, portableFileMetadata } from '../portable-files';

it('keeps an accepted compound extension when bounding the transfer name', () => {
    const file = portableFileMetadata({ name: 'a'.repeat(245) + '.tar.gz', size: 1 });
    expect(file.name.length).toBeLessThanOrEqual(240);
    expect(acceptsPortableFile({ accept: ['.tar.gz'], multiple: false }, file)).toBe(true);
});
