import { describe, expect, it } from 'vitest';
import { makeMeta } from './test-utils';
import type { ImageSummary } from '~/db/files-select';
import {
    imageRestoreFailure,
    imageSummaryCounts,
    isGeneratedImage,
    isGeneratedImageName,
    orderImageSummariesByName,
} from '../image-library';

function makeSummary(
    hash: string,
    overrides: Partial<ImageSummary> = {}
): ImageSummary {
    return {
        hash,
        name: `image-${hash}.png`,
        mime_type: 'image/png',
        created_at: 1,
        size_bytes: 1,
        state: 'active',
        ...overrides,
    };
}

describe('image library views', () => {
    const uploaded = {
        ...makeMeta('upload'),
        name: 'brand-photo.png',
        created_at: 10,
        size_bytes: 200,
    };
    const generated = {
        ...makeMeta('generated'),
        name: 'gen-image',
        created_at: 20,
        size_bytes: 100,
    };

    it('shows actionable recovery guidance without exposing provider details', () => {
        const stale = imageRestoreFailure({ status: 409, message: 'private-provider-detail' });
        expect(stale).toContain('check your backup');
        expect(stale).not.toContain('private-provider-detail');
        expect(imageRestoreFailure({ code: 'ERR_STORAGE_QUOTA_EXCEEDED', status: 413 })).toContain('increase storage');
        expect(imageRestoreFailure(new Error('internal'))).toContain('connection');
    });

    it('classifies generated images without a schema migration', () => {
        expect(isGeneratedImage(generated)).toBe(true);
        expect(isGeneratedImage(uploaded)).toBe(false);
    });

    it('classifies generated summaries and counts the compact corpus', () => {
        const summaries = [
            makeSummary('upload', { name: 'brand-photo.png' }),
            makeSummary('generated', { name: 'gen-image' }),
            makeSummary('used', { name: 'hero.png' }),
            makeSummary('trash', { name: 'old.png', state: 'trash' }),
        ];
        expect(isGeneratedImageName('gen-image')).toBe(true);
        expect(isGeneratedImageName('generated image')).toBe(true);
        expect(isGeneratedImageName('brand-photo.png')).toBe(false);
        expect(imageSummaryCounts(summaries, new Set(['used', 'trash']))).toEqual(
            {
                all: 3,
                uploads: 2,
                generated: 1,
                'used-in-docs': 1,
                trash: 1,
            }
        );
    });

    it('orders summaries by locale-aware name with deterministic ties', () => {
        const summaries = [
            makeSummary('h1', { name: 'banana.png' }),
            makeSummary('h4', { name: 'apple.png' }),
            makeSummary('h3', { name: 'Apple.png' }),
            makeSummary('h2', { name: 'apple.png' }),
        ];

        // Case-insensitive equality falls back to hash order.
        expect(orderImageSummariesByName(summaries, 'name-asc')).toEqual([
            'h2',
            'h3',
            'h4',
            'h1',
        ]);
        expect(orderImageSummariesByName(summaries, 'name-desc')).toEqual([
            'h1',
            'h2',
            'h3',
            'h4',
        ]);
    });

    it.each(['name-asc', 'name-desc'] as const)(
        'keeps Unicode ties in hash order across pages for %s',
        (sort) => {
            const names = ['résumé.png', 're\u0301sume\u0301.png'];
            const hashes = Array.from({ length: 53 }, (_, i) => `h${100 + i}`);
            const summaries = Object.freeze(
                [...hashes].reverse().map((hash, i) =>
                    makeSummary(hash, { name: names[i % 2]! })
                )
            );

            expect(orderImageSummariesByName([], sort)).toEqual([]);
            expect(orderImageSummariesByName([makeSummary('a')], sort)).toEqual(['a']);
            const ordered = orderImageSummariesByName(summaries, sort);
            expect(ordered.slice(0, 50)).toEqual(hashes.slice(0, 50));
            expect(ordered.slice(50)).toEqual(hashes.slice(50));
        }
    );
});
