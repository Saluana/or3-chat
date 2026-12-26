export const DEFAULT_UI_TREE_BUDGETS = Object.freeze({
    // A workspace surface (navigation plus a list plus an inspector) is a real
    // product tree, not a card: these budgets size the renderer, and stay well
    // inside the RPC wire caps (256 KiB / 20k values) so a valid tree is never
    // refused by the transport after the renderer accepted it.
    maxUiTreeDepth: 12,
    maxUiTreeNodes: 1000,
    maxUiTextBytes: 64 * 1024,
    maxUiTreeItems: 12_000,
});

export type UiTreeValidation =
    | {
          readonly ok: true;
          readonly nodes: number;
          readonly depth: number;
          readonly textBytes: number;
          readonly items: number;
      }
    | {
          readonly ok: false;
          readonly code: 'budget-exceeded';
          readonly kind:
              | 'ui-tree-depth'
              | 'ui-tree-nodes'
              | 'ui-text-bytes'
              | 'ui-tree-items';
          readonly message: string;
      };

/** Structural shape shared by every declarative primitive set. */
type BudgetedNode = {
    readonly type?: unknown;
    readonly text?: unknown;
    readonly children?: unknown;
};

function childNodesOf(node: BudgetedNode): readonly BudgetedNode[] {
    return Array.isArray(node.children)
        ? (node.children as readonly BudgetedNode[])
        : [];
}

/**
 * Validate a declarative UI tree against depth, node, item and text budgets.
 *
 * One bounded pass: every string the renderer can show counts (text, markdown,
 * captions, table cells, list labels/descriptions, option labels, placeholders and
 * field values), and every array entry and object member counts toward the item
 * budget, so a table full of large cells cannot hide behind "one node with no
 * text". Traversal stops at the first breach. Runs in addition to (never instead
 * of) schema validation.
 */
export function validateUiTreeBudgets(
    tree: BudgetedNode,
    budgets: Readonly<Record<keyof typeof DEFAULT_UI_TREE_BUDGETS, number>> = DEFAULT_UI_TREE_BUDGETS
): UiTreeValidation {
    let nodes = 0;
    let textBytes = 0;
    let items = 0;
    let maxDepth = 0;

    type Failure = Extract<UiTreeValidation, { ok: false }>;

    const exceed = (
        kind: Failure['kind'],
        message: string
    ): Failure => ({ ok: false, code: 'budget-exceeded', kind, message });

    const addItems = (count: number): Failure | null => {
        items += count;
        if (items > budgets.maxUiTreeItems) {
            return exceed(
                'ui-tree-items',
                `UI tree has more than ${budgets.maxUiTreeItems} items`
            );
        }
        return null;
    };

    const addText = (value: string): Failure | null => {
        textBytes += new TextEncoder().encode(value).byteLength;
        if (textBytes > budgets.maxUiTextBytes) {
            return exceed(
                'ui-text-bytes',
                `UI tree text exceeds ${budgets.maxUiTextBytes} bytes`
            );
        }
        return null;
    };

    /** Walks any value the renderer may read; returns the first breach. */
    const walkData = (value: unknown): Failure | null => {
        if (typeof value === 'string') return addText(value);
        if (Array.isArray(value)) {
            const counted = addItems(value.length);
            if (counted) return counted;
            for (const entry of value) {
                const failure = walkData(entry);
                if (failure) return failure;
            }
            return null;
        }
        if (typeof value === 'object' && value !== null) {
            const entries = Object.entries(value as Record<string, unknown>);
            const counted = addItems(entries.length);
            if (counted) return counted;
            for (const [, entry] of entries) {
                const failure = walkData(entry);
                if (failure) return failure;
            }
            return null;
        }
        return null;
    };

    const walk = (node: BudgetedNode, depth: number): Failure | null => {
        if (depth > budgets.maxUiTreeDepth) {
            return exceed(
                'ui-tree-depth',
                `UI tree depth exceeds ${budgets.maxUiTreeDepth}`
            );
        }
        maxDepth = Math.max(maxDepth, depth);
        nodes += 1;
        if (nodes > budgets.maxUiTreeNodes) {
            return exceed(
                'ui-tree-nodes',
                `UI tree has more than ${budgets.maxUiTreeNodes} nodes`
            );
        }

        let children: readonly BudgetedNode[] = [];
        for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
            // `type` is the structural discriminator, not rendered content.
            if (key === 'children') {
                children = childNodesOf(node);
                continue;
            }
            if (key === 'type') continue;
            const failure = walkData(value);
            if (failure) return failure;
        }

        const counted = addItems(children.length);
        if (counted) return counted;
        for (const child of children) {
            const failure = walk(child, depth + 1);
            if (failure) return failure;
        }
        return null;
    };

    const failure = walk(tree as BudgetedNode, 1);
    if (failure) return failure;
    return { ok: true, nodes, depth: maxDepth, textBytes, items };
}
