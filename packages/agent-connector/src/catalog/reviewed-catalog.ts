/**
 * The reviewed agent catalog.
 *
 * This file is the only source of executable names, launch arguments and
 * launch environment. Nothing here is read from synced records, a registry,
 * the server or chat messages.
 */

import { AgentAdapterError } from '../adapters/types.ts';
import type { AgentCapabilities, AgentProtocol } from '../adapters/types.ts';

export type ReviewedAgentKey = 'hermes' | 'codex' | 'openclaw' | 'simulated';

/** Shown to the person. The connector never executes `displayCommand`. */
export interface RecoveryAction {
    kind: 'install' | 'sign_in' | 'enable_plugin' | 'update';
    label: string;
    instructions: string;
    displayCommand?: string;
    /** ACP sign-in method OR3 may start, when the agent also advertises it. Never a method that takes a key. */
    methodId?: string;
    /** Installs, sign-ins and access increases are confirmed separately. */
    requiresConfirmation: boolean;
}

export interface ReviewedLaunch {
    command: string;
    args: readonly string[];
    env: Readonly<Record<string, string>>;
}

export interface ReviewedAgentEntry {
    agentKey: ReviewedAgentKey;
    displayName: string;
    protocol: AgentProtocol;
    /** Null for agents the connector does not launch. */
    launch: ReviewedLaunch | null;
    /** Upper bound. Negotiation can only switch features off. */
    capabilities: AgentCapabilities;
    capabilityNotes: readonly string[];
    accessWarning: string;
    billingAccountSummary: string;
    dataDestinationSummary: string;
    signIn: RecoveryAction | null;
    install: RecoveryAction | null;
}

/**
 * Pinned upstream Codex adapter. Version and integrity come from the npm
 * registry. It has not yet passed the Phase 1 compatibility run.
 */
export const CODEX_ACP_PACKAGE = Object.freeze({
    name: '@agentclientprotocol/codex-acp',
    version: '2.17.0',
    integrity:
        'sha512-7Xnm2t5fqT2pU3TIzHA1Mck4mZj6yBHO+N0I0JssANxXnmAYG18YSG09BwoY055tFdTAJ+3GHi1RcxO4c1lREA==',
    deprecatedNames: Object.freeze(['@zed-industries/codex-acp']),
});

export interface ReviewedVersions {
    /** Older versions are not offered. */
    minimum: string;
    /** This version and newer are known not to work, so they are not offered. */
    unsupportedFrom?: string;
    /** This version and newer work as far as we know, but have not been reviewed. */
    unreviewedFrom?: string;
}

export const REVIEWED_VERSIONS: Readonly<Record<Exclude<ReviewedAgentKey, 'simulated'>, ReviewedVersions>> =
    Object.freeze({
        hermes: Object.freeze({ minimum: '0.19.0', unreviewedFrom: '1.0.9' }),
        /** The adapter's version, not the Codex CLI's. */
        codex: Object.freeze({ minimum: CODEX_ACP_PACKAGE.version, unsupportedFrom: '3.0.0', unreviewedFrom: '2.17.1' }),
        /** Mirrors the OpenClaw peer range of `@or3/openclaw`. */
        openclaw: Object.freeze({ minimum: '2026.7.1-2', unsupportedFrom: '2027.0.0' }),
    });

export const OPENCLAW_PLUGIN_PACKAGE = '@or3/openclaw';
export const OPENCLAW_CHANNEL_ID = 'or3';

export const CODEX_PERMISSION_WARNING =
    'Codex inherits its own workspace permissions: trusted folders, sandbox and approval settings in its config.toml still apply. ' +
    'It can read, change and run things that your Codex setup already allows, and not every action passes through OR3.';

const NO_ATTACHMENTS = { supported: false };
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const TEXT_TYPES = ['text/plain', 'text/markdown', 'text/csv', 'application/json'];

export const CHANNEL_ATTACHMENTS = {
    supported: true,
    maxBytes: MAX_ATTACHMENT_BYTES,
    allowedMimeTypes: [...IMAGE_TYPES, ...TEXT_TYPES, 'application/pdf'],
};

