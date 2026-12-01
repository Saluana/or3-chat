type Env = Record<string, string | undefined>;
type Policy = Record<string, string | number>;
export const operatorSchema: object;
export function readOperatorConfig(
    directory: string,
    env?: Env,
): {
    operations?: {
        backups?: { keepPerCategory?: number };
        deadlines?: { startupHealthSeconds?: number; updateSeconds?: number };
    };
};
export function assertOperatorConfig(input: string, file: string, env?: Env): void;
export function resolveOperatorConfig(
    directory: string,
    env?: Env,
): { environment: Env; publicPolicy: Policy; privatePolicy: Policy };
