import { policyNumber } from '../config/operator-policy';

export const maxChatReferenceBytes = policyNumber('chat.attachments.maxCloudReferenceMiB', 16) * 1024 * 1024;
export const maxChatModelImages = policyNumber('chat.attachments.maxModelImagesPerRequest', 5);
