import { shallowRef } from 'vue';
import type { Or3DB } from './client';

/**
 * Split from the client so the always-mounted recovery dialog does not pull
 * the database and its schemas into the first startup task.
 */
export type DatabaseRecoveryPhase = 'upgrading' | 'blocked' | 'failed';
export const databaseRecovery = shallowRef<{ db: Or3DB; phase: DatabaseRecoveryPhase } | null>(null);
