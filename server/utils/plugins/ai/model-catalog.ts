/**
 * Server-side resolution of the host's approved plugin models.
 *
 * The allowlist and prices are operator configuration (`OR3_PLUGIN_ALLOWED_MODELS`,
 * `OR3_PLUGIN_MODEL_PRICES`); this module turns them into the disclosure the
 * `ai.models` capability returns and the price table the AI governor enforces.
 */

import type { ModelPriceTable } from '~~/shared/plugins/ai/plugin-usage';
import { parseAllowedModels, parseModelPrices } from '~~/shared/plugins/ai/model-catalog';

interface AdminPluginModelConfig {
    readonly pluginAllowedModels?: unknown;
    readonly pluginModelPrices?: unknown;
}

function adminConfig(config: unknown): AdminPluginModelConfig {
    const admin = (config as { admin?: AdminPluginModelConfig }).admin;
    return admin ?? {};
}

/** Model ids plugins may use; empty means the host has none approved. */
export function resolveAllowedModels(config: unknown): string[] {
    return parseAllowedModels(adminConfig(config).pluginAllowedModels);
}

/** Trusted price table (USD per 1M tokens); unpriced models are refused. */
export function resolveHostModelPrices(config: unknown): ModelPriceTable {
    return parseModelPrices(adminConfig(config).pluginModelPrices);
}

/** A token price alone does not bound an image request. Require an operator
 * supplied worst-case cost for the permitted sizes, quality and references.
 * This value never comes from a plugin, and cannot authorize a hidden model. */
export function resolveImageBudget(config: unknown, model: string) {
    if (!resolveAllowedModels(config).includes(model)) return null;
    const price = resolveHostModelPrices(config)[model];
    if (!price || !(price.promptPerMillion > 0 && price.completionPerMillion > 0)) return null;
    let raw = adminConfig(config).pluginModelPrices;
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { return null; }
    }
    const amount = (raw as Record<string, { maxImageUsd?: unknown }> | null)?.[model]?.maxImageUsd;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
    return { ...price, maxImageUsd: amount };
}
