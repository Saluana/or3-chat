import { getVisibleWizardFields } from '~~/shared/cloud/wizard/fields';
import { buildConnectionRequest } from '~~/shared/cloud/wizard/connection-request';
import { computed, ref, watch } from 'vue';
import {
    applySkippedAdvancedDefaults,
    createDefaultAnswers,
    normalizeAdvancedToggles,
} from '~~/shared/cloud/wizard/catalog';
import { generateAdminPassword } from '~~/shared/cloud/wizard/admin-dashboard';
import { validateSupabaseProviders } from '~~/shared/cloud/wizard/supabase-validation';
import { createWizardValidationIssues } from '~~/shared/cloud/wizard/validation-issues';
import { getWizardSteps } from '~~/shared/cloud/wizard/steps';
import type {
    WizardAnswers,
    WizardApplyResult,
    WizardConnectionTestResult,
    WizardDeployResult,
    WizardSession,
    WizardStep,
    WizardValidationResult,
} from '~~/shared/cloud/wizard/types';

type SessionResponse = {
    session: WizardSession;
    wizardToken?: string;
};

function hasSession(response?: Partial<SessionResponse> | null): response is SessionResponse {
    return Boolean(response?.session?.id);
}

type TestConnectionResponse = {
    result: WizardConnectionTestResult;
};

type DeployResponse = {
    ok: boolean;
    validation: WizardValidationResult;
    applyResult?: WizardApplyResult;
    deployResult?: WizardDeployResult;
};

type FieldErrorMap = Partial<Record<keyof WizardAnswers, string>>;

const STEP_STORAGE_KEY = 'or3:wizard:step-id';
const SESSION_STORAGE_KEY = 'or3:wizard:session-id';
const WIZARD_TOKEN_KEY = 'or3:wizard:token';
const SAVE_TIMEOUT_MS = 15_000;
const RECONCILE_TIMEOUT_MS = 5_000;
const SESSION_LOAD_TIMEOUT_MS = 15_000;
const CONNECTION_TEST_TIMEOUT_MS = 25_000;

class WizardRequestTimeoutError extends Error {
    constructor() {
        super('Request timed out.');
        this.name = 'TimeoutError';
    }
}

function isTimeoutError(error: unknown): boolean {
    return error instanceof Error && (error.name === 'TimeoutError' || error instanceof WizardRequestTimeoutError);
}

function sameAnswerValue(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
    }
    return false;
}

function patchMatchesAnswers(
    patch: Partial<WizardAnswers>,
    answers: Partial<WizardAnswers>
): boolean {
    const keys = Object.keys(patch) as (keyof WizardAnswers)[];
    return keys.every((key) => sameAnswerValue(answers[key], patch[key]));
}

function normalizeAnswers(input: Partial<WizardAnswers>): WizardAnswers {
    const defaults = createDefaultAnswers({
        instanceDir: input.instanceDir ?? '/',
        envFile: input.envFile,
        presetName: input.presetName,
    });
    return applySkippedAdvancedDefaults(
        normalizeAdvancedToggles({
            ...defaults,
            ...input,
        })
    );
}

function isStepVisible(step: WizardStep, answers: WizardAnswers): boolean {
    if (step.id === 'review') return true;
    if (step.canSkip?.(answers)) return false;
    return getVisibleWizardFields(step, answers).length > 0;
}

function randomSecret(length = 32): string {
    const alphabet =
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const bytes = new Uint8Array(Math.max(1, Math.trunc(length)));
    globalThis.crypto.getRandomValues(bytes);
    let value = '';
    for (const byte of bytes) {
        value += alphabet[byte % alphabet.length];
    }
    return value;
}

function toComparableValue(value: unknown): string {
    if (Array.isArray(value)) return value.join(',');
    if (value === undefined || value === null) return '';
    return String(value);
}

function getSessionStorageItem(key: string): string | null {
    if (!import.meta.client) return null;
    try {
        const scopedKey = getScopedSessionStorageKey(key);
        const scopedValue = globalThis.sessionStorage.getItem(scopedKey);
        if (scopedValue !== null) {
            return scopedValue;
        }
        if (key === WIZARD_TOKEN_KEY && scopedKey !== key) {
            return globalThis.sessionStorage.getItem(key);
        }
        return null;
    } catch {
        return null;
    }
}

