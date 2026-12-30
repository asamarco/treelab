import { TreeNode } from '@/lib/types';
import { getContextualOrder } from '@/lib/utils';
import { WritableDraft } from "immer";

// Local helper function to avoid reference errors.
export const findNodeAndParentInDraft = (nodeId: string, nodes: WritableDraft<TreeNode>[]): { node: WritableDraft<TreeNode>; parent: WritableDraft<TreeNode> | null } | null => {
  for (const node of nodes) {
    if (node.id === nodeId) {
      return { node, parent: null };
    }
    if (node.children) {
      const found = findNodeAndParentInDraft(nodeId, node.children);
      if (found) {
        return { ...found, parent: found.parent || node };
      }
    }
  }
  return null;
};

// Re-creates the nested `children` array structure from a flat list of nodes with `parentIds`.
export const reconstructTree = (nodes: (TreeNode | WritableDraft<TreeNode>)[]): WritableDraft<TreeNode>[] => {
  const nodeMap = new Map<string, WritableDraft<TreeNode>>();
  // First pass: Create a new mutable object for each node to avoid read-only errors.
  nodes.forEach(node => {
    // This spread creates a new object that Immer can safely mutate.
    const mutableNode = { ...node, children: [] } as WritableDraft<TreeNode>;
    nodeMap.set(mutableNode.id, mutableNode);
  });

  const rootNodes: WritableDraft<TreeNode>[] = [];

  // Second pass: Build the hierarchy using object references from our mutable map.
  nodeMap.forEach(node => {
    const parentIds = (node.parentIds && node.parentIds.length > 0) ? node.parentIds : ['root'];

    parentIds.forEach(parentId => {
      if (parentId === 'root') {
        if (!rootNodes.some(rn => rn.id === node.id)) {
          // Push the mutable version from the map
          rootNodes.push(nodeMap.get(node.id)!);
        }
      } else {
        const parent = nodeMap.get(parentId);
        if (parent) {
          if (!parent.children.some(child => child.id === node.id)) {
            // Push the mutable version from the map
            parent.children.push(nodeMap.get(node.id)!);
          }
        }
      }
    });
  });

  const sortChildrenRecursive = (nodesToSort: WritableDraft<TreeNode>[], parentId: string | null) => {
    if (!nodesToSort || nodesToSort.length === 0) return;
    nodesToSort.sort((a, b) => getContextualOrder(a, nodesToSort, parentId) - getContextualOrder(b, nodesToSort, parentId));
    nodesToSort.forEach(node => {
      if (node.children && node.children.length > 0) {
        sortChildrenRecursive(node.children, node.id);
      }
    });
  };

  // Sort all children at every level
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const checkCycle = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new Error('Tree structure contains a cycle');
    }
    visiting.add(id);
    const node = nodeMap.get(id);
    if (node?.parentIds) {
      for (const pid of node.parentIds) {
        if (pid !== 'root' && nodeMap.has(pid)) {
          checkCycle(pid);
        }
      }
    }
    visiting.delete(id);
    visited.add(id);
  };
  nodeMap.forEach((_, id) => checkCycle(id));

  sortChildrenRecursive(rootNodes, null);

  return rootNodes;
};

// Resequences the order property of siblings within an Immer draft.
export const resequenceSiblingsInDraft = (
  siblings: WritableDraft<TreeNode>[],
  parentId: string | null
) => {
  const key = parentId ?? 'root';

  const sortedSiblings = [...siblings].sort((a, b) => getContextualOrder(a, siblings, parentId) - getContextualOrder(b, siblings, parentId));

  sortedSiblings.forEach((sibling, index) => {
    const pIndex = (sibling.parentIds || []).indexOf(key);
    if (pIndex !== -1) {
      const nodeInDraft = siblings.find(s => s.id === sibling.id);
      if (nodeInDraft) {
        const newOrder = [...nodeInDraft.order];
        newOrder[pIndex] = index; // Explicitly set to zero-based index
        nodeInDraft.order = newOrder;
      }
    }
  });
};

/**
 * Flattens a tree into a Map keyed by node id (one entry per id).
 * The LAST visited instance in depth-first order wins, because reconstructTree
 * and moveNodesAction depend on this semantics.
 */
export function flattenTree<T extends TreeNode>(nodes: T[]): Map<string, T> {
  const map = new Map<string, T>();
  const walk = (list: T[]) => {
    list.forEach((n) => {
      map.set(n.id, n);
      if (n.children) walk(n.children as T[]);
    });
  };
  walk(nodes);
  return map;
}

export function forEachInstance<T extends TreeNode>(
  nodes: T[],
  nodeId: string,
  fn: (instance: T, parentNode: T | null) => void,
  parentNode: T | null = null
): void {
  for (const n of nodes) {
    if (n.id === nodeId) {
      fn(n, parentNode);
    }
    if (n.children && n.children.length > 0) {
      forEachInstance(n.children as T[], nodeId, fn, n);
    }
  }
}

export interface MoveTargetDescriptor {
  nodeId: string;
  targetNodeId: string;
  position: 'child' | 'sibling';
  targetContextualParentId: string | null;
}

export type ValidateMoveTargetsResult =
  | { ok: true }
  | { ok: false; code: 'target-in-selection' | 'target-in-descendants' };

function collectDescendantIds(node: TreeNode, out: Set<string>): void {
  if (!node.children) return;
  for (const child of node.children) {
    out.add(child.id);
    collectDescendantIds(child, out);
  }
}

export function validateMoveTargets(
  moves: MoveTargetDescriptor[],
  tree: TreeNode[],
  options: { checkTargetInSelection?: boolean } = {}
): ValidateMoveTargetsResult {
  const checkTargetInSelection = options.checkTargetInSelection ?? true;
  const movedIds = new Set(moves.map((m) => m.nodeId));

  for (const m of moves) {
    if (checkTargetInSelection && m.position === 'sibling' && movedIds.has(m.targetNodeId)) {
      return { ok: false, code: 'target-in-selection' };
    }

    const newParentId = m.position === 'child' ? m.targetNodeId : m.targetContextualParentId;
    if (newParentId !== null && newParentId !== 'start' && newParentId !== 'end') {
      if (newParentId === m.nodeId) {
        return { ok: false, code: 'target-in-descendants' };
      }
      const descendants = new Set<string>();
      forEachInstance(tree, m.nodeId, (inst) => {
        collectDescendantIds(inst, descendants);
      });
      if (descendants.has(newParentId)) {
        return { ok: false, code: 'target-in-descendants' };
      }
    }
  }

  return { ok: true };
}

export function getMoveTargetErrorMessage(code: 'target-in-selection' | 'target-in-descendants'): string {
  return code === 'target-in-descendants'
    ? "Cannot move here: a node can't be placed inside itself or its own descendants"
    : 'Cannot move here: the destination is part of the selection';
}

export function findCloneParentConflict(
  nodeIds: string[],
  targetParentKey: string,
  tree: TreeNode[]
): TreeNode | undefined {
  const flat = flattenTree(tree);
  for (const id of nodeIds) {
    const n = flat.get(id);
    if (n && n.parentIds?.includes(targetParentKey)) {
      return n;
    }
  }
  return undefined;
}
