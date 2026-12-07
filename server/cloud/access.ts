import { createError, type H3Event } from 'h3';
import type { SessionContext } from '~/core/hooks/hook-types';
import type { CloudAccess } from '~~/shared/cloud/access';
import { cloudAccessAllowed } from '~~/shared/cloud/access';

type DeviceConnectorPolicy = (event: H3Event, session: SessionContext) => boolean | Promise<boolean>;
type Resolver = (event: H3Event, session: SessionContext) => CloudAccess | Promise<CloudAccess>;
/** Returns a refusal message when this account may not start new background work. */
type BackgroundAdmission = (event: H3Event, session: SessionContext) => string | null | Promise<string | null>;
/** One person's own plan or trial. Reading it never starts a trial. */
export interface PersonalPlan { current: boolean; endsAt: number | null; entitlements: readonly string[] }
type PersonalPlanReader = (userId: string) => PersonalPlan | Promise<PersonalPlan>;
let policy: { resolve: Resolver; requirePersonalAiCredentials: boolean; backgroundAdmission?: BackgroundAdmission; deviceConnectors?: DeviceConnectorPolicy; personalPlan?: PersonalPlanReader } | undefined;

/** Trusted host policy; ordinary deployments retain their existing provider behavior. */
export function registerCloudAccessPolicy(resolve: Resolver, options?: { requirePersonalAiCredentials?: boolean; backgroundAdmission?: BackgroundAdmission; deviceConnectors?: DeviceConnectorPolicy; personalPlan?: PersonalPlanReader }): () => void {
    if (policy) throw new Error('A Cloud access policy is already registered.');
    const entry = { resolve, requirePersonalAiCredentials: options?.requirePersonalAiCredentials === true, backgroundAdmission: options?.backgroundAdmission, deviceConnectors: options?.deviceConnectors, personalPlan: options?.personalPlan };
    policy = entry;
    return () => { if (policy === entry) policy = undefined; };
}

/** Trusted host policy also applies while a customer is using Free Local. */
export function requiresPersonalAiCredentials(): boolean {
    return policy?.requirePersonalAiCredentials === true;
}

/** Null when this site has no plan that individual people can hold. */
export function personalPlanReader(): PersonalPlanReader | null {
    return policy?.personalPlan ?? null;
}

export function resolveCloudAccess(event: H3Event, session: SessionContext): CloudAccess | Promise<CloudAccess> | undefined {
    return policy?.resolve(event, session);
}

export async function canUseDeviceConnectors(event: H3Event, session: SessionContext | null): Promise<boolean> {
    return !!session?.authenticated && (await policy?.deviceConnectors?.(event, session)) === true;
}

export async function requireCloudAccess(event: H3Event, session: SessionContext, use?: 'background'): Promise<void> {
    const access = await resolveCloudAccess(event, session);
    if (!cloudAccessAllowed(access) || (use === 'background' && access?.backgroundAllowed === false)) {
        throw createError({ statusCode: 402, statusMessage: 'Cloud plan required', data: { code: 'cloud_plan_required', billingUrl: '/billing' } });
    }
}

/** Account-scoped refusal of new background jobs (for example an operator pause). Running jobs are unaffected. */
export async function requireBackgroundAdmission(event: H3Event, session: SessionContext): Promise<void> {
    const refusal = await policy?.backgroundAdmission?.(event, session);
    if (refusal) throw createError({ statusCode: 503, statusMessage: refusal, data: { code: 'account_jobs_paused' } });
}
