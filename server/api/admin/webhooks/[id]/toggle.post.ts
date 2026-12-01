import { adminWebhookScope } from '../_helpers';
import { createWebhookToggleHandler } from '../../../webhooks/route-factories';

export default createWebhookToggleHandler(adminWebhookScope);
