import { parseArgs } from 'node:util';
import { seedVaultInventory } from '../../server/secrets/account-catalog';

try {
    const { values, tokens } = parseArgs({ tokens: true, options: {
        database: { type: 'string' }, receipt: { type: 'string' }, catalog: { type: 'string' },
        namespace: { type: 'string' }, 'vault-id': { type: 'string' }, rescan: { type: 'boolean' },
    } });
    const keys = tokens.filter(t => t.kind === 'option').map(t => t.name);
    const { database, receipt, catalog, namespace, 'vault-id': vaultId, rescan } = values;
    if (new Set(keys).size !== keys.length || !database || !receipt || !catalog || !namespace || !vaultId) throw new Error();
    seedVaultInventory({ path: catalog, namespace, vaultId }, database, receipt, Boolean(rescan));
    console.log(JSON.stringify({ ok: true, action: rescan ? 'rescanned' : 'initialized' }));
} catch {
    console.error('Account credential inventory needs a private catalog, stopped vault and matching trusted verification receipt.');
    process.exitCode = 1;
}
