import { userWebhookScope } from '../_helpers';
import { createWebhookLogsHandler } from '../route-factories';

export default createWebhookLogsHandler(userWebhookScope);
