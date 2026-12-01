import { userWebhookScope } from '../_helpers';
import { createWebhookToggleHandler } from '../route-factories';

export default createWebhookToggleHandler(userWebhookScope);
