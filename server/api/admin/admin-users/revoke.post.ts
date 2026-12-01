import { defineAdminUserMutation } from '../../../admin/admin-user-mutation';

export default defineAdminUserMutation('revokeAdmin', { mutation: true, superAdminOnly: true });
