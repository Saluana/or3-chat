import { userWebhookScope } from './_helpers';
import { createWebhookDeleteHandler } from './route-factories';

export default createWebhookDeleteHandler(userWebhookScope);
