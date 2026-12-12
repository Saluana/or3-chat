import { z } from 'zod';
import { proRoles, type ProLink, type ProPurchase } from '~~/shared/pro/connection';

export const role = z.enum(proRoles);
export const label = z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
const instant = z.string().datetime();
const delay = z.number().int().nonnegative().max(600_000);
export const token = z.string().regex(/^pro_[a-f0-9]{64}$/);
export const secret = z.string().regex(/^pps_[a-f0-9]{64}$/);
export const pairingId = z.string().regex(/^pp_[a-f0-9]{32}$/);
export const code = z.string().regex(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
export const link = z
    .object({
        siteId: z.string().regex(/^site_[a-f0-9]{32}$/),
        role,
        label: z.string().trim().min(1).max(120),
        linkExpiresAt: instant,
    })
    .strict() satisfies z.ZodType<ProLink>;
const purchase = z.union([
    z.object({ state: z.literal('unowned') }).strict(),
    z
        .object({
            state: z.literal('owned'),
            includedBefore: instant,
            support: z.enum(['current', 'ended']),
        })
        .strict(),
    z
        .object({
            state: z.enum(['review', 'unavailable']),
            reference: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
        })
        .strict(),
]) satisfies z.ZodType<ProPurchase>;
export const hostStatus = link.extend({ purchase }).strict();
export const started = z
    .object({
        pairing: z
            .object({
                id: pairingId,
                code,
                expiresAt: instant,
                verificationUrl: z.string(),
                deploymentFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
                label,
                role,
            })
            .strict(),
        secret,
        retryAfterMs: delay,
    })
    .strict();
export const polled = z.union([
    z.object({ status: z.literal('pending'), retryAfterMs: delay }).strict(),
    z.object({ status: z.enum(['denied', 'expired', 'consumed', 'canceled']) }).strict(),
    z.object({ status: z.literal('linked'), token, link }).strict(),
]);
export const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const connectBody = z.object({ label, role, revision, replace: z.boolean() }).strict();
export const pollBody = z.object({ revision }).strict();
export const disconnectBody = z.union([
    pollBody.extend({ cancelPairing: z.literal(true) }).strict(),
    pollBody.extend({ acknowledgeRevocation: z.literal(true) }).strict(),
    pollBody,
]);