function capabilities(overrides: Partial<AgentCapabilities>): AgentCapabilities {
    return {
        streaming: false,
        files: false,
        attachments: NO_ATTACHMENTS,
        cancellation: false,
        approvals: false,
        questions: false,
        sessionResume: false,
        modelSelection: false,
        editableSettings: false,
        scheduling: false,
        proactiveMessages: false,
        ...overrides,
    };
}

function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        for (const child of Object.values(value)) deepFreeze(child);
        Object.freeze(value);
    }
    return value;
}

const CATALOG: Readonly<Record<ReviewedAgentKey, ReviewedAgentEntry>> = deepFreeze({
    hermes: {
        agentKey: 'hermes',
        displayName: 'Hermes',
        protocol: 'acp',
        launch: { command: 'hermes', args: ['acp'], env: {} },
        capabilities: capabilities({
            streaming: true,
            files: true,
            attachments: {
                supported: true,
                maxBytes: MAX_ATTACHMENT_BYTES,
                allowedMimeTypes: [...IMAGE_TYPES, ...TEXT_TYPES],
            },
            cancellation: true,
            approvals: true,
            questions: true,
            sessionResume: true,
            modelSelection: true,
        }),
        capabilityNotes: [
            'Hermes ACP does not include cronjob or messaging tools, so scheduled and proactive messages are not available.',
            'Local tools (terminal, files, web, browser) and session recovery are part of Hermes ACP.',
            'This is a separate Hermes session from any Hermes chat or gateway you already have open.',
        ],
        accessWarning:
            'Messaging Hermes can use the file, command and network access your Hermes profile already has. ' +
            'Not every action asks for approval in OR3.',
        billingAccountSummary: 'Managed by your agent · Hermes configured provider',
        dataDestinationSummary: 'Messages go to the model provider configured in this Hermes profile.',
        signIn: {
            kind: 'sign_in',
            label: 'Sign in with Hermes',
            instructions: 'Choose a provider and sign in with Hermes on this computer, then return to this card.',
            displayCommand: 'hermes model',
            requiresConfirmation: true,
        },
        install: {
            kind: 'install',
            label: 'Install Hermes',
            instructions: 'Install Hermes from its official release, then return to this card.',
            requiresConfirmation: true,
        },
    },
    codex: {
        agentKey: 'codex',
        displayName: 'Codex',
        protocol: 'acp',
        launch: {
            command: 'codex-acp',
            args: [],
            env: {
                INITIAL_AGENT_MODE: 'read-only',
                // Register the native checklist tool only for OR3 sessions.
                // Never pass through the caller's arbitrary CODEX_CONFIG.
                CODEX_CONFIG: JSON.stringify({ 'tools.update_plan.enabled': true }),
            },
        },
        capabilities: capabilities({
            streaming: true,
            files: true,
            attachments: {
                supported: true,
                maxBytes: MAX_ATTACHMENT_BYTES,
                allowedMimeTypes: [...IMAGE_TYPES, ...TEXT_TYPES],
            },
            cancellation: true,
            approvals: true,
            questions: true,
            steering: true,
            sessionDelete: true,
            sessionResume: true,
            modelSelection: true,
        }),
        capabilityNotes: [
            CODEX_PERMISSION_WARNING,
            'OR3 starts Codex in its read-only mode, which asks before edits and commands.',
            'Scheduled and proactive messages are not available.',
        ],
        accessWarning: CODEX_PERMISSION_WARNING,
        billingAccountSummary: 'Managed by your agent · your Codex sign-in (ChatGPT plan or API key)',
        dataDestinationSummary: 'Messages and the files Codex reads go to the provider configured in Codex.',
        signIn: {
            kind: 'sign_in',
            label: 'Sign in with Codex',
            instructions: 'Sign in with Codex on this computer, then return to this card.',
            displayCommand: 'codex login',
            methodId: 'chat-gpt',
            requiresConfirmation: true,
        },
        install: {
            kind: 'install',
            label: 'Install the Codex adapter',
            instructions: 'Let OR3 install it, or install the pinned Codex ACP adapter yourself.',
            displayCommand: `npm install -g ${CODEX_ACP_PACKAGE.name}@${CODEX_ACP_PACKAGE.version}`,
            requiresConfirmation: true,
        },
    },
    openclaw: {
        agentKey: 'openclaw',
        displayName: 'OpenClaw',
        protocol: 'channel',
        launch: null,
        capabilities: capabilities({
            approvals: true, scheduling: true, proactiveMessages: true, streaming: true, cancellation: true,
            questions: true, modelSelection: true, attachments: CHANNEL_ATTACHMENTS,
        }),
        capabilityNotes: [
            'OpenClaw connects through the OR3 Channel plugin, not ACP.',
            'Each OR3 chat is its own isolated conversation. It is not merged into a shared direct message.',
            'Scheduled briefings arrive in the chat they were set up for. Other features are confirmed when the Channel connects.',
        ],
        accessWarning:
            'Messaging OpenClaw can trigger whatever your assistant is already allowed to do, including automations.',
        billingAccountSummary: 'Managed by your agent · OpenClaw configured provider',
        dataDestinationSummary: 'Messages go to the model provider configured in this OpenClaw assistant.',
        signIn: null,
        install: {
            kind: 'enable_plugin',
            label: 'Enable the OR3 plugin',
            instructions: `Install and enable ${OPENCLAW_PLUGIN_PACKAGE} with its OR3 channel in OpenClaw, then return to this card.`,
            displayCommand: `openclaw plugins install npm:${OPENCLAW_PLUGIN_PACKAGE} --pin`,
            requiresConfirmation: true,
        },
    },
    simulated: {
        agentKey: 'simulated',
        displayName: 'Practice agent',
        protocol: 'acp',
        launch: null,
        capabilities: capabilities({
            streaming: true,
            files: true,
            attachments: {
                supported: true,
                maxBytes: MAX_ATTACHMENT_BYTES,
                allowedMimeTypes: [...IMAGE_TYPES, ...TEXT_TYPES],
            },
            cancellation: true,
            approvals: true,
            questions: true,
            sessionResume: true,
            modelSelection: true,
        }),
        capabilityNotes: ['Built-in test agent. It runs no commands, reads no files and calls no model.'],
        accessWarning: 'No access to your files, commands or network.',
        billingAccountSummary: 'No account · nothing is billed',
        dataDestinationSummary: 'Nothing leaves this computer.',
        signIn: null,
        install: null,
    },
} satisfies Record<ReviewedAgentKey, ReviewedAgentEntry>);

