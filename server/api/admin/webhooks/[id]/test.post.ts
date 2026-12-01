import { adminWebhookScope } from '../_helpers';
import { createWebhookTestHandler } from '../../../webhooks/route-factories';

export default createWebhookTestHandler(adminWebhookScope);
