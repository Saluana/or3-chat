import { userWebhookScope } from '../_helpers';
import { createWebhookTestHandler } from '../route-factories';

export default createWebhookTestHandler(userWebhookScope);
