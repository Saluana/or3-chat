export const proRoles = ['production', 'staging', 'development'] as const;
export type ProRole = (typeof proRoles)[number];
export interface ProLink {
    siteId: string;
    role: ProRole;
    label: string;
    linkExpiresAt: string;
}
export type ProPurchase =
    | { state: 'unowned' }
    | { state: 'owned'; includedBefore: string; support: 'current' | 'ended' }
    | { state: 'review' | 'unavailable'; reference: string };

export type ProConnection =
    | { state: 'unconfigured' }
    | {
          revision: string;
          marketplaceUrl: string;
          revokePending: boolean;
          link: ProLink | null;
          pairing: {
              label: string;
              role: ProRole;
              code: string;
              expiresAt: string;
              verificationUrl: string;
              retryAfterMs: number;
          } | null;
          state:
              'disconnected' | 'pairing' | 'linked' | 'revoked' | 'expired' | 'offline' | 'unreadable';
          purchase?: ProPurchase;
          interrupted?: boolean;
          outcome?: 'unavailable' | 'denied' | 'expired' | 'consumed' | 'canceled';
      };

export type ProFailureCode =
    | 'pro-invalid-input'
    | 'pro-link-invalid'
    | 'pro-link-changed'
    | 'pro-pairing-unavailable'
    | 'pro-rate-limited'
    | 'pro-unconfigured'
    | 'pro-invalid-response'
    | 'pro-unreachable'
    | 'pro-storage'
    | 'pro-rejected'
    | 'pro-release-outside-window';
export interface ProFailure {
    code: ProFailureCode;
    retryable: boolean;
    retryAfterMs?: number;
}
export type ProResult<T> = { ok: true; value: T } | { ok: false; failure: ProFailure };
