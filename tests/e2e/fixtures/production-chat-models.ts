import type { Page } from '@playwright/test';
import type { OpenRouterModel } from '../../../shared/openrouter/types';

export const chatPage = '/__or3-chat-journey-test';

// Exercise SDK decoding and the workspace-scoped cache. A connection with
// a saved key cannot import the old anonymous localStorage catalog.
export async function routeModels(page: Page, models: OpenRouterModel[], onRequest?: () => void) {
    const data = models.map(model => ({
        canonical_slug: model.id, created: 1, default_parameters: null, per_request_limits: null,
        supported_voices: null, endpoints: ['/api/v1/chat/completions'], links: { details: '/fixture/' + model.id },
        supported_parameters: [], pricing: { prompt: '', completion: '' },
        ...model,
        architecture: { modality: null, input_modalities: ['text'], output_modalities: ['text'], ...model.architecture },
        top_provider: { is_moderated: false, context_length: model.context_length, ...model.top_provider },
    }));
    await page.route('**/api/__or3-e2e/models*', route => {
        onRequest?.();
        return route.fulfill({ json: { data, links: { next: null }, total_count: data.length } });
    });
}

export async function openPlainChat(page: Page, query: string) {
    await routeModels(page, [{ id: 'journey/plain', name: 'Plain fixture model', context_length: 8192,
        supported_parameters: ['temperature'], architecture: { input_modalities: ['text'], output_modalities: ['text'] } }]);
    await page.goto(`${chatPage}?model=plain&${query}`);
}
