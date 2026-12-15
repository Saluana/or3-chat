import { defineEventHandler, setResponseStatus } from 'h3';
import { accountRequest, confirmationBody } from '../../../utils/account-deletion/endpoint';

export default defineEventHandler(async event => {
    const { service, subject, body } = await accountRequest(event, confirmationBody);
    const receipt = await service.confirm(event, subject, body);
    setResponseStatus(event, 202);
    return receipt;
});
