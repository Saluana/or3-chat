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
    PROMPT_LIMITS,
    buildPreview,
    classifyFailure,
    fitPortableView,
    migratePresetStore,
    parseTemplate,
    presetStore,
    removePreset,
    renderTemplate,
    storageFailureCopy,
    upsertPreset,
} from './lib/prompt.mjs';

/**
 * Prompt Workbench
 *
 * Reusable prompt variables → preview → run → versioned presets. The preview and
 * the executed prompt come from the same render function, and presets are data
 * with a version so an update can migrate them instead of losing them.
 */

export const PROMPT_WORKBENCH_MANIFEST = Object.freeze(manifest);

const UI_EVENT_REQUEST = 'runtime.ui-event';
const PRESET_STORAGE_KEY = 'presets';

/**
 * Variable field ids are namespaced so a placeholder named `template`, `model`
 * or `presetName` cannot collide with a host control of the same action, and a
 * name beginning with `_` stays a valid host identifier.
 */
function variableFieldId(name) {
    return `variable:${name}`;
}

const ACTIONS = Object.freeze({
    preview: 'workbench.preview',
    run: 'workbench.run',
    savePreset: 'workbench.save-preset',
    loadPrefix: 'workbench.load-preset:',
    deletePrefix: 'workbench.delete-preset:',
    firstAction: 'host.first-action.run',
});

