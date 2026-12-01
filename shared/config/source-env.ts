import 'dotenv/config';
import { resolveOperatorConfig } from './operator-config.mjs';
export const operator = resolveOperatorConfig(process.cwd());
