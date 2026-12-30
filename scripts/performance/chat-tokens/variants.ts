/** Request shapes to compare. `shipped` is what the app sends today. */
export type Variant = {
    /** Show the decision model the previous reply, as the app does. */
    reply: boolean;
    /** Use the tool description and hint label from before the "already has the answer" wording. */
    oldWording?: boolean;
    /** Send every schema, as with Smart tool selection turned off. */
    allSchemas?: boolean;
};

export const variants: Record<string, Variant> = {
    shipped: { reply: true },
    'wording-only': { reply: false },
    before: { reply: false, oldWording: true },
    'all-schemas': { reply: false, oldWording: true, allSchemas: true },
};
