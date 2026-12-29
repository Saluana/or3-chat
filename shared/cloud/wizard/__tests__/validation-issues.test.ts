import { describe, expect, it } from 'vitest';
import { createDefaultAnswers } from '../catalog';
import { validateAnswers } from '../validation';
import { createWizardValidationIssues } from '../validation-issues';

describe('wizard validation issues', () => {
    it('assigns stable field and step identifiers without client-side matching', () => {
        expect(
            createWizardValidationIssues([
                'OR3_STORAGE_S3_BUCKET is required for s3 storage.',
                'SSR_AUTH_ENABLED must be true for the selected provider.',
                'An unclassified configuration error.',
            ]),
        ).toEqual([
            {
                message: 'OR3_STORAGE_S3_BUCKET is required for s3 storage.',
                field: 's3Bucket',
                stepId: 'provider-storage',
            },
            {
                message: 'SSR_AUTH_ENABLED must be true for the selected provider.',
                stepId: 'providers',
            },
            { message: 'An unclassified configuration error.' },
        ]);
    });

    // The filesystem provider refuses to start with a shorter key.
    it.each([[31, true], [32, false]])('checks a %i-character file access key before saving it', (length, refused) => {
        const { errors } = validateAnswers({ ...createDefaultAnswers({ instanceDir: '/tmp/or3' }), ssrAuthEnabled: true,
            storageEnabled: true, storageProvider: 'fs', fsRoot: '/tmp/or3/files', fsTokenSecret: 'k'.repeat(length) });
        expect(errors.some(error => error.includes('OR3_STORAGE_FS_TOKEN_SECRET'))).toBe(refused);
    });
});
