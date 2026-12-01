import { operator } from './shared/config/source-env';
import { buildOr3CloudConfigFromEnv } from './server/admin/config/resolve-config';

export const or3CloudConfig = buildOr3CloudConfigFromEnv(operator.environment);
