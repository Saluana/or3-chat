import {
    createPortableClient,
    createPortablePlugin,
    completeWithHostModel,
    defineOr3Plugin,
    listHostModels,
    ui,
} from '@or3/plugin-sdk';
import manifest from './or3.manifest.json' with { type: 'json' };
import {
    COMPARE_LIMITS,
    abbreviateAnswer,
    buildComparisonPrompt,
    classifyFailure,
    comparisonTableRows,
    fitPortableView,
    formatAnswerMarkdown,
    normalizeCompareOptions,
    parseDefaultModels,
    summarizeSpendUsd,
} from './lib/compare.mjs';

/**
 * Model Compare
 *
 * Prompt plus selected host-provided models → side-by-side answers → the chosen
 * answer continues in normal chat or becomes a document. The host owns the
 * provider credential, the model allowlist, the spend limit and the write; this
 * plugin renders data and asks for approved actions.
 */

export const MODEL_COMPARE_MANIFEST = Object.freeze(manifest);

const ACTIONS = Object.freeze({
    run: 'compare.run',
    addModel: 'compare.add-model',
    reset: 'compare.reset',
    choosePrefix: 'compare.choose:',
    removePrefix: 'compare.remove-model:',
    firstAction: 'host.first-action.run',
});

const UI_EVENT_REQUEST = 'runtime.ui-event';

function resultNode(index, result) {
    return ui.column(
        ui.text(`${result.label} · $${result.spendUsd.toFixed(4)}`),
        ui.markdown(abbreviateAnswer(result.text)),
        ui.button(`choose-${index}`, 'Choose this answer', `${ACTIONS.choosePrefix}${index}`, {
            variant: 'secondary',
        })
    );
}

/**
 * Build the definition and the portable client it calls host capabilities on.
 *
 * A portable plugin reaches host capabilities through its `PortableClient`
 * (`ai.models`, `ai.complete`); the context carries only settings/storage/
 * render/requests. The same client instance must be handed to
 * `createPortablePlugin`, so both are returned together.
 *
 * @param {object} [options]
 * @param {object} [options.client] host client (tests inject the test host's)
 * @param {(result: object) => void} [options.observe] test seam
 */
