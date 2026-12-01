import { adminWebhookScope } from './_helpers';
import { createWebhookDeleteHandler } from '../../webhooks/route-factories';

export default createWebhookDeleteHandler(adminWebhookScope);
