import { defineEventHandler } from 'h3';
import { accountRequest, previewBody } from '../../../utils/account-deletion/endpoint';

export default defineEventHandler(async event => {
    const { service, subject } = await accountRequest(event, previewBody);
    return service.preview(subject);
});