export function createModelCompare(options = {}) {
    const client = options.client ?? createPortableClient();
    const hostCall = (method, params, callOptions) => client.call(method, params, callOptions);
    const observe = options.observe ?? (() => undefined);
    const state = {
        prompt: '',
        models: [],
        catalog: null,
        catalogError: null,
        systemPrompt: '',
        maxOutputTokens: COMPARE_LIMITS.defaultOutputTokens,
        hostSpendLimitUsd: null,
        running: false,
        results: [],
        failures: [],
        chosenIndex: null,
    };

    function reset(keepPrompt = true) {
        state.results = [];
        state.failures = [];
        state.chosenIndex = null;
        state.running = false;
        if (!keepPrompt) state.prompt = '';
    }

    function render() {
        const children = [];

        if (state.catalogError) {
            children.push(ui.text(state.catalogError));
        } else if (state.catalog && !state.catalog.configured) {
            children.push(
                ui.text(
                    'No models are available for this app yet. Ask your administrator to choose models for this app.'
                )
            );
        } else {
            const options_ = (state.catalog?.models ?? [])
                .filter((model) => model.priced)
                .map((model) => ({
                    value: model.id,
                    label: `${model.label} · $${model.promptPerMillion}/$${model.completionPerMillion} per M`,
                }));
            const unpriced = (state.catalog?.models ?? []).filter((model) => !model.priced);
            if (unpriced.length > 0) {
                children.push(
                    ui.text(
                        `${unpriced.length} model(s) are unavailable because their pricing could not be confirmed.`
                    )
                );
            }
            children.push(
                ui.form('compare', [
                    ui.textarea('prompt', 'Prompt', {
                        value: state.prompt,
                        rows: 6,
                        required: true,
                        description: 'Sent unchanged to every selected model.',
                    }),
                    ...(options_.length > 0
                        ? [
                              ui.select('model', 'Add a model', options_),
                              ui.button('add-model', 'Add model', ACTIONS.addModel),
                          ]
                        : []),
                ])
            );
        }

        if (state.models.length > 0) {
            children.push(ui.list(state.models.map((model) => ({ label: model }))));
            children.push({
                type: 'stack',
                direction: 'row',
                children: state.models.map((model, index) => ({
                    type: 'button',
                    // Index-based: a provider-qualified model id contains `/`,
                    // which the host's identifier validator forbids.
                    id: `remove-${index}`,
                    label: `Remove ${model}`,
                    action: `${ACTIONS.removePrefix}${index}`,
                    variant: 'secondary',
                })),
            });
            children.push({
                type: 'button',
                id: 'run',
                label: state.running ? 'Comparing…' : `Compare ${state.models.length} models`,
                action: ACTIONS.run,
                variant: 'primary',
                // Typing only updates the host field store, so enablement cannot
                // depend on plugin state; the submitted prompt is validated at
                // submit time instead.
                disabled: state.running,
            });
        }

        if (state.running) {
            children.push(
                ui.progress(state.results.length, {
                    max: state.models.length,
                    label: `Answers received: ${state.results.length}/${state.models.length}`,
                })
            );
        }

        for (const [index, result] of state.results.entries()) {
            children.push(resultNode(index, result));
        }

        if (state.results.length > 0) {
            children.push({
                type: 'table',
                caption:
                    `Attributed provider spend: $${summarizeSpendUsd(state.results).toFixed(4)} (separate from your OR3 plan` +
                    `${state.hostSpendLimitUsd === null ? '' : `; this session's host limit is $${state.hostSpendLimitUsd}`})`,
                columns: [
                    { key: 'model', label: 'Model' },
                    { key: 'status', label: 'Status' },
                    { key: 'completionTokens', label: 'Output tokens' },
                    { key: 'spend', label: 'Spend' },
                ],
                rows: comparisonTableRows(state.results),
            });
        }

        for (const failure of state.failures) {
            children.push(ui.text(`${failure.model}: ${failure.message}`));
        }

        if (state.chosenIndex !== null && state.results[state.chosenIndex]) {
            const chosen = state.results[state.chosenIndex];
            children.push(
                ui.box(
                    ui.text(`Chosen answer: ${chosen.label}`),
                    ui.row(
                        ui.button('continue-chat', 'Continue in chat', 'host.chat.continue', {
                            variant: 'primary',
                        }),
                        ui.button('create-document', 'Create document', 'host.document.create', {
                            variant: 'secondary',
                        })
                    )
                )
            );
        }

        if (state.results.length > 0 && !state.running) {
            children.push(ui.button('reset', 'Clear results', ACTIONS.reset));
        }

        contextRender({
            title: 'Model Compare',
            nodes: fitPortableView(
                [{ type: 'stack', direction: 'column', children }],
                'This comparison is too large to display safely. Use fewer models or a shorter prompt.'
            ),
        });
    }

    let contextRender = () => undefined;

    async function loadCatalog(context) {
        const catalog = await listHostModels(hostCall);
        if (!catalog.ok) {
            state.catalog = null;
            state.catalogError = `Model list unavailable: ${catalog.error.message}`;
            return;
        }
        state.catalog = catalog.value;
        const priced = catalog.value.models.filter((model) => model.priced).map((model) => model.id);
        // Defaults from settings, narrowed to what this host actually approves.
        const configured = await context.settings.get('defaultModels');
        const chosen = [];
        for (const model of parseDefaultModels(configured.ok ? configured.value : undefined)) {
            if (priced.includes(model) && !chosen.includes(model)) chosen.push(model);
        }
        state.models = chosen;
        // The default stays the plugin's own; both it and any saved setting are
        // clamped to the ceiling the host disclosed.
        const hostMax = catalog.value.limits.maxOutputTokens;
        const ceiling = hostMax > 0 ? Math.min(COMPARE_LIMITS.maxOutputTokens, hostMax) : COMPARE_LIMITS.maxOutputTokens;
        state.maxOutputTokens = Math.min(state.maxOutputTokens, ceiling);
        state.hostSpendLimitUsd = catalog.value.limits.spendLimitUsd > 0 ? catalog.value.limits.spendLimitUsd : null;
        const tokens = await context.settings.get('maxOutputTokens');
        if (tokens.ok && typeof tokens.value === 'number') {
            state.maxOutputTokens = Math.min(ceiling, Math.max(64, Math.trunc(tokens.value)));
        }
        const system = await context.settings.get('systemPrompt');
        if (system.ok && typeof system.value === 'string') state.systemPrompt = system.value;
    }

    async function run(context) {
        const normalized = normalizeCompareOptions({
            prompt: state.prompt,
            models: state.models,
            systemPrompt: state.systemPrompt,
            maxOutputTokens: state.maxOutputTokens,
        });
        if (!normalized.ok) {
            state.failures = [{ model: 'Request', message: normalized.message }];
            render();
            return;
        }
        const request = normalized.value;
        const prompt = buildComparisonPrompt(request);
        state.running = true;
        state.results = [];
        state.failures = [];
        state.chosenIndex = null;
        render();

        const completion = await Promise.all(
            request.models.map(async (model) => {
                // A transport failure is one model's failure, never the whole
                // comparison: the answers that did arrive stay visible.
                let answer;
                try {
                    answer = await completeWithHostModel(hostCall, {
                        model,
                        prompt,
                        maxOutputTokens: request.maxOutputTokens,
                    });
                } catch (error) {
                    answer = { ok: false, error: classifyFailure(error) };
                }
                if (!answer.ok) {
                    const failure = classifyFailure(answer.error);
                    state.failures.push({ model, message: failure.message });
                    observe({ kind: 'failure', model, code: failure.code });
                    render();
                    return null;
                }
                const result = {
                    model,
                    label: state.catalog?.models.find((entry) => entry.id === model)?.label ?? model,
                    status: 'ok',
                    text: answer.value.text,
                    completionTokens: answer.value.usage.completionTokens,
                    spendUsd: answer.value.usage.spendUsd,
                };
                state.results.push(result);
                observe({ kind: 'answer', model, spendUsd: result.spendUsd });
                render();
                return result;
            }),
        );
        state.running = false;
        observe({ kind: 'complete', answered: completion.filter(Boolean).length, failed: state.failures.length });
        render();
    }

    async function handleUiEvent(context, params) {
        const action = typeof params.action === 'string' ? params.action : '';
        const values = params.values && typeof params.values === 'object' ? params.values : {};

        if (action === ACTIONS.firstAction) {
            const incoming = params.context && typeof params.context === 'object' ? params.context : {};
            const content = typeof incoming.content === 'string' ? incoming.content : '';
            if (content) state.prompt = content;
            observe({ kind: 'first-action', hasContent: Boolean(content) });
            render();
            return content ? { ok: true, fieldValues: { prompt: state.prompt } } : { ok: true };
        }
        if (action === ACTIONS.reset) {
            reset(false);
            render();
            // Clear is a user-requested replacement: the host must reset the
            // editor field, not leave the cleared prompt visible.
            return { ok: true, fieldValues: { prompt: state.prompt } };
        }
        if (action === ACTIONS.addModel) {
            const model = typeof values.model === 'string' ? values.model : '';
            const priced = (state.catalog?.models ?? []).filter((entry) => entry.priced).map((entry) => entry.id);
            if (priced.includes(model) && !state.models.includes(model) && state.models.length < COMPARE_LIMITS.maxModels) {
                state.models.push(model);
            }
            if (typeof values.prompt === 'string') state.prompt = values.prompt;
            render();
            // Adding a model mirrors the prompt the user typed into plugin
            // state; the host owns the field, so it performs the replacement.
            return { ok: true, fieldValues: { prompt: state.prompt } };
        }
        if (action.startsWith(ACTIONS.removePrefix)) {
            const index = Number.parseInt(action.slice(ACTIONS.removePrefix.length), 10);
            if (Number.isInteger(index) && index >= 0 && index < state.models.length) {
                state.models.splice(index, 1);
            }
            render();
            return { ok: true };
        }
        if (action === ACTIONS.run) {
            if (typeof values.prompt === 'string') state.prompt = values.prompt;
            await run(context);
            return { ok: true };
        }
        if (action.startsWith(ACTIONS.choosePrefix)) {
            const index = Number.parseInt(action.slice(ACTIONS.choosePrefix.length), 10);
            state.chosenIndex = Number.isInteger(index) && index >= 0 && index < state.results.length ? index : null;
            render();
            return { ok: true };
        }
        if (action === 'host.chat.continue' || action === 'host.document.create') {
            const chosen = state.chosenIndex === null ? null : state.results[state.chosenIndex];
            if (!chosen) return { title: '', content: '' };
            return {
                title: `Compare: ${chosen.label}`,
                content: formatAnswerMarkdown({ prompt: state.prompt, model: chosen.label, text: chosen.text }),
            };
        }
        return { ok: true };
    }

    const definition = defineOr3Plugin({
        manifest: MODEL_COMPARE_MANIFEST,
        async setup(context) {
            context.features.require('or3-portable-client-v1');
            contextRender = (view) => context.render(view);
            context.onRequest(UI_EVENT_REQUEST, (params) => handleUiEvent(context, params));
            await loadCatalog(context);
            render();
            context.logger.info('Model Compare ready');
        },
    });
    return { definition, client, state };
}

export default (() => {
    const { definition, client } = createModelCompare();
    return createPortablePlugin(definition, { client });
})();
