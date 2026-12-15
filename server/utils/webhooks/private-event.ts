// This event carries a redemption credential. Never persist or forward its arguments.
export const isPrivateWebhookEvent = (name: string) => name.trim() === 'auth.invite:action:created';
