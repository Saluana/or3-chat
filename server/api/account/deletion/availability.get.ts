import { defineEventHandler, setResponseHeader } from 'h3';
import { accountDeletionEnabled } from '../../../utils/account-deletion/registry';

export default defineEventHandler(event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    return { enabled: accountDeletionEnabled() };
});
