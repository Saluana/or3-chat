import { defineAdminUserMutation } from '../../../admin/admin-user-mutation';

export default defineAdminUserMutation('grantAdmin', { mutation: true, superAdminOnly: true });
