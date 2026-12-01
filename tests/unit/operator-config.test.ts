import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
    operatorSchema,
    readOperatorConfig,
    resolveOperatorConfig,
} from '../../shared/config/operator-config.mjs';
import { buildOr3ConfigFromEnv } from '../../server/admin/config/resolve-config';

describe('operator configuration', () => {
    let directory: string;
    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'or3-config-'));
    });
    afterEach(() => {
        rmSync(directory, { recursive: true, force: true });
    });
    function write(settings: object) {
        writeFileSync(join(directory, 'or3.config.json'), JSON.stringify({ schemaVersion: 1, ...settings }));
    }

    it('ships a matching editor schema and valid starter and reference files', () => {
        expect(JSON.parse(readFileSync('or3.config.schema.json', 'utf8'))).toEqual(operatorSchema);
        for (const file of ['or3.config.json', 'docs/reports/or3.config.example.json']) {
            expect(readOperatorConfig('.', { OR3_CONFIG_FILE: file })).toHaveProperty('schemaVersion', 1);
        }
    });

    it('preserves env-only installs and requires an explicitly selected file', () => {
        expect(resolveOperatorConfig(directory, {}).environment).toEqual({});
        expect(() => readOperatorConfig(directory, { OR3_CONFIG_FILE: 'missing.json' })).toThrow('ENOENT');
    });

    it.each([
        [{ files: { uploads: { localMaxMiB: 51 } } }, 'localMaxMiB'],
        [{ chat: { generation: { maxGeneratedImages: false } } }, 'maxGeneratedImages'],
        [{ ai: { providers: { openRouter: { apiKey: 'invalid' } } } }, 'apiKey'],
        [{ ai: { defaultModels: { openRouterDecision: 'invalid' } } }, 'openRouterDecision'],
        [{ schemaVersion: 2 }, 'unsupported version'],
    ] as const)('rejects unsupported settings at startup', (input, path) => {
        write(input);
        expect(() => readOperatorConfig(directory, {})).toThrow(path);
    });

    it('applies native units and legacy precedence to source builds', () => {
        write({
            files: { uploads: { localMaxMiB: 12.5 } },
            chat: { attachments: { maxFilesPerMessage: 15 } },
        });
        const { environment } = resolveOperatorConfig(directory, { OR3_MAX_FILES_PER_MESSAGE: '7' });
        const config = buildOr3ConfigFromEnv(environment);
        expect(config.limits.maxFileSizeBytes).toBe(12.5 * 1024 * 1024);
        expect(config.limits.maxFilesPerMessage).toBe(7);
    });

    it('uses the browser payload for model selection and image admission', async () => {
        write({
            ai: { defaultModels: { chat: 'example/model' } },
            chat: { attachments: { maxModelImagesPerRequest: 11 } },
        });
        const { publicPolicy } = resolveOperatorConfig(directory, {});
        vi.stubGlobal('window', globalThis);
        vi.stubGlobal('__NUXT__', { config: { public: { operatorPolicy: publicPolicy } } });
        vi.resetModules();
        try {
            const { DEFAULT_CHAT_MODEL } = await import('../../shared/ai/chat-model');
            const { maxChatModelImages } = await import('../../shared/chat/attachment-limits');
            expect(DEFAULT_CHAT_MODEL).toBe('example/model');
            expect(maxChatModelImages).toBe(11);
        } finally {
            vi.unstubAllGlobals();
            vi.resetModules();
        }
    });

    it('hands separate browser and server settings to the prebuilt app process', () => {
        write({
            operations: { backups: { keepPerCategory: 3 } },
            ai: { defaultModels: { chat: 'example/model' } },
            files: { uploads: { cloudMaxMiB: 128 } },
            chat: { generation: { maxToolRounds: null } },
        });
        const keys = [
            'NUXT_PUBLIC_OPERATOR_POLICY',
            'OR3_RESOLVED_POLICY',
            'NUXT_PUBLIC_OR3_LIMITS_MAX_CLOUD_FILE_SIZE_BYTES',
            'NUXT_PUBLIC_CHAT_TOOL_ITERATIONS',
        ];
        const output = execFileSync(
            process.execPath,
            [
                resolve('scripts/docker/runtime-entrypoint.mjs'),
                process.execPath,
                '-e',
                'console.log(JSON.stringify(process.argv.slice(1).map(key => process.env[key])))',
                ...keys,
            ],
            { cwd: directory, encoding: 'utf8', env: { NUXT_PUBLIC_CHAT_TOOL_ITERATIONS: '9' } },
        );
        const [browser, server, upload, toolRounds] = JSON.parse(output);
        expect(JSON.parse(browser)).toEqual({ 'ai.defaultModels.chat': 'example/model' });
        expect(JSON.parse(server)['operations.backups.keepPerCategory']).toBe(3);
        expect(Number(upload)).toBe(128 * 1024 * 1024);
        expect(toolRounds).toBe('9');
    });
});
