import { resolvePilot, reviewIssue } from '~/utils/admin/shop-install';
import type { ProAcquireResponse } from '~~/shared/pro/releases';
import { computed, ref } from 'vue';
import type { AdminShopReview } from '~~/server/api/admin/shop/marketplace/[pluginId].get';
import type { ShopTerms } from '~~/shared/shop/contracts';
import { isActiveAcquisitionStatus, type AcquisitionStatusView } from '~~/shared/plugins/acquisition/contracts';
import { browserCheckHelp, acquisitionDiagnosticReport, acquisitionFailureHelp } from '~~/shared/plugins/acquisition/failure-presentation';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import { useMarketplaceInstall } from '~/composables/marketplace/useMarketplace';
import { shopAdminError } from '~/utils/admin/shop-offers';

export interface AddChoice {
    terms: ShopTerms['kind'];
    selectedAlternative?: string;
    licenseConfirmed: boolean;
    workspaceId: string;
    /** The administrator has seen how many people keep the plugin. */
    keepConfirmed: boolean;
}
export type AddOutcome =
    | { status: 'added'; kept: number }
    | { status: 'installed-hidden' }
    /** The signed release or its license is no longer the one on screen. */
    | { status: 'changed'; review: AdminShopReview }
    /** People already use it, so the administrator decides before it is limited to the plan. */
    | { status: 'keep'; count: number }
    | { status: 'setup'; workspaceId: string }
    | { status: 'stopped' }
    | { status: 'failed'; message: string; report?: string; recheck?: boolean };

export async function readShopReview(pluginId: string, version?: string, saved?: ProAcquireResponse) {
    // The proof is for mutations only. Re-open the exact receipt without putting proof in the URL.
    const query = saved ? {
        kind: 'site-pro', version, releaseId: saved.releaseId, siteId: saved.siteId,
        linkRevision: saved.linkRevision, acquisitionId: saved.acquisitionId,
    } : { version };
    // A rejected private review can be a digest failure. Retry only on explicit request.
    const result = await $fetch<AdminShopReview, `/api/admin/shop/marketplace/${string}`>(
        `/api/admin/shop/marketplace/${encodeURIComponent(pluginId)}`, saved ? { query, retry: 0 } : { query },
    );
    const access = result.access;
    if (result.pluginId !== pluginId || (saved ? (
        result.version !== version || result.releaseId !== saved.releaseId ||
        access?.kind !== 'site-pro' || !access.reviewProof || access.releaseId !== saved.releaseId ||
        access.siteId !== saved.siteId || access.linkRevision !== saved.linkRevision ||
        access.acquisitionId !== saved.acquisitionId
    ) : access !== undefined)) throw new Error('The access source changed. Choose the version again.');
    return result;
}

type AddToShopPostPath = '/api/admin/plugins/site-catalog' | `/api/admin/plugins/packages/${string}/grants` | '/api/admin/shop/offers';

const post = <T>(path: AddToShopPostPath, body: object) => $fetch<T, AddToShopPostPath>(path, { method: 'POST', headers: ADMIN_HEADERS, body });
const policy = (body: object) => post('/api/admin/plugins/site-catalog', body);

/**
 * Approve, install and list one reviewed release through the same checks as the separate pages.
 * Every run starts from what the server has already recorded, so trying again continues the same work.
 */