export function createPromptWorkbench(options = {}) {
    const client = options.client ?? createPortableClient();
    const hostCall = (method, params, callOptions) => client.call(method, params, callOptions);
    const observe = options.observe ?? (() => undefined);
    const state = {
        template: '',
        values: {},
        variableFields: [],
        preview: '',
        previewMissing: [],
        presets: [],
        migrated: false,
        models: [],
        model: '',
        modelPrices: {},
        hostSpendLimitUsd: null,
        hostMaxOutputTokens: null,
        catalogConfigured: false,
        output: null,
        failures: [],
        running: false,
    };

    let contextRender = () => undefined;

    function refreshVariables() {
        const parsed = parseTemplate(state.template);
        state.variableFields = parsed.ok ? parsed.value.variables : [];
        for (const name of state.variableFields) {
            if (!Object.hasOwn(state.values, name)) state.values[name] = '';
        }
        for (const name of Object.keys(state.values)) {
            if (!state.variableFields.includes(name)) delete state.values[name];
        }
    }

    /** Apply a submitted form: template first, then the variables it declares. */
    function applyFormValues(values) {
        if (typeof values.template === 'string') state.template = values.template;
        refreshVariables();
        for (const name of state.variableFields) {
            const value = values[variableFieldId(name)];
            if (typeof value === 'string') state.values[name] = value;
        }
    }

    /** The variable fields as the host renders them, for host-side replacement. */
    function variableFieldValues() {
        return Object.fromEntries(
            state.variableFields.map((name) => [variableFieldId(name), state.values[name] ?? '']),
        );
    }

    function computePreview() {
        const preview = buildPreview({ template: state.template, values: state.values });
        if (!preview.ok) {
            state.preview = '';
            state.previewMissing = [];
            return preview;
        }
        state.preview = preview.value.text;
        state.previewMissing = preview.value.missing;
        return preview;
    }

    function render() {
        const children = [];
        if (!state.catalogConfigured) {
            children.push(
                ui.text(
                    'You can preview prompts now. Ask an administrator to choose a model before running them.'
                )
            );
        }

        children.push(
            ui.form('workbench', [
                ui.textarea('template', 'Prompt template', {
                    value: state.template,
                    rows: 8,
                    required: true,
                    description: 'Write variables as {{name}}; they are substituted literally.',
                }),
            ])
        );

        if (state.variableFields.length > 0) {
            children.push(
                ui.form(
                    'variables',
                    state.variableFields.map((name) =>
                        ui.textField(variableFieldId(name), name, { value: state.values[name] ?? '' })
                    )
                )
            );
        }

        // The model selector sits in its own form; the run button deliberately
        // stays outside every form so the host submits the whole field store
        // (template, variables and model) with it.
        if (state.models.length > 0) {
            children.push(
                ui.form('model', [
                    ui.select(
                        'model',
                        'Model',
                        state.models.map((id) => ({
                            value: id,
                            label: state.modelPrices[id] ? `${id} · ${state.modelPrices[id]}` : id,
                        })),
                        {
                            value: state.model,
                            description:
                                state.hostSpendLimitUsd === null
                                    ? 'Model calls are billed by the provider and attributed to this plugin.'
                                    : `Calls are billed by the provider and attributed to this plugin; this session's host limit is $${state.hostSpendLimitUsd}.`,
                        }
                    ),
                ])
            );
        }

        children.push(
            ui.row(
                ui.button('preview', 'Update preview', ACTIONS.preview),
                ...(state.models.length > 0
                    ? [
                          ui.button('run', state.running ? 'Running…' : 'Run with AI', ACTIONS.run, {
                              variant: 'primary',
                              disabled: state.running,
                          }),
                      ]
                    : [])
            )
        );

        if (state.preview) {
            children.push(ui.text('Preview (exactly what runs):'));
            children.push(ui.result('Prompt', state.preview));
        }
        if (state.previewMissing.length > 0) {
            children.push(ui.text(`Missing values: ${state.previewMissing.join(', ')}`));
        }

        if (state.output) {
            children.push(ui.text(`Answer · ${state.output.model} · $${state.output.spendUsd.toFixed(4)}`));
            children.push(ui.markdown(state.output.text));
            children.push(
                ui.row(
                    ui.button('continue-chat', 'Continue in chat', 'host.chat.continue', { variant: 'primary' }),
                    ui.button('create-document', 'Create document', 'host.document.create')
                )
            );
        }
        for (const failure of state.failures) {
            children.push(ui.text(failure.message));
        }

        children.push(ui.form('preset', [ui.textField('presetName', 'Preset name', { value: '' })]));
        // Outside the form: the host submits the whole field store with it, so
        // Save preset sees the template currently in the editor instead of only
        // the preset-name form's fields.
        children.push(ui.row(ui.button('save-preset', 'Save preset', ACTIONS.savePreset)));
        if (state.migrated) {
            children.push(ui.text('Stored presets from an older version were reset.'));
        }
        if (state.presets.length > 0) {
            children.push(ui.list(state.presets.map((preset) => ({ label: preset.name }))));
            children.push({
                type: 'stack',
                direction: 'column',
                children: state.presets.flatMap((preset) => [
                    ui.button(
                        `load-${preset.slug}`,
                        `Load ${preset.name}`,
                        `${ACTIONS.loadPrefix}${preset.slug}`
                    ),
                    ui.button(
                        `delete-${preset.slug}`,
                        `Delete ${preset.name}`,
                        `${ACTIONS.deletePrefix}${preset.slug}`,
                        { variant: 'secondary' }
                    ),
                ]),
            });
        }

        contextRender({
            title: 'Prompt Workbench',
            nodes: fitPortableView(
                [{ type: 'stack', direction: 'column', children }],
                'This view is too large to display safely. Shorten the template or its variable values and try again.'
            ),
        });
    }

    async function loadState(context) {
        const catalog = await listHostModels(hostCall);
        if (catalog.ok) {
            state.catalogConfigured = catalog.value.configured;
            state.models = catalog.value.models.filter((model) => model.priced).map((model) => model.id);
            state.modelPrices = Object.fromEntries(
                catalog.value.models
                    .filter((model) => model.priced)
                    .map((model) => [model.id, `$${model.promptPerMillion}/$${model.completionPerMillion} per M`]),
            );
            state.hostSpendLimitUsd = catalog.value.limits.spendLimitUsd > 0 ? catalog.value.limits.spendLimitUsd : null;
            state.hostMaxOutputTokens = catalog.value.limits.maxOutputTokens > 0 ? catalog.value.limits.maxOutputTokens : null;
            state.model = state.models[0] ?? '';
        }
        const stored = await context.storage.get(PRESET_STORAGE_KEY);
        const migrated = migratePresetStore(stored.ok ? stored.value : undefined);
        state.presets = migrated.presets;
        state.migrated = migrated.migrated && migrated.presets.length === 0;
        const template = await context.settings.get('defaultTemplate');
        if (template.ok && typeof template.value === 'string' && template.value.trim().length > 0) {
            state.template = template.value;
            refreshVariables();
            computePreview();
        }
    }

    /** Persist presets, reporting a refusal instead of pretending success. */
    async function persistPresets(context) {
        const saved = await context.storage.set(PRESET_STORAGE_KEY, presetStore(state.presets));
        if (!saved.ok) return { ok: false, message: storageFailureCopy(saved.error) };
        return { ok: true };
    }

    async function run(context) {
        const preview = computePreview();
        if (!preview.ok) {
            state.failures = [{ message: preview.message }];
            render();
            return;
        }
        if (preview.value.missing.length > 0) {
            state.failures = [{ message: `Fill these values first: ${preview.value.missing.join(', ')}` }];
            render();
            return;
        }
        if (!state.model) {
            state.failures = [{ message: 'No models are available for this app yet.' }];
            render();
            return;
        }
        state.running = true;
        state.failures = [];
        state.output = null;
        render();
        const answer = await completeWithHostModel(hostCall, {
            model: state.model,
            prompt: preview.value.text,
            maxOutputTokens: runOutputCeiling(state),
        }).catch((error) => ({ ok: false, error: classifyFailure(error) }));
        state.running = false;
        if (!answer.ok) {
            const failure = classifyFailure(answer.error);
            state.failures = [{ message: failure.message }];
            observe({ kind: 'failure', code: failure.code });
            render();
            return;
        }
        state.output = {
            model: answer.value.model,
            text: answer.value.text,
            spendUsd: answer.value.usage.spendUsd,
        };
        observe({ kind: 'run', spendUsd: state.output.spendUsd });
        render();
    }

    async function handleUiEvent(context, params) {
        const action = typeof params.action === 'string' ? params.action : '';
        const values = params.values && typeof params.values === 'object' ? params.values : {};

        if (action === ACTIONS.firstAction) {
            const incoming = params.context && typeof params.context === 'object' ? params.context : {};
            if (typeof incoming.content === 'string' && incoming.content.length > 0) {
                state.values.selection = incoming.content;
                const seededTemplate = !state.template;
                if (seededTemplate) {
                    state.template = 'Summarize the following selection in {{style}} style:\n\n{{selection}}';
                }
                refreshVariables();
                computePreview();
                render();
                // Context replacement is a user-requested load: the host must
                // overwrite the editor fields, not leave stale typing in place.
                // Only fields the action actually changed are replaced, so an
                // edited template is not discarded when one exists.
                const replacements = seededTemplate ? { template: state.template } : {};
                if (state.variableFields.includes('selection')) {
                    replacements[variableFieldId('selection')] = state.values.selection ?? '';
                }
                return { ok: true, fieldValues: replacements };
            }
            render();
            return { ok: true };
        }
        if (action === ACTIONS.preview) {
            applyFormValues(values);
            const preview = computePreview();
            state.failures = preview.ok ? [] : [{ message: preview.message }];
            render();
            return { ok: true };
        }
        if (action === ACTIONS.run) {
            applyFormValues(values);
            if (typeof values.model === 'string' && state.models.includes(values.model)) {
                state.model = values.model;
            }
            await run(context);
            return { ok: true };
        }
        if (action === ACTIONS.savePreset) {
            // The host submits the whole field store with a button outside every
            // form; fall back to plugin state for hosts that submit only a form.
            const template = typeof values.template === 'string' ? values.template : state.template;
            state.template = template;
            const upserted = upsertPreset(state.presets, {
                name: typeof values.presetName === 'string' ? values.presetName : '',
                template,
            });
            if (!upserted.ok) {
                state.failures = [{ message: upserted.message }];
            } else {
                // Commit the UI only after storage accepted the write: a preset
                // that cannot persist must not appear saved.
                const previous = state.presets;
                state.presets = upserted.value;
                const persisted = await persistPresets(context);
                if (!persisted.ok) {
                    state.presets = previous;
                    state.failures = [{ message: persisted.message }];
                } else {
                    state.failures = [];
                    observe({ kind: 'preset-saved', total: state.presets.length });
                }
            }
            render();
            return { ok: true };
        }
        if (action.startsWith(ACTIONS.loadPrefix)) {
            const slug = action.slice(ACTIONS.loadPrefix.length);
            const preset = state.presets.find((entry) => entry.slug === slug);
            if (preset) {
                state.template = preset.template;
                refreshVariables();
                computePreview();
                render();
                // The host replaces the editor and variable fields explicitly:
                // a declarative re-render alone would leave dirty values typed
                // over the preset.
                return { ok: true, fieldValues: { template: state.template, ...variableFieldValues() } };
            }
            render();
            return { ok: true };
        }
        if (action.startsWith(ACTIONS.deletePrefix)) {
            const previous = state.presets;
            state.presets = removePreset(state.presets, action.slice(ACTIONS.deletePrefix.length));
            const persisted = await persistPresets(context);
            if (!persisted.ok) {
                state.presets = previous;
                state.failures = [{ message: persisted.message }];
            } else {
                state.failures = [];
            }
            render();
            return { ok: true };
        }
        if (action === 'host.chat.continue' || action === 'host.document.create') {
            if (!state.output) return { title: '', content: '' };
            return {
                title: 'Prompt run',
                content: `## ${state.template.split(/\r?\n/)[0].slice(0, 100)}\n\n${state.output.text.trim()}`,
            };
        }
        return { ok: true };
    }

    const definition = defineOr3Plugin({
        manifest: PROMPT_WORKBENCH_MANIFEST,
        async setup(context) {
            context.features.require('or3-portable-client-v1');
            contextRender = (view) => context.render(view);
            context.onRequest(UI_EVENT_REQUEST, (params) => handleUiEvent(context, params));
            await loadState(context);
            render();
            context.logger.info('Prompt Workbench ready');
        },
    });
    return { definition, client, state, renderTemplate };
}

/** The plugin's default, clamped to the host's disclosed ceiling when there is one. */
function runOutputCeiling(state) {
    const hostMax = state.hostMaxOutputTokens;
    if (typeof hostMax === 'number' && hostMax > 0) {
        return Math.min(PROMPT_LIMITS.maxOutputTokens, hostMax);
    }
    return PROMPT_LIMITS.defaultOutputTokens;
}

export default (() => {
    const { definition, client } = createPromptWorkbench();
    return createPortablePlugin(definition, { client });
})();
