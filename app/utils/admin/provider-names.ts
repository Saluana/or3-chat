/** Names people know. A provider that is not listed keeps its own. */
const PROVIDER_NAMES: Record<string, string> = {
    'basic-auth': 'Email and password', clerk: 'Clerk', sqlite: 'SQLite', convex: 'Convex', fs: 'This server', s3: 'S3',
};

export const providerName = (id: string): string => PROVIDER_NAMES[id] ?? id;