export const REVIEWED_AGENT_KEYS: readonly ReviewedAgentKey[] = Object.freeze([
    'hermes',
    'codex',
    'openclaw',
    'simulated',
]);

export function isReviewedAgentKey(value: unknown): value is ReviewedAgentKey {
    return typeof value === 'string' && (REVIEWED_AGENT_KEYS as readonly string[]).includes(value);
}

export function getReviewedAgent(agentKey: string): ReviewedAgentEntry {
    if (!isReviewedAgentKey(agentKey)) {
        throw new AgentAdapterError('unreviewed_agent', 'This agent is not in the reviewed catalog.');
    }
    return CATALOG[agentKey];
}

/** Profile names become a launch argument or directory suffix, so they are strict. */
export const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Earlier bindings stored just the product. Keep any name the owner has given it. */
export function profileDisplayName({ agentKey, displayName, profileId }: {
    agentKey: string; displayName: string; profileId: string;
}) {
    if ((agentKey === 'hermes' || agentKey === 'codex') && displayName === CATALOG[agentKey].displayName &&
        profileId && profileId !== 'default' && PROFILE_ID_PATTERN.test(profileId)) return displayName + ' · ' + profileId;
    return displayName;
}

export function assertProfileId(profileId: string): string {
    if (!PROFILE_ID_PATTERN.test(profileId)) {
        throw new AgentAdapterError('unreviewed_agent', 'This profile name cannot be used to launch an agent.');
    }
    return profileId;
}