function setSessionStorageItem(key: string, value: string): void {
    if (!import.meta.client) return;
    try {
        const scopedKey = getScopedSessionStorageKey(key);
        globalThis.sessionStorage.setItem(scopedKey, value);
        if (key === WIZARD_TOKEN_KEY && scopedKey !== key) {
            globalThis.sessionStorage.setItem(key, value);
        }
    } catch {
        // Session storage is optional.
    }
}

function removeSessionStorageItem(key: string): void {
    if (!import.meta.client) return;
    try {
        const scopedKey = getScopedSessionStorageKey(key);
        globalThis.sessionStorage.removeItem(scopedKey);
        if (key === WIZARD_TOKEN_KEY && scopedKey !== key) {
            globalThis.sessionStorage.removeItem(key);
        }
    } catch {
        // Session storage is optional.
    }
}

function getWizardTokenFromLocation(): string | null {
    if (!import.meta.client) return null;
    const token = new URL(globalThis.location.href).searchParams.get('token');
    if (!token) return null;
    const trimmed = token.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function getWizardInstanceDirFromLocation(): string | null {
    if (!import.meta.client) return null;
    const instanceDir = new URL(globalThis.location.href).searchParams.get('instanceDir');
    if (!instanceDir) return null;
    const trimmed = instanceDir.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function getWizardBootstrapQuery(): Record<string, string> | undefined {
    if (!import.meta.client) return undefined;
    const search = new URL(globalThis.location.href).searchParams;
    const allowedKeys = [
        'instanceDir',
        'presetName',
        'packageManager',
        'deploymentTarget',
        'dockerExposure',
        'publicDomain',
        'wizardMode',
        'cloudSetupEntry',
    ] as const;
    const query: Record<string, string> = {};
    for (const key of allowedKeys) {
        const value = search.get(key)?.trim();
        if (value) query[key] = value;
    }
    return Object.keys(query).length > 0 ? query : undefined;
}

function getScopedSessionStorageKey(key: string): string {
    if (!import.meta.client) return key;
    const token = getWizardTokenFromLocation();
    if (token) {
        return `${key}:${token}`;
    }
    const instanceDir = getWizardInstanceDirFromLocation();
    if (instanceDir) {
        return `${key}:${instanceDir}`;
    }
    return key;
}

/** JSON fetch for the wizard API; a failure carries the server's `data`. */
async function wizardFetch<T>(
    path: string,
    options: {
        method?: string;
        headers?: Record<string, string>;
        body?: unknown;
        query?: Record<string, string>;
        signal?: AbortSignal;
        timeoutMs?: number;
    } = {}
): Promise<T> {
    const url = new URL(path, globalThis.location.origin);
    for (const [key, value] of Object.entries(options.query ?? {})) {
        url.searchParams.set(key, value);
    }
    const controller = new AbortController();
    const external = options.signal;
    const onExternalAbort = () => controller.abort(external?.reason);
    if (external) {
        if (external.aborted) {
            controller.abort(external.reason);
        } else {
            external.addEventListener('abort', onExternalAbort, { once: true });
        }
    }
    const timer =
        options.timeoutMs !== undefined
            ? setTimeout(() => {
                  controller.abort(new WizardRequestTimeoutError());
              }, options.timeoutMs)
            : undefined;
    try {
        const hasBody = options.body !== undefined;
        const response = await fetch(url, {
            method: options.method ?? 'GET',
            headers: {
                ...options.headers,
                ...(hasBody ? { 'content-type': 'application/json' } : {}),
            },
            body: hasBody ? JSON.stringify(options.body) : undefined,
            signal: controller.signal,
        });
        let payload: { message?: string; statusMessage?: string; data?: unknown } | undefined;
        try {
            payload = (await new Promise((resolveJson, rejectJson) => {
                if (controller.signal.aborted) {
                    void response.body?.cancel().catch(() => {});
                    rejectJson(controller.signal.reason ?? new DOMException('Aborted', 'AbortError'));
                    return;
                }
                const onAbort = () => {
                    void response.body?.cancel().catch(() => {});
                    rejectJson(controller.signal.reason ?? new DOMException('Aborted', 'AbortError'));
                };
                controller.signal.addEventListener('abort', onAbort, { once: true });
                response.json().then(
                    (value) => {
                        controller.signal.removeEventListener('abort', onAbort);
                        resolveJson(value);
                    },
                    (err) => {
                        controller.signal.removeEventListener('abort', onAbort);
                        rejectJson(err);
                    }
                );
            })) as {
                message?: string;
                statusMessage?: string;
                data?: unknown;
            };
        } catch (error) {
            if (isTimeoutError(controller.signal.reason)) throw controller.signal.reason;
            if (controller.signal.aborted || response.ok) throw error;
        }
        if (!response.ok) {
            throw Object.assign(
                new Error(payload?.message || payload?.statusMessage || `HTTP ${response.status}`),
                { data: payload?.data, statusCode: response.status }
            );
        }
        return payload as T;
    } catch (error) {
        if (isTimeoutError(controller.signal.reason)) throw controller.signal.reason;
        throw error;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        external?.removeEventListener('abort', onExternalAbort);
    }
}

function normalizeErrorMessage(error: unknown): string {
    if (typeof error === 'string') return error;
    if (error instanceof Error) return error.message;
    return 'Unknown error';
}

function isWizardValidationResult(value: unknown): value is WizardValidationResult {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Partial<WizardValidationResult>;
    return (
        Array.isArray(candidate.errors) &&
        Array.isArray(candidate.issues) &&
        Array.isArray(candidate.warnings)
    );
}

function extractDeployErrorPayload(error: unknown): DeployResponse | null {
    if (!error || typeof error !== 'object') return null;

    const container = error as {
        data?: unknown;
        response?: { _data?: unknown };
    };

    const candidates: unknown[] = [
        container.data,
        container.response?._data,
    ];

    for (const candidate of candidates) {
        if (!candidate || typeof candidate !== 'object') continue;
        const direct = candidate as Partial<DeployResponse> & { data?: unknown };

        if (isWizardValidationResult(direct.validation)) {
            return {
                ok: Boolean(direct.ok),
                validation: direct.validation,
                applyResult: direct.applyResult,
                deployResult: direct.deployResult,
            };
        }

        const nested = direct.data as Partial<DeployResponse> | undefined;
        if (nested && isWizardValidationResult(nested.validation)) {
            return {
                ok: Boolean(nested.ok),
                validation: nested.validation,
                applyResult: nested.applyResult,
                deployResult: nested.deployResult,
            };
        }
    }

    return null;
}

function wizardFetchHeaders(): Record<string, string> {
    const token = getSessionStorageItem(WIZARD_TOKEN_KEY) ?? getWizardTokenFromLocation();
    if (token) return { 'x-wizard-token': token };
    return {};
}

async function shutdownWizardUiBestEffort(): Promise<void> {
    try {
        await wizardFetch('/api/wizard/shutdown', {
            method: 'POST',
            headers: wizardFetchHeaders(),
            signal: AbortSignal.timeout(3000),
        });
    } catch {
        // Best effort only.
    }
}

async function redirectToAccessUrl(accessUrl?: string): Promise<void> {
    if (!import.meta.client) return;
    if (!accessUrl) return;
    // runWizardDeploy has already verified OR3 health from the wizard server.
    await shutdownWizardUiBestEffort();
    globalThis.location.assign(accessUrl);
}

export function useWizardSession() {
    const session = ref<WizardSession | null>(null);
    const currentStepId = ref('target');
    const visitedStepIds = ref<string[]>([]);
    const fieldErrors = ref<FieldErrorMap>({});
    const invalidStepIds = ref<string[]>([]);
    const validationErrors = ref<string[]>([]);
    const validationWarnings = ref<string[]>([]);
    const statusMessage = ref('');
    const stepSaveMessage = ref('');
    const deployResponse = ref<DeployResponse | null>(null);
    const connectionResult = ref<WizardConnectionTestResult | null>(null);
    const initState = ref<'pending' | 'ready' | 'failed'>('pending');
    const isLoading = computed(() => initState.value === 'pending');
    let initializing = false;
    const isSaving = ref(false);
    const isDeploying = ref(false);
    const isTestingConnection = ref(false);
    let connectionCheck: AbortController | undefined;
    let modeEdited = false;
    let pendingTarget: { submitted: WizardSession; requestId: string } | undefined;

    function invalidateConnectionCheck() {
        connectionCheck?.abort();
        connectionCheck = undefined;
        connectionResult.value = null;
        isTestingConnection.value = false;
    }

    watch(currentStepId, invalidateConnectionCheck, { flush: 'sync' });

    const answers = computed<WizardAnswers>(() =>
        normalizeAnswers(session.value?.answers ?? {})
    );

    const allSteps = computed<WizardStep[]>(() => getWizardSteps(answers.value));

    const visibleSteps = computed<WizardStep[]>(() =>
        allSteps.value.filter((step) => isStepVisible(step, answers.value))
    );

    const stepIndexMap = computed(() => {
        const map = new Map<string, number>();
        visibleSteps.value.forEach((step, index) => map.set(step.id, index));
        return map;
    });

    const currentStep = computed<WizardStep | null>(() => {
        const active = visibleSteps.value.find((step) => step.id === currentStepId.value);
        return active ?? visibleSteps.value[0] ?? null;
    });

    const hasPreviousStep = computed(() => {
        const active = currentStep.value;
        if (!active) return false;
        const index = stepIndexMap.value.get(active.id) ?? 0;
        return index > 0;
    });

    const hasNextStep = computed(() => {
        const active = currentStep.value;
        if (!active) return false;
        const index = stepIndexMap.value.get(active.id) ?? 0;
        return index < visibleSteps.value.length - 1;
    });

    function markStepVisited(stepId: string): void {
        if (!visitedStepIds.value.includes(stepId)) {
            visitedStepIds.value = [...visitedStepIds.value, stepId];
        }
    }

    function clearValidationState(): void {
        fieldErrors.value = {};
        invalidStepIds.value = [];
        validationErrors.value = [];
        validationWarnings.value = [];
    }

    function clearStatus(): void {
        statusMessage.value = '';
        deployResponse.value = null;
        connectionResult.value = null;
    }

    function findStepIdForField(fieldKey: keyof WizardAnswers): string | null {
        for (const step of visibleSteps.value) {
            const hasField = getVisibleWizardFields(step, answers.value).some(
                (field) => field.key === fieldKey
            );
            if (hasField) return step.id;
        }
        return null;
    }

    function updateAnswer<TKey extends keyof WizardAnswers>(
        key: TKey,
        value: WizardAnswers[TKey]
    ): void {
        if (!session.value) return;
        if (!Object.is(session.value.answers[key], value)) {
            invalidateConnectionCheck();
            if (key === 'wizardMode') modeEdited = true;
        }

        session.value = {
            ...session.value,
            updatedAt: new Date().toISOString(),
            answers: {
                ...session.value.answers,
                [key]: value,
            },
        };

        const nextErrors = { ...fieldErrors.value };
        delete nextErrors[key];
        // A connection mode change can make the existing URL valid.
        if (key === 'supabaseConnection') delete nextErrors.supabaseUrl;
        if (key === 'postgresConnection') delete nextErrors.postgresDatabaseUrl;
        if (key === 'storageEnabled' || key === 'storageProvider') delete nextErrors.syncEnabled;
        fieldErrors.value = nextErrors;

        const stepId = findStepIdForField(key);
        if (stepId) {
            invalidStepIds.value = invalidStepIds.value.filter((id) => id !== stepId);
        }
    }

    function generateSecureKey(key: keyof WizardAnswers, length = 48): void {
        const nextValue =
            key === 'adminPassword' ||
            key === 'basicAuthBootstrapPassword'
                ? generateAdminPassword(length)
                : randomSecret(length);
        updateAnswer(key, nextValue as WizardAnswers[keyof WizardAnswers]);
    }

    /**
     * UX: empty required secrets auto-generate (matches CLI "press Enter").
     * Returns keys that were filled so callers can include them in the PATCH.
     */
    function fillEmptyRequiredSecrets(
        steps: WizardStep[]
    ): Partial<WizardAnswers> {
        const patch: Partial<WizardAnswers> = {};
        // Include skipped/advanced fields so auto-generated secrets still fill
        // when the core path hides them.
        const secretSteps =
            steps.length > 0 ? getWizardSteps(answers.value) : steps;
        for (const step of secretSteps) {
            for (const field of step.fields) {
                if (
                    !field.secret ||
                    !field.required ||
                    field.autoGenerate === false
                ) {
                    continue;
                }
                const current = answers.value[field.key];
                if (typeof current === 'string' && current.trim().length > 0) {
                    continue;
                }
                if (current != null && typeof current !== 'string') continue;
                const nextValue =
                    field.key === 'adminPassword' ||
                    field.key === 'basicAuthBootstrapPassword'
                        ? generateAdminPassword(24)
                        : randomSecret(48);
                updateAnswer(
                    field.key,
                    nextValue as WizardAnswers[keyof WizardAnswers]
                );
                patch[field.key] = nextValue as never;
            }
        }
        return patch;
    }

    function buildPatchFromStep(step: WizardStep): Partial<WizardAnswers> {
        const patch: Partial<WizardAnswers> = {};
        for (const field of getVisibleWizardFields(step, answers.value)) {
            if (field.key === 'wizardMode' && !modeEdited) continue;
            const value = answers.value[field.key];
            if (value !== undefined) {
                patch[field.key] = value as never;
            }
        }
        return patch;
    }

    function applyServerSession(
        submitted: WizardSession,
        nextSession: WizardSession
    ): boolean {
        // Inputs remain editable on slow connections. Keep the server's
        // computed defaults, but never advance past a newer local edit.
        if (!session.value || session.value.id !== submitted.id) return false;
        if (pendingTarget?.submitted === submitted) {
            pendingTarget = undefined;
            modeEdited = session.value.answers.wizardMode !== submitted.answers.wizardMode;
        }
        if (session.value !== submitted) {
            const current = session.value.answers;
            const keys = Object.keys(current) as (keyof WizardAnswers)[];
            const changed = keys.filter(key => !Object.is(current[key], submitted.answers[key]));
            if (changed.length) {
                const mergedAnswers = { ...nextSession.answers };
                for (const key of changed) mergedAnswers[key] = current[key] as never;
                session.value = { ...nextSession, answers: mergedAnswers };
                const editNotice = 'You edited this step while it was saving. Select Continue to save your changes.';
                if (currentStepId.value === 'review') statusMessage.value = editNotice;
                else stepSaveMessage.value = editNotice;
                return false;
            }
        }
        session.value = nextSession;
        setSessionStorageItem(SESSION_STORAGE_KEY, nextSession.id);
        return true;
    }

    async function persistAnswerPatch(
        patch: Partial<WizardAnswers>,
        requestId?: string
    ): Promise<boolean> {
        if (isSaving.value) return false;
        if (!session.value || Object.keys(patch).length === 0) return true;
        const submitted = session.value;
        stepSaveMessage.value = '';

        isSaving.value = true;
        try {
            const response = await wizardFetch<SessionResponse>('/api/wizard/session', {
                method: 'PATCH',
                headers: wizardFetchHeaders(),
                body: {
                    sessionId: submitted.id,
                    requestId,
                    patch,
                },
                timeoutMs: SAVE_TIMEOUT_MS,
            });
            if (!hasSession(response)) throw new Error('Setup session unavailable.');
            return applyServerSession(submitted, response.session);
        } catch (error) {
            if (isTimeoutError(error)) {
                try {
                    const reconciled = await wizardFetch<SessionResponse>('/api/wizard/session', {
                        headers: wizardFetchHeaders(),
                        query: { sessionId: submitted.id },
                        timeoutMs: RECONCILE_TIMEOUT_MS,
                    });
                    if (
                        hasSession(reconciled) &&
                        reconciled.session.id === submitted.id &&
                        (requestId
                            ? reconciled.session.metadata.lastRequestId === requestId
                            : patchMatchesAnswers(patch, reconciled.session.answers))
                    ) {
                        return applyServerSession(submitted, reconciled.session);
                    }
                } catch {
                    // Fall through to the timeout notice without replaying the write.
                }
            }
            const message = isTimeoutError(error)
                ? 'Saving timed out. Check your connection and try again.'
                : error instanceof TypeError
                  ? 'Couldn’t confirm the save. Check your connection and try again.'
                  : `Couldn’t save this step. ${normalizeErrorMessage(error)}`;
            if (currentStepId.value === 'review') statusMessage.value = message;
            else stepSaveMessage.value = message;
            return false;
        } finally {
            isSaving.value = false;
        }
    }

    async function saveStep(step = currentStep.value): Promise<boolean> {
        if (isSaving.value) return false;
        if (!session.value || !step) return true;
        if (step.id === 'target') {
            // Each edit replaces the session object. An unchanged retry keeps
            // its ID, even when both the PATCH response and the GET were lost.
            // Only the server knows which credentials belong to this file.
            if (pendingTarget?.submitted !== session.value) {
                pendingTarget = { submitted: session.value, requestId: globalThis.crypto.randomUUID() };
            }
            return persistAnswerPatch(buildPatchFromStep(step), pendingTarget.requestId);
        }
        const generated = fillEmptyRequiredSecrets([step]);
        return persistAnswerPatch({
            ...generated,
            ...buildPatchFromStep(step),
        });
    }

    function validateStepFields(step: WizardStep): boolean {
        const errors: FieldErrorMap = {};
        const fields = getVisibleWizardFields(step, answers.value);
        if (step.id === 'providers' || step.id.startsWith('provider-')) {
            const messages: string[] = [];
            validateSupabaseProviders(answers.value, messages);
            for (const issue of createWizardValidationIssues(messages)) {
                if (issue.stepId === step.id && issue.field && fields.some(field => field.key === issue.field)) {
                    errors[issue.field] = issue.message;
                }
            }
        }
        for (const field of fields) {
            const error = field.validate?.(answers.value[field.key] as never, answers.value);
            if (error) errors[field.key] = error;
        }
        if (Object.keys(errors).length === 0) {
            statusMessage.value = '';
            return true;
        }
        fieldErrors.value = { ...fieldErrors.value, ...errors };
        invalidStepIds.value = [...new Set([...invalidStepIds.value, step.id])];
        statusMessage.value = 'Check the highlighted fields before continuing.';
        return false;
    }

    function getFurthestVisitedIndex(): number {
        let maxIndex = -1;
        for (const stepId of visitedStepIds.value) {
            const index = stepIndexMap.value.get(stepId);
            if (index !== undefined) {
                maxIndex = Math.max(maxIndex, index);
            }
        }
        return maxIndex;
    }

    function canNavigateToStep(stepId: string): boolean {
        if (isSaving.value || isDeploying.value) return false;
        const targetIndex = stepIndexMap.value.get(stepId);
        if (targetIndex === undefined) return false;
        if (visitedStepIds.value.includes(stepId)) return true;
        return targetIndex <= getFurthestVisitedIndex() + 1;
    }

    async function goToStep(stepId: string): Promise<boolean> {
        if (!canNavigateToStep(stepId)) return false;
        const active = currentStep.value;
        if (active && (stepIndexMap.value.get(stepId) ?? 0) > (stepIndexMap.value.get(active.id) ?? 0)
            && !validateStepFields(active)) return false;
        const saved = await saveStep();
        if (!saved) return false;
        currentStepId.value = stepId;
        markStepVisited(stepId);
        setSessionStorageItem(STEP_STORAGE_KEY, stepId);
        return true;
    }

    async function goToNextStep(): Promise<boolean> {
        const active = currentStep.value;
        if (!active) return false;
        if (!validateStepFields(active)) return false;
        const saved = await saveStep(active);
        if (!saved) return false;
        const index = stepIndexMap.value.get(active.id) ?? 0;
        const next = visibleSteps.value[index + 1];
        if (!next) return false;
        currentStepId.value = next.id;
        markStepVisited(next.id);
        setSessionStorageItem(STEP_STORAGE_KEY, next.id);
        return true;
    }

    async function goToPreviousStep(): Promise<boolean> {
        const active = currentStep.value;
        if (!active) return false;
        const saved = await saveStep(active);
        if (!saved) return false;
        const index = stepIndexMap.value.get(active.id) ?? 0;
        const previous = visibleSteps.value[index - 1];
        if (!previous) return false;
        currentStepId.value = previous.id;
        markStepVisited(previous.id);
        setSessionStorageItem(STEP_STORAGE_KEY, previous.id);
        return true;
    }

    const canTestConnection = computed(() => {
        const step = currentStep.value;
        if (!step) return false;
        return Boolean(buildConnectionRequest(step, answers.value));
    });

    async function testConnectionForCurrentStep(): Promise<WizardConnectionTestResult | null> {
        const step = currentStep.value;
        if (!step || isTestingConnection.value || !canTestConnection.value) return null;
        const saved = await saveStep(step);
        if (!saved || currentStepId.value !== step.id) return null;
        const request = buildConnectionRequest(step, answers.value);
        if (!request) return null;

        const check = new AbortController();
        connectionCheck = check;
        isTestingConnection.value = true;
        connectionResult.value = null;
        try {
            const response = await wizardFetch<TestConnectionResponse>(
                '/api/wizard/test-connection',
                {
                    method: 'POST',
                    headers: wizardFetchHeaders(),
                    body: request,
                    signal: check.signal,
                    timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
                }
            );
            if (check.signal.aborted) return null;
            connectionResult.value = response.result;
            return response.result;
        } catch (error) {
            if (check.signal.aborted) return null;
            const message = isTimeoutError(error)
                ? 'Connection check timed out. Try again.'
                : normalizeErrorMessage(error);
            connectionResult.value = {
                success: false,
                message,
            };
            return connectionResult.value;
        } finally {
            if (connectionCheck === check) {
                connectionCheck = undefined;
                isTestingConnection.value = false;
            }
        }
    }

    function setStepAndFieldErrors(validation: WizardValidationResult): void {
        const nextFieldErrors: FieldErrorMap = {};
        const nextInvalidSteps = new Set<string>();
        let firstStepId: string | null = null;

        for (const issue of validation.issues) {
            if (issue.field && !nextFieldErrors[issue.field]) {
                nextFieldErrors[issue.field] = issue.message;
            }
            const stepId = issue.stepId;
            if (stepId && visibleSteps.value.some((step) => step.id === stepId)) {
                nextInvalidSteps.add(stepId);
                if (!firstStepId) firstStepId = stepId;
            }
        }

        fieldErrors.value = nextFieldErrors;
        invalidStepIds.value = Array.from(nextInvalidSteps);
        validationErrors.value = validation.errors;
        validationWarnings.value = validation.warnings;

        if (firstStepId) {
            currentStepId.value = firstStepId;
            markStepVisited(firstStepId);
            setSessionStorageItem(STEP_STORAGE_KEY, firstStepId);
        }
    }

    async function submitDeploy(input: {
        dryRun: boolean;
        skipDeploy: boolean;
    }): Promise<DeployResponse | null> {
        if (!session.value) return null;
        // Fill any remaining empty required secrets across the whole flow
        // before validate/apply so the browser wizard matches CLI Enter-to-generate.
        const generated = fillEmptyRequiredSecrets(visibleSteps.value);
        if (!(await persistAnswerPatch(generated))) return null;
        if (!(await saveStep())) return null;

        isDeploying.value = true;
        clearStatus();
        try {
            const response = await wizardFetch<DeployResponse>('/api/wizard/deploy', {
                method: 'POST',
                headers: wizardFetchHeaders(),
                body: {
                    sessionId: session.value.id,
                    dryRun: input.dryRun,
                    createBackup: !answers.value.skipWriteBackup,
                    strict: answers.value.strictConfig,
                    skipDeploy: input.skipDeploy,
                    installDependencies: !input.skipDeploy,
                },
            });
            deployResponse.value = response;
            clearValidationState();
            validationWarnings.value = response.validation.warnings;
            if (input.dryRun) {
                statusMessage.value = 'Validation passed.';
            } else if (input.skipDeploy) {
                statusMessage.value = 'Settings saved.';
            } else if (response.deployResult?.accessUrl) {
                statusMessage.value = 'Deployment completed.';
            } else {
                statusMessage.value =
                    response.deployResult?.instructions || 'Deployment completed.';
            }
            if (
                !input.skipDeploy &&
                answers.value.deploymentTarget === 'local-dev' &&
                !(answers.value.ssrAuthEnabled && answers.value.authProvider === 'basic-auth')
            ) {
                void redirectToAccessUrl(response.deployResult?.accessUrl);
            } else if (!input.dryRun && !input.skipDeploy && answers.value.deploymentTarget !== 'local-dev') {
                await shutdownWizardUiBestEffort();
            }
            return response;
        } catch (error) {
            const payload = extractDeployErrorPayload(error);
            if (payload) {
                deployResponse.value = payload;
                setStepAndFieldErrors(payload.validation);
                statusMessage.value = 'Validation failed. Fix highlighted fields and try again.';
                return payload;
            }
            statusMessage.value = normalizeErrorMessage(error);
            return null;
        } finally {
            isDeploying.value = false;
        }
    }

    async function applyOnly(): Promise<DeployResponse | null> {
        return submitDeploy({
            dryRun: answers.value.dryRun,
            skipDeploy: true,
        });
    }

    async function deploy(): Promise<DeployResponse | null> {
        return submitDeploy({
            dryRun: answers.value.dryRun,
            skipDeploy: false,
        });
    }

    async function init(): Promise<void> {
        if (initializing) return;
        initializing = true;
        initState.value = 'pending';
        try {
            clearStatus();
            clearValidationState();

            const bootstrapToken = getWizardTokenFromLocation();
            const requestedInstanceDir = getWizardInstanceDirFromLocation();
            const bootstrapQuery = getWizardBootstrapQuery();
            if (bootstrapToken) {
                setSessionStorageItem(WIZARD_TOKEN_KEY, bootstrapToken);
            }

            const storedSessionId = getSessionStorageItem(SESSION_STORAGE_KEY) ?? undefined;

            const loadSession = async (sessionId?: string): Promise<SessionResponse> => {
                if (!sessionId) {
                    return wizardFetch<SessionResponse>('/api/wizard/session', {
                        headers: wizardFetchHeaders(),
                        query: bootstrapQuery,
                        timeoutMs: SESSION_LOAD_TIMEOUT_MS,
                    });
                }
                return wizardFetch<SessionResponse>('/api/wizard/session', {
                    headers: wizardFetchHeaders(),
                    query: { sessionId },
                    timeoutMs: SESSION_LOAD_TIMEOUT_MS,
                });
            };

            let saved: SessionResponse | undefined;
            if (storedSessionId) {
                try {
                    saved = await loadSession(storedSessionId);
                    if (!hasSession(saved)) throw new Error('Setup session unavailable.');
                } catch (error) {
                    // The wizard rejects an unknown session with 400. Preserve
                    // the saved id on network, authorization or server failure.
                    if (![400, 404].includes((error as { statusCode?: number } | null)?.statusCode ?? 0)) throw error;
                }
                if (!saved || (requestedInstanceDir && saved.session.answers.instanceDir !== requestedInstanceDir)) {
                    removeSessionStorageItem(SESSION_STORAGE_KEY);
                    removeSessionStorageItem(STEP_STORAGE_KEY);
                    saved = undefined;
                }
            }
            const response = saved ?? await loadSession();
            if (!hasSession(response)) throw new Error('Setup session unavailable.');
            pendingTarget = undefined;
            modeEdited = false;
            session.value = response.session;
            setSessionStorageItem(SESSION_STORAGE_KEY, response.session.id);
            if (response.wizardToken?.trim()) {
                setSessionStorageItem(WIZARD_TOKEN_KEY, response.wizardToken.trim());
            }

            const savedStepId = getSessionStorageItem(STEP_STORAGE_KEY);
            const initialStepId = savedStepId || response.session.currentStepId || 'target';
            currentStepId.value = initialStepId;
            markStepVisited(initialStepId);
            setSessionStorageItem(STEP_STORAGE_KEY, currentStepId.value);
            initState.value = 'ready';
        } catch (error) {
            initState.value = 'failed';
            statusMessage.value = normalizeErrorMessage(error);
        } finally {
            initializing = false;
        }
    }

    watch(
        visibleSteps,
        (steps) => {
            if (steps.length === 0) return;
            if (!steps.some((step) => step.id === currentStepId.value)) {
                currentStepId.value = steps[0]!.id;
                markStepVisited(currentStepId.value);
                setSessionStorageItem(STEP_STORAGE_KEY, currentStepId.value);
            }
        },
        { immediate: true }
    );

    watch(
        answers,
        (nextAnswers, previousAnswers) => {
            if (!session.value) return;
            if (
                toComparableValue(nextAnswers.wizardMode) !==
                toComparableValue(previousAnswers.wizardMode)
            ) {
                clearValidationState();
            }
        },
        { deep: true }
    );

    return {
        session,
        answers,
        allSteps,
        visibleSteps,
        currentStepId,
        currentStep,
        visitedStepIds,
        fieldErrors,
        invalidStepIds,
        validationErrors,
        validationWarnings,
        statusMessage,
        stepSaveMessage,
        deployResponse,
        connectionResult,
        initState,
        isLoading,
        isSaving,
        isDeploying,
        isTestingConnection,
        canTestConnection,
        hasPreviousStep,
        hasNextStep,
        init,
        updateAnswer,
        generateSecureKey,
        canNavigateToStep,
        goToStep,
        goToNextStep,
        goToPreviousStep,
        saveStep,
        testConnectionForCurrentStep,
        applyOnly,
        deploy,
        clearStatus,
    };
}
