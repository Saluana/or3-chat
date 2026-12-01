import type { WizardAnswers, WizardStep } from './types';

type ConnectionRequest = {
    providerId: 'clerk' | 'convex' | 's3' | 'cloudflare-connect';
    credentials: Record<string, string>;
};

export function buildConnectionRequest(
    step: WizardStep,
    values: WizardAnswers
): ConnectionRequest | null {
    if (step.id === 'provider-auth' && values.authProvider === 'clerk') {
        return {
            providerId: 'clerk',
            credentials: {
                clerkPublishableKey: values.clerkPublishableKey ?? '',
                clerkSecretKey: values.clerkSecretKey ?? '',
            },
        };
    }

    if (
        (step.id === 'provider-sync' && values.syncProvider === 'convex') ||
        (step.id === 'provider-storage' && values.storageProvider === 'convex')
    ) {
        return {
            providerId: 'convex',
            credentials: {
                convexUrl: values.convexUrl ?? '',
                convexSelfHostedAdminKey: values.convexSelfHostedAdminKey ?? '',
            },
        };
    }

    if (step.id === 'provider-storage' && values.storageProvider === 's3') {
        return {
            providerId: 's3',
            credentials: {
                s3Endpoint: values.s3Endpoint ?? '',
                s3Region: values.s3Region ?? '',
                s3Bucket: values.s3Bucket ?? '',
                s3AccessKeyId: values.s3AccessKeyId ?? '',
                s3SecretAccessKey: values.s3SecretAccessKey ?? '',
            },
        };
    }

    if (
        step.id === 'connect' &&
        values.connectEnabled &&
        values.connectRelayProvider === 'cloudflare'
    ) {
        return {
            providerId: 'cloudflare-connect',
            credentials: {
                apiToken: values.connectCloudflareApiToken ?? '',
                hostnameSuffix: values.connectHostnameSuffix ?? '',
                accountId: values.connectCloudflareAccountId ?? '',
                zoneId: values.connectCloudflareZoneId ?? '',
            },
        };
    }

    return null;
}

// The CLI tests connections automatically after a step, once the required
// credentials are available. The browser lets the user initiate the request.
export function getConnectionTestTarget(
    step: WizardStep, answers: WizardAnswers
): (ConnectionRequest & { label: string }) | null {
    if (step.id === 'provider-storage' && answers.storageProvider === 'convex') return null;
    const request = buildConnectionRequest(step, answers);
    if (!request) return null;

    const { providerId } = request;
    const credentials = Object.fromEntries(
        Object.entries(request.credentials).map(([key, value]) => [key, value.trim()])
    );
    switch (providerId) {
        case 'clerk': {
            const { clerkSecretKey, clerkPublishableKey = '' } = credentials;
            return clerkSecretKey ? {
                providerId, label: 'Clerk', credentials: { clerkSecretKey, clerkPublishableKey },
            } : null;
        }
        case 'convex':
            return credentials.convexUrl ? { providerId, label: 'Convex', credentials } : null;
        case 's3':
            if (!credentials.s3Bucket || !credentials.s3AccessKeyId || !credentials.s3SecretAccessKey) return null;
            credentials.s3Region = answers.s3Region?.trim() ?? 'us-east-1';
            credentials.s3SessionToken = answers.s3SessionToken?.trim() ?? '';
            return { providerId, label: 'S3', credentials };
        case 'cloudflare-connect':
            return credentials.apiToken && credentials.hostnameSuffix
                ? { providerId, label: 'Cloudflare', credentials }
                : null;
    }
}
