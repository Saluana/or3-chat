import { adminWebhookScope } from '../_helpers';
import { createWebhookLogsHandler } from '../../../webhooks/route-factories';

export default createWebhookLogsHandler(adminWebhookScope);
