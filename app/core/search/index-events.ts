/** Events shared by the command palette and mention title index.
 * Keep this data independent of both lazy search implementations.
 */
export const searchIndexEvents = {
    sync: [
        'sync.bootstrap:action:complete',
        'sync.pull:action:applied',
        'sync.rescan:action:completed',
    ],
    posts: [
        'db.posts.create:action:after',
        'db.posts.upsert:action:after',
        'db.posts.delete:action:soft:after',
        'db.posts.delete:action:hard:after',
    ],
    documents: [
        'db.documents.create:action:after',
        'db.documents.update:action:after',
        'db.documents.delete:action:soft:after',
        'db.documents.delete:action:hard:after',
    ],
    threadWrites: [
        'db.threads.create:action:after',
        'db.threads.upsert:action:after',
        'db.threads.fork:action:after',
        'branch.fork:action:after',
    ],
    threadDeletes: [
        'db.threads.delete:action:soft:after',
        'db.threads.delete:action:hard:after',
    ],
    fileCreated: 'db.files.create:action:after',
    fileVisibility: [
        'db.files.restore:action:after',
        'db.files.delete:action:soft:after',
        'db.files.delete:action:hard:after',
    ],
} as const;