export function useAddToShop() {
    const install = useMarketplaceInstall();
    const step = ref<'approve' | 'install' | 'list' | null>(null);
    const stopping = ref(false);
    let cancellation: Promise<void> | undefined;
    /** Listing is one short request, so only the steps before it can be stopped. */
    const canStop = computed(() => step.value === 'install' && install.canCancel.value && !stopping.value);

    function matchesInstall(operation: AcquisitionStatusView, review: AdminShopReview, workspaceId: string): boolean {
        return operation.installOnly === true && !operation.canceled &&
            operation.pluginId === review.pluginId && operation.workspaceId === workspaceId &&
            operation.access?.reviewProof === review.access?.reviewProof &&
            operation.version === review.version && operation.release.releaseId === review.releaseId &&
            operation.release.packageTreeSha256 === review.packageTreeSha256 &&
            operation.release.authoritySha256 === review.authoritySha256;
    }

    async function installRelease(review: AdminShopReview, workspaceId: string, resumed?: AcquisitionStatusView): Promise<AddOutcome | null> {
        const { pluginId, version, permissions, releaseId, packageTreeSha256 } = review;
        await post(`/api/admin/plugins/packages/${encodeURIComponent(pluginId)}/grants`, {
            approvedGrants: permissions, expectedPackageDigest: review.packageTreeSha256, expectedAuthoritySha256: review.authoritySha256, version,
            workspaceId, ...(review.access ? { access: review.access } : {}),
        });
        const view = resumed ? await install.adopt(pluginId, resumed.operationId, operation => matchesInstall(operation, review, workspaceId))
            : await install.start({ pluginId, version, workspaceId, installOnly: true, ...(review.access ? { access: review.access } : {}), expectedRelease: { releaseId, packageTreeSha256 } });
        // Cancel supersedes install polling, which can return before the cancel request finishes.
        if (cancellation) {
            await cancellation;
            const canceled = install.status.value;
            if (!install.error.value && (canceled?.canceled || canceled?.status === 'canceled')) return { status: 'stopped' };
            return { status: 'failed', message: install.error.value
                ? `Could not stop the installation. ${install.error.value}`
                : 'Could not confirm that the installation stopped. Check its status in Plugins before continuing.' };
        }
        if (view?.status === 'canceled') return { status: 'stopped' };
        if (view && !matchesInstall(view, review, workspaceId)) {
            return { status: 'failed', message: 'Installation details changed. Check Plugins before continuing.' };
        }
        if (view?.status === 'completed') return null;
        if (view?.needsSetup) return { status: 'setup', workspaceId: view.workspaceId };
        if (!view) {
            const last = install.status.value;
            return { status: 'failed', message: install.canaryStatus.value === 'checking'
                ? 'The browser check was interrupted. Keep this tab open and retry the check. The plugin is still off.'
                : install.error.value ?? 'The installation could not be followed. Try again to continue it.',
                report: last && matchesInstall(last, review, workspaceId) ? acquisitionDiagnosticReport(last) : undefined };
        }
        const code = install.canaryStatus.value;
        if (view.failure?.code === 'client-canary-pending' && code && Object.hasOwn(browserCheckHelp, code)) {
            const browserCheck = code as keyof typeof browserCheckHelp;
            return {
                status: 'failed', message: browserCheckHelp[browserCheck],
                report: acquisitionDiagnosticReport(view, { browserCheck }),
                recheck: !view.retryable,
            };
        }
        const help = acquisitionFailureHelp(view);
        return { status: 'failed', message: `${help.title}. ${help.message}`, report: acquisitionDiagnosticReport(view), recheck: !view.retryable };
    }

    async function list(review: AdminShopReview, choice: AddChoice): Promise<AddOutcome> {
        const listing = {
            pluginId: review.pluginId, expectedRevision: review.offer?.revision ?? 0, terms: { kind: choice.terms }, featured: review.offer?.featured ?? false,
            releaseId: review.releaseId, packageTreeSha256: review.packageTreeSha256,
            authoritySha256: review.authoritySha256, licenseExpression: review.license.expression, licenseTextSha256: review.license.textSha256,
            ...(choice.terms === 'plan' && choice.selectedAlternative ? { selectedAlternative: choice.selectedAlternative } : {}),
            licenseConfirmed: choice.terms === 'plan' && choice.licenseConfirmed,
        };
        const send = (action: 'preview' | 'list') => post<{ kept: number }>('/api/admin/shop/offers', { action, ...listing });
        if (choice.terms === 'plan' && !choice.keepConfirmed) {
            const { kept } = await send('preview');
            if (kept > 0) return { status: 'keep', count: kept };
        }
        return { status: 'added', kept: (await send('list')).kept };
    }

    async function run(reviewed: AdminShopReview, choice: AddChoice): Promise<AddOutcome> {
        install.reset();
        step.value = 'approve';
        try {
            const review = await readShopReview(reviewed.pluginId, reviewed.version, reviewed.access);
            // Recheck before approval, grants or installation.
            if (review.hostBlockers.length || reviewIssue(review) || review.requires.some(dep => !dep.installed)) return { status: 'changed', review };
            if (!(review.access && review.offer?.listed === false) && choice.terms === 'plan' && (!review.planAvailable || review.license.rule === 'must-be-free'))
                return { status: 'changed', review };
            if (review.access?.reviewProof !== reviewed.access?.reviewProof ||
                review.access?.envelopeDigest !== reviewed.access?.envelopeDigest ||
                review.releaseId !== reviewed.releaseId || review.packageTreeSha256 !== reviewed.packageTreeSha256 ||
                review.authoritySha256 !== reviewed.authoritySha256 || review.license.expression !== reviewed.license.expression ||
                review.license.textSha256 !== reviewed.license.textSha256) return { status: 'changed', review };
            if (review.access && (review.installedVersion !== reviewed.installedVersion ||
                review.offer?.revision !== reviewed.offer?.revision || review.offer?.listed !== reviewed.offer?.listed ||
                review.workspaceId !== reviewed.workspaceId || review.planAvailable !== reviewed.planAvailable)) {
                return { status: 'changed', review };
            }
            // An earlier try reached the server and only its answer was lost.
            if (review.offer?.listed && (!review.access || (review.installed && review.approved))) return review.offer.terms.kind === choice.terms ? { status: 'added', kept: 0 }
                : { status: 'failed', message: `${review.name} is already in the Shop. Close this and change its access in the list.` };
            // Another administrator may have hidden the public listing or withdrawn
            // approval while this review was open. Do not overwrite that decision.
            if (!review.access && (review.offer?.revision !== reviewed.offer?.revision ||
                review.offer?.listed !== reviewed.offer?.listed ||
                (!review.approved && review.policyRevision !== reviewed.policyRevision))) {
                return { status: 'changed', review };
            }
            let resumed: AcquisitionStatusView | undefined;
            if (!review.installed) {
                const operations = await install.listOperations(review.pluginId);
                const matches = (operation: AcquisitionStatusView) => matchesInstall(operation, review, choice.workspaceId);
                const active = operations.find(({ status }) => isActiveAcquisitionStatus(status));
                if (active && !matches(active)) {
                    return { status: 'failed', message: `Version ${active.version} already has an installation in progress. Finish or cancel it in Plugins first.` };
                }
                resumed = active ?? operations.find((operation) => operation.retryable && matches(operation));
            }
            if (!review.installed && (review.workspaceId
                ? review.workspaceId !== choice.workspaceId
                : !await resolvePilot(choice.workspaceId))) {
                return { status: 'failed', message: 'The test workspace is unavailable. Choose an active workspace before continuing.' };
            }
            if (!review.approved) {
                await policy({
                    ...(review.access ? { access: review.access } : {}),
                    action: 'approve', pluginId: review.pluginId, version: review.version, expectedRevision: review.policyRevision,
                    expectedReleaseId: review.releaseId, expectedPackageTreeSha256: review.packageTreeSha256, expectedAuthoritySha256: review.authoritySha256,
                });
            }
            if (!review.installed) {
                step.value = 'install';
                const problem = await installRelease(review, choice.workspaceId, resumed);
                if (problem) return problem;
            }
            // A hidden offer may also have withdrawn member approval. Leave both decisions intact.
            if (review.access && review.offer?.listed === false) return { status: 'installed-hidden' };
            step.value = 'list';
            return await list(review, choice);
        } catch (error) {
            return { status: 'failed', message: shopAdminError(error, 'The marketplace or this site could not be reached. Try again to continue.').message };
        } finally {
            cancellation = undefined;
            stopping.value = false;
            step.value = null;
        }
    }

    async function stop(): Promise<void> {
        if (!canStop.value) return;
        stopping.value = true;
        cancellation = install.cancel();
        await cancellation;
    }

    const phase = computed(() => {
        if (step.value === 'list') return 4;
        if (step.value !== 'install') return 0;
        const stage = install.status.value?.stage;
        if (stage === 'promoted' || stage === 'receipt-recorded') return 4;
        if (stage === 'health-checked') return 3;
        if (stage === 'candidate-recorded' || stage === 'verified') return 2;
        return 1;
    });
    return { phase, step, stopping, canStop, checking: install.canaryStatus, run, stop };
}
