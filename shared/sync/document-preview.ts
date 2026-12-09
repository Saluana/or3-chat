import { z } from 'zod';

/** An optional read-through view, never a sync record or editable document. */
export const documentPreviewSchema = z.object({
    workspaceId: z.string().min(1).max(200),
    documentId: z.string().min(1).max(200),
    title: z.string().max(200),
    excerpt: z.string().max(900).refine(text => text.trim().length > 0),
});

export type DocumentPreview = z.infer<typeof documentPreviewSchema>;
