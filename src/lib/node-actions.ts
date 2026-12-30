/**
 * @fileoverview
 * This module contains all the functions for performing actions on tree nodes.
 * These functions are designed to be called from the `useTreeRoots` hook and
 * encapsulate the logic for creating and executing commands for undo/redo,
 * as well as calling the necessary database services.
 */
"use client";

import {
  TreeNode,
  Template,
  Command,
  UpdateTreeFileCommand,
  AddNodesCommand,
  UpdateNodesCommand,
  DeleteNodesCommand,
  MoveNodesCommand,
  ClipboardState,
  User,
  TreeFile,
  ReorderNodesCommand,
  ActionContext,
  PasteAsClonesCommand,
  UseTreeRootsResult,
  TreeContextType,
} from '@/lib/types';
import {
  createNode as createNodeInDb,
  updateNode as updateNodeInDb,
  batchUpdateNodes,
  addParentToNode,
  reorderSiblingsForAdd,
  resequenceSiblings,
  batchCreateNodes,
  batchDeleteNodes,
  removeParentFromNode,
  findNodeById,
} from '@/lib/data-service';
import { generateNodeName, deepCloneNode, getContextualOrder, generateClientSideId } from '@/lib/utils';
import { WritableDraft } from "immer";
import { arrayMove } from "@dnd-kit/sortable";
import { useToast } from '@/hooks/use-toast';
import {
  findNodeAndParentInDraft,
  flattenTree,
  forEachInstance,
  reconstructTree,
  resequenceSiblingsInDraft,
  validateMoveTargets,
  getMoveTargetErrorMessage,
} from '@/lib/tree-draft-utils';



// Internal helper for node creation
export async function addNodesAction(
  ctx: ActionContext,
  nodesToAdd: (Omit<TreeNode, 'id' | 'children'> & { _id?: string; id?: string, children?: any[] })[]
): Promise<void> {
  const { activeTree, currentUser, executeCommand, findNodeAndParent } = ctx;
  if (!nodesToAdd.length || !activeTree?.id) return;

  const nodesWithIds = nodesToAdd.map(n => {
    const newId = n.id || generateClientSideId();
    return {
      ...n,
      id: newId,
      _id: newId,
    };
  });

  const firstNode = nodesWithIds[0];
  const parentIdForSequencing = firstNode.parentIds?.[0] || 'root';
  const parentNode = parentIdForSequencing === 'root' ? null : findNodeAndParent(parentIdForSequencing, activeTree.tree)?.node;
  const siblings = parentNode ? parentNode.children : (activeTree.tree || []);

  const order = getContextualOrder(firstNode as any, siblings, parentIdForSequencing === 'root' ? null : parentIdForSequencing);

  const originalSiblingOrders = (siblings || [])
    .filter(s => getContextualOrder(s, siblings, parentIdForSequencing === 'root' ? null : parentIdForSequencing) >= order)
    .map(s => ({ id: s.id, order: [...s.order] }));

  const flattenedNodesForDb: any[] = [];
  const flattenAndPrep = (nodes: any[], parentId: string | null) => {
    nodes.forEach(node => {
      const { children, ...rest } = node;
      flattenedNodesForDb.push({
        ...rest,
        order: node.order,
        treeId: activeTree.id,
        userId: currentUser?.id,
      });
      if (children) {
        flattenAndPrep(children, node.id);
      }
    });
  };
  flattenAndPrep(nodesWithIds, parentIdForSequencing === 'root' ? null : parentIdForSequencing);

  const command: AddNodesCommand = {
    type: 'ADD_NODES',
    payload: { nodes: nodesWithIds as TreeNode[] },
    originalState: { siblingOrders: originalSiblingOrders },
    execute: (draft: WritableDraft<TreeFile[]>) => {
      const treeToUpdate = draft.find((t: TreeFile) => t.id === activeTree.id);
      if (!treeToUpdate) return;

      let allNodesMap = flattenTree(treeToUpdate.tree);

      // --- Optimistic UI Update for Sibling Order ---
      const parentKey = parentIdForSequencing === 'root' ? null : parentIdForSequencing;
      const parentNodeInDraft = parentKey ? allNodesMap.get(parentKey) : null;
      const siblingsInDraft = parentNodeInDraft ? parentNodeInDraft.children : treeToUpdate.tree;

      const topLevelNodesCount = nodesWithIds.filter(n => n.parentIds.includes(parentKey || 'root')).length;

      siblingsInDraft.forEach(sibling => {
        const contextualOrder = getContextualOrder(sibling, siblingsInDraft, parentKey);
        if (contextualOrder >= order) {
          const pIndex = (sibling.parentIds || []).indexOf(parentKey || 'root');
          if (pIndex !== -1) {
            const newOrder = [...sibling.order];
            newOrder[pIndex] = contextualOrder + topLevelNodesCount;
            sibling.order = newOrder;
          }
        }
      });

      // Add the new nodes to the map
      nodesWithIds.forEach(newNode => {
        allNodesMap.set(newNode.id, { ...newNode, children: [] } as WritableDraft<TreeNode>);
      });

      treeToUpdate.tree = reconstructTree(Array.from(allNodesMap.values()));
    },
    post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      await reorderSiblingsForAdd(activeTree.id, parentIdForSequencing === 'root' ? null : parentIdForSequencing, order, timestamp, nodesToAdd.length);
      await batchCreateNodes([...flattenedNodesForDb].reverse(), timestamp);
    },
    undo: async (timestamp?: string) => {
      const undoUpdates: { id: string, updates: Partial<TreeNode> }[] = [];
      command.originalState.siblingOrders.forEach(sibling => {
        undoUpdates.push({ id: sibling.id, updates: { order: sibling.order } });
      });

      await Promise.all([
        batchDeleteNodes(command.payload.nodes.map(node => ({
          nodeId: node.id,
          parentIdToUnlink: null // The entire node is deleted on undo
        })), timestamp),
        batchUpdateNodes(undoUpdates, timestamp)
      ]);
    },
    redo: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      const parentId = command.payload.nodes[0].parentIds?.[0] || 'root';
      const parentNodeForRedo = parentId === 'root' ? null : findNodeAndParent(parentId, finalTreeFile?.tree || [])?.node;
      const siblingsForRedo = parentNodeForRedo ? parentNodeForRedo.children : finalTreeFile?.tree || [];
      const baseOrder = command.payload.nodes[0].order[0];

      await reorderSiblingsForAdd(activeTree.id, parentId === 'root' ? null : parentId, baseOrder, timestamp, command.payload.nodes.length);
      await batchCreateNodes([...flattenedNodesForDb].reverse(), timestamp);

      if (finalTreeFile) {
        const finalParentNode = parentId === 'root' ? null : findNodeAndParent(parentId, finalTreeFile.tree)?.node;
        const finalSiblings = finalParentNode ? finalParentNode.children : finalTreeFile.tree;

        const siblingOrderUpdates = (finalSiblings || [])
          .map((sibling) => {
            const contextualOrder = getContextualOrder(sibling, finalSiblings, parentId === 'root' ? null : parentId);
            const parentIndex = (sibling.parentIds || []).indexOf(parentId || "root");
            if (parentIndex === -1) return null;

            const newOrder = [...sibling.order];
            newOrder[parentIndex] = contextualOrder;

            if (JSON.stringify(sibling.order) !== JSON.stringify(newOrder)) {
              return { id: sibling.id, updates: { order: newOrder } };
            }
            return null;
          })
          .filter((u): u is { id: string; updates: { order: number[] } } => u !== null);

        if (siblingOrderUpdates.length > 0) {
          await batchUpdateNodes(siblingOrderUpdates, timestamp);
        }
      }
    },
    getUndoState: (draft: WritableDraft<TreeFile[]>, command: Command) => {
      const { activeTreeId } = ctx;
      const treeToUpdate = draft.find((t) => t.id === activeTreeId);
      if (treeToUpdate) {
        const nodesToRemove = new Set((command as AddNodesCommand).payload.nodes.map(n => n.id));

        const allNodesMap = flattenTree(treeToUpdate.tree);

        // Restore sibling order
        (command as AddNodesCommand).originalState.siblingOrders.forEach(siblingOrder => {
          const nodeInMap = allNodesMap.get(siblingOrder.id);
          if (nodeInMap) {
            (nodeInMap as WritableDraft<TreeNode>).order = [...siblingOrder.order];
          }
        });

        const remainingNodes = Array.from(allNodesMap.values()).filter(n => !nodesToRemove.has(n.id));
        treeToUpdate.tree = reconstructTree(remainingNodes);
      }
    },
  };

  await executeCommand(command, true);
}

export async function addRootNodeAction(
  ctx: ActionContext,
  nodeData: Partial<Omit<TreeNode, 'id' | 'children'>>
) {
  const { activeTree, currentUser } = ctx;
  if (!activeTree) return; // Should not happen if called from UI with active tree

  const fullNodeData = {
    ...nodeData,
    treeId: activeTree.id,
    userId: currentUser?.id,
    parentIds: ['root'],
    order: [(activeTree.tree || []).length],
  } as Omit<TreeNode, 'id' | 'children'>;

  await addNodesAction(ctx, [fullNodeData]);
}

export async function addChildNodeAction(
  ctx: ActionContext,
  parentNodeId: string,
  childNodeData: Partial<Omit<TreeNode, "id" | "children">>,
  contextualParentId: string | null
) {
  const { activeTree, currentUser, findNodeAndParent } = ctx;
  if (!activeTree) return;
  const parentNode = findNodeAndParent(parentNodeId, activeTree.tree)?.node;
  const children = parentNode?.children || [];

  const maxOrder = children.length > 0
    ? Math.max(...children.map(c => getContextualOrder(c, children, parentNodeId)))
    : -1;
  const newOrder = maxOrder + 1;

  const fullNodeData = {
    ...childNodeData,
    treeId: activeTree.id,
    userId: currentUser?.id,
    parentIds: [parentNodeId],
    order: [newOrder],
  } as Omit<TreeNode, 'id' | 'children'>;

  await addNodesAction(ctx, [fullNodeData]);
}

export async function addSiblingNodeAction(
  ctx: ActionContext,
  siblingNodeId: string,
  nodeToAddData: Partial<Omit<TreeNode, 'id' | 'children'>>,
  contextualParentId: string | null
) {
  const { activeTree, currentUser, findNodeAndContextualParent } = ctx;
  if (!activeTree) return;
  const parentInfo = findNodeAndContextualParent(siblingNodeId, contextualParentId, activeTree.tree);
  const parentNode = parentInfo?.parent;
  const siblings = parentNode ? parentNode.children : (activeTree.tree || []);
  const siblingNode = siblings.find(s => s.id === siblingNodeId);

  if (!siblingNode) return;

  const newOrder = getContextualOrder(siblingNode, siblings, contextualParentId) + 1;

  const fullNodeData = {
    ...nodeToAddData,
    treeId: activeTree.id,
    userId: currentUser?.id,
    parentIds: [parentNode?.id || 'root'],
    order: [newOrder],
  } as Omit<TreeNode, 'id' | 'children'>;

  await addNodesAction(ctx, [fullNodeData]);
}

export async function updateNodeAction(
  ctx: ActionContext,
  nodeId: string,
  newNodeData: Partial<Omit<TreeNode, 'id' | 'children'>>
) {
  const { activeTree, activeTreeId, executeCommand, findNodeAndParent } = ctx;
  if (!activeTree) return;
  const nodeInfo = findNodeAndParent(nodeId, activeTree.tree);
  if (!nodeInfo) return;
  const originalNode = { ...nodeInfo.node, data: { ...nodeInfo.node.data } }; // Deep enough copy for this

  const ALLOWED_UPDATE_KEYS = ['name', 'data', 'templateId', 'isStarred', 'parentIds', 'order'] as const;
  const changedKeys = Object.keys(newNodeData).filter((key) => {
    if (!(ALLOWED_UPDATE_KEYS as readonly string[]).includes(key)) return false;
    const newVal = key === 'isStarred' ? !!(newNodeData as any)[key] : (newNodeData as any)[key];
    const curVal = key === 'isStarred' ? !!(originalNode as any)[key] : (originalNode as any)[key];
    return JSON.stringify(newVal) !== JSON.stringify(curVal);
  });
  if (changedKeys.length === 0) return;

  const filteredUpdates: Partial<Omit<TreeNode, 'id' | 'children'>> = {};
  const originalData: Partial<Omit<TreeNode, 'id' | 'children'>> = {};
  for (const key of changedKeys) {
    if (key === 'isStarred') {
      filteredUpdates.isStarred = !!(newNodeData as any).isStarred;
      originalData.isStarred = !!originalNode.isStarred;
    } else {
      (filteredUpdates as any)[key] = (newNodeData as any)[key];
      (originalData as any)[key] = (originalNode as any)[key];
    }
  }

  const command: UpdateNodesCommand = {
    type: 'UPDATE_NODES',
    payload: [{ nodeId, updates: filteredUpdates, originalData }],
    execute: (draft: WritableDraft<TreeFile[]>) => {
      const tree = draft.find((t: TreeFile) => t.id === activeTreeId)?.tree;
      if (!tree) return;
      forEachInstance(tree, nodeId, (instance) => {
        Object.assign(instance, newNodeData);
      });
    },
    post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      await updateNodeInDb(nodeId, filteredUpdates, timestamp);
    },
    undo: async (timestamp?: string) => {
      const { originalData } = command.payload[0];
      await updateNodeInDb(nodeId, originalData, timestamp);
    },
    getUndoState: (draft: WritableDraft<TreeFile[]>, command: Command) => {
      const { nodeId, originalData } = (command as UpdateNodesCommand).payload[0];
      const tree = draft.find((t: TreeFile) => t.id === activeTreeId)?.tree;
      if (!tree) return;
      forEachInstance(tree, nodeId, (instance) => {
        Object.assign(instance, originalData);
      });
    }
  };
  await executeCommand(command);
}

export async function batchUpdateNodesDataAction(
  ctx: ActionContext,
  instanceIds: string[],
  data: Record<string, any>
) {
  const { activeTree, activeTreeId, executeCommand, findNodeAndParent, getTemplateById } = ctx;
  if (!activeTree || instanceIds.length === 0 || !getTemplateById) return;

  const nodeIds = Array.from(new Set(instanceIds.map(id => id.split('_')[0])));

  const updatesPayload: { nodeId: string; updates: Partial<TreeNode>; originalData: Partial<TreeNode> }[] = [];

  nodeIds.forEach(nodeId => {
    const nodeInfo = findNodeAndParent(nodeId, activeTree.tree);
    if (nodeInfo) {
      const originalNode = nodeInfo.node;
      const newData = { ...originalNode.data, ...data };

      const template = getTemplateById(originalNode.templateId);
      const updates: Partial<TreeNode> = { data: newData };
      const originalData: Partial<TreeNode> = { data: originalNode.data };

      if (template) {
        const newName = generateNodeName(template, newData);
        if (newName !== originalNode.name) {
          updates.name = newName;
          originalData.name = originalNode.name;
        }
      }

      updatesPayload.push({
        nodeId,
        updates,
        originalData,
      });
    }
  });

  if (updatesPayload.length === 0) return;

  const command: UpdateNodesCommand = {
    type: 'UPDATE_NODES',
    payload: updatesPayload,
    execute: (draft: WritableDraft<TreeFile[]>) => {
      const treeToUpdate = draft.find((t: TreeFile) => t.id === activeTreeId);
      if (!treeToUpdate) return;

      let allNodesMap = flattenTree(treeToUpdate.tree);

      updatesPayload.forEach(({ nodeId, updates }) => {
        const nodeToUpdate = allNodesMap.get(nodeId);
        if (nodeToUpdate) {
          Object.assign(nodeToUpdate, updates);
        }
      });

      treeToUpdate.tree = reconstructTree(Array.from(allNodesMap.values()));
    },
    post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      const dbUpdates = updatesPayload.map(p => ({ id: p.nodeId, updates: p.updates }));
      await batchUpdateNodes(dbUpdates, timestamp);
    },
    undo: async (timestamp?: string) => {
      const undoUpdates = updatesPayload.map(p => ({
        id: p.nodeId,
        updates: p.originalData,
      }));
      await batchUpdateNodes(undoUpdates, timestamp);
    },
    getUndoState: (draft: WritableDraft<TreeFile[]>, command: Command) => {
      const treeToUpdate = draft.find((t) => t.id === activeTreeId);
      if (!treeToUpdate) return;

      const allNodesMap = flattenTree(treeToUpdate.tree);

      (command as UpdateNodesCommand).payload.forEach(({ nodeId, originalData }) => {
        const nodeToUpdate = allNodesMap.get(nodeId);
        if (nodeToUpdate) {
          Object.assign(nodeToUpdate, originalData);
        }
      });

      treeToUpdate.tree = reconstructTree(Array.from(allNodesMap.values()));
    }
  };
  await executeCommand(command);
}

export async function updateNodeNamesForTemplateAction(ctx: ActionContext, template: Template) {
  const { activeTree, activeTreeId, executeCommand, findNodeAndParent } = ctx;
  if (!activeTree) return;

  const updatesById = new Map<string, Partial<TreeNode>>();
  const originalNodes: { [key: string]: Partial<TreeNode> } = {};

  const traverseAndCheck = (nodes: TreeNode[]) => {
    for (const node of nodes) {
      if (node.templateId === template.id && !updatesById.has(node.id)) {
        const newName = generateNodeName(template, node.data);
        if (newName !== node.name) {
          updatesById.set(node.id, { name: newName });
          originalNodes[node.id] = { name: node.name };
        }
      }
      if (node.children) traverseAndCheck(node.children);
    }
  };
  traverseAndCheck(activeTree.tree);

  const updates = Array.from(updatesById.entries()).map(([id, updates]) => ({ id, updates }));

  if (updates.length > 0) {

    const command: UpdateNodesCommand = {
      type: 'UPDATE_NODES',
      payload: updates.map(u => ({ nodeId: u.id, updates: u.updates, originalData: originalNodes[u.id] })),
      execute: (draft: WritableDraft<TreeFile[]>) => {
        const tree = draft.find((t: TreeFile) => t.id === activeTreeId)?.tree;
        if (!tree) return;
        updatesById.forEach((nodeUpdates, id) => {
          forEachInstance(tree, id, (instance) => {
            Object.assign(instance, nodeUpdates);
          });
        });
      },
      post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
        await batchUpdateNodes(updates, timestamp);
      },
      undo: async (timestamp?: string) => {
        const undoUpdates: { id: string, updates: Partial<TreeNode> }[] = [];
        updates.forEach(({ id }) => {
          undoUpdates.push({ id, updates: originalNodes[id] });
        });
        await batchUpdateNodes(undoUpdates, timestamp);
      },
      getUndoState: (draft: WritableDraft<TreeFile[]>, command: Command) => {
        const tree = draft.find((t: TreeFile) => t.id === activeTreeId)?.tree;
        if (!tree) return;
        (command as UpdateNodesCommand).payload.forEach(({ nodeId, originalData }) => {
          forEachInstance(tree, nodeId, (instance) => {
            Object.assign(instance, originalData);
          });
        });
      }
    };
    await executeCommand(command);
  }
}

const TEXT_LIKE_FIELD_TYPES = new Set(['text', 'textarea', 'dropdown', 'dynamic-dropdown']);

export function mapDataToTemplate(
  oldTemplate: Template | undefined,
  newTemplate: Template,
  data: Record<string, any>
): Record<string, any> {
  const newData: Record<string, any> = {};
  if (!oldTemplate) return newData;
  newTemplate.fields.forEach((newField) => {
    const oldField = oldTemplate.fields.find((f) => f.name === newField.name);
    if (!oldField || data[oldField.id] === undefined) return;
    const compatible =
      oldField.type === newField.type ||
      (TEXT_LIKE_FIELD_TYPES.has(oldField.type) && TEXT_LIKE_FIELD_TYPES.has(newField.type));
    if (compatible) {
      newData[newField.id] = data[oldField.id];
    }
  });
  return newData;
}

export async function changeNodeTemplateAction(ctx: ActionContext, nodeId: string, newTemplateId: string) {
  const { activeTree, activeTreeId, executeCommand, findNodeAndParent } = ctx;
  if (!activeTree) return;

  const nodeInfo = findNodeAndParent(nodeId, activeTree.tree);
  if (!nodeInfo) return;
  const originalNode = nodeInfo.node;

  const newTemplate = activeTree.templates.find(t => t.id === newTemplateId);
  if (!newTemplate) return;

  const oldTemplate = activeTree.templates.find(t => t.id === originalNode.templateId);
  const newData = mapDataToTemplate(oldTemplate, newTemplate, originalNode.data);
  const newName = generateNodeName(newTemplate, newData);

  const updates = { templateId: newTemplateId, data: newData, name: newName };

  const command: UpdateNodesCommand = {
    type: 'UPDATE_NODES',
    payload: [{ nodeId, updates, originalData: { templateId: originalNode.templateId, data: originalNode.data, name: originalNode.name } }],
    execute: (draft: WritableDraft<TreeFile[]>) => {
      const tree = draft.find((t: TreeFile) => t.id === activeTreeId)?.tree;
      if (!tree) return;
      forEachInstance(tree, nodeId, (instance) => {
        Object.assign(instance, updates);
      });
    },
    post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      await updateNodeInDb(nodeId, updates, timestamp);
    },
    undo: async (timestamp?: string) => {
      const originalData = { templateId: originalNode.templateId, data: originalNode.data, name: originalNode.name };
      await updateNodeInDb(nodeId, originalData, timestamp);
    },
    getUndoState: (draft: WritableDraft<TreeFile[]>, command: Command) => {
      const originalData = { templateId: originalNode.templateId, data: originalNode.data, name: originalNode.name };
      const tree = draft.find((t: TreeFile) => t.id === activeTreeId)?.tree;
      if (!tree) return;
      forEachInstance(tree, nodeId, (instance) => {
        Object.assign(instance, originalData);
      });
    }
  };
  await executeCommand(command);
}

export async function changeMultipleNodesTemplateAction(
  ctx: ActionContext,
  instanceIds: string[],
  newTemplateId: string
) {
  const { activeTree, activeTreeId, findNodeAndParent, executeCommand, isCloneOrDescendant, reloadActiveTree } = ctx;
  if (!activeTree) return;

  // For public users, perform a local-only update
  if (!ctx.currentUser && reloadActiveTree) {
    // This is a simplified local update. It is not undoable.
    const nodeIds = Array.from(new Set(instanceIds.map(id => id.split('_')[0])));
    const newTemplate = activeTree.templates.find(t => t.id === newTemplateId);
    if (!newTemplate) return;

    const updater = (draft: WritableDraft<TreeFile[]>) => {
      const treeToUpdate = draft.find(t => t.id === activeTreeId);
      if (!treeToUpdate) return;

      let allNodesMap = flattenTree(treeToUpdate.tree);

      nodeIds.forEach(nodeId => {
        const node = allNodesMap.get(nodeId);
        if (node) {
          const oldTemplate = activeTree.templates.find(t => t.id === node.templateId);
          const newData = mapDataToTemplate(oldTemplate, newTemplate, node.data);
          node.templateId = newTemplateId;
          node.data = newData;
          node.name = generateNodeName(newTemplate, newData);
        }
      });
      treeToUpdate.tree = reconstructTree(Array.from(allNodesMap.values()));
    };
    ctx.executeCommand({ type: 'LOCAL_ONLY_UPDATE', execute: updater, undo: async () => { } }, false);
    return;
  }

  // Authenticated user flow
  const nodeIds = Array.from(new Set(instanceIds.map(id => id.split('_')[0])));

  if (isCloneOrDescendant && nodeIds.some(id => isCloneOrDescendant(id, activeTree.tree))) {
    const newTemplate = activeTree.templates.find(t => t.id === newTemplateId);
    if (!newTemplate) return;
    const dbUpdates = nodeIds.flatMap(id => {
      const node = findNodeAndParent(id, activeTree.tree)?.node;
      if (!node) return [];
      const oldTemplate = activeTree.templates.find(t => t.id === node.templateId);
      const newData = mapDataToTemplate(oldTemplate, newTemplate, node.data);
      const newName = generateNodeName(newTemplate, newData);
      return [{ id, updates: { templateId: newTemplateId, data: newData, name: newName } }];
    });
    if (dbUpdates.length === 0) return;
    await batchUpdateNodes(dbUpdates);
    if (reloadActiveTree) await reloadActiveTree();
    return;
  }

  const updatesPayload: { nodeId: string; updates: Partial<TreeNode>; originalData: Partial<TreeNode> }[] = [];

  nodeIds.forEach(nodeId => {
    const nodeInfo = findNodeAndParent(nodeId, activeTree.tree);
    if (!nodeInfo) return;
    const originalNode = nodeInfo.node;

    const newTemplate = activeTree.templates.find(t => t.id === newTemplateId);
    if (!newTemplate) return;

    const oldTemplate = activeTree.templates.find(t => t.id === originalNode.templateId);
    const newData = mapDataToTemplate(oldTemplate, newTemplate, originalNode.data);
    const newName = generateNodeName(newTemplate, newData);
    updatesPayload.push({
      nodeId,
      updates: { templateId: newTemplateId, data: newData, name: newName },
      originalData: { templateId: originalNode.templateId, data: originalNode.data, name: originalNode.name },
    });
  });


  const command: UpdateNodesCommand = {
    type: 'UPDATE_NODES',
    payload: updatesPayload.map(p => ({ nodeId: p.nodeId, updates: p.updates, originalData: p.originalData })),
    execute: (draft: WritableDraft<TreeFile[]>) => {
      const tree = draft.find((t: TreeFile) => t.id === activeTreeId)?.tree;
      if (!tree) return;
      updatesPayload.forEach(({ nodeId, updates }) => {
        const node = findNodeAndParentInDraft(nodeId, tree)?.node;
        if (node) Object.assign(node, updates);
      });
    },
    post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      await batchUpdateNodes(updatesPayload.map(p => ({ id: p.nodeId, updates: p.updates })), timestamp);
    },
    undo: async (timestamp?: string) => {
      const undoUpdates: { id: string, updates: Partial<TreeNode> }[] = [];
      updatesPayload.forEach(({ nodeId, originalData }) => {
        undoUpdates.push({ id: nodeId, updates: originalData });
      });
      await batchUpdateNodes(undoUpdates, timestamp);
    },
    getUndoState: (draft: WritableDraft<TreeFile[]>, command: Command) => {
      const tree = draft.find((t: TreeFile) => t.id === activeTreeId)?.tree;
      if (!tree) return;
      (command as UpdateNodesCommand).payload.forEach(({ nodeId, originalData }) => {
        const node = findNodeAndParentInDraft(nodeId, tree)?.node;
        if (node) {
          Object.assign(node, originalData);
        }
      });
    }
  };
  await executeCommand(command);
}

export async function deleteNodesAction(
  ctx: ActionContext,
  instanceIds: string[],
  sourceTree?: TreeNode[]
) {
  const { activeTree, activeTreeId, executeCommand, findNodeAndParent } = ctx;
  const treeToSearch = sourceTree || activeTree?.tree;
  if (!treeToSearch || instanceIds.length === 0) return;

  const preMutationMap = new Map<string, TreeNode>();
  const flattenOriginal = (nodes: TreeNode[]) => {
    nodes.forEach(n => {
      preMutationMap.set(n.id, JSON.parse(JSON.stringify(n)));
      if (n.children) flattenOriginal(n.children);
    });
  };
  flattenOriginal(treeToSearch);

  const nodesToDelete = instanceIds.map(instanceId => {
    const [nodeId, parentIdStr] = instanceId.split('_');
    return { nodeId, parentId: parentIdStr === 'root' ? null : parentIdStr };
  });

  const originalState: DeleteNodesCommand['originalState'] = [];

  for (const { nodeId, parentId } of nodesToDelete) {
    const nodeInfo = findNodeAndParent(nodeId, treeToSearch);
    if (nodeInfo) {
      const cleanNode = preMutationMap.get(nodeId) || nodeInfo.node;
      const allDescendantsAndSelf: TreeNode[] = [];
      const collect = (n: TreeNode) => {
        allDescendantsAndSelf.push(JSON.parse(JSON.stringify(n)));
        if (n.children) n.children.forEach(collect);
      };
      collect(cleanNode);

      originalState.push({
        node: JSON.parse(JSON.stringify(cleanNode)),
        parent: nodeInfo.parent ? JSON.parse(JSON.stringify(nodeInfo.parent)) : null,
        originalSiblings: JSON.parse(JSON.stringify(
          nodeInfo.parent
            ? (preMutationMap.get(nodeInfo.parent.id)?.children || [])
            : treeToSearch
        )),
        allDeletedNodes: allDescendantsAndSelf,
      });
    }
  }

  const command: DeleteNodesCommand = {
    type: 'DELETE_NODES',
    payload: { nodes: nodesToDelete },
    originalState,
    post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      await batchDeleteNodes(nodesToDelete.map(n => ({ nodeId: n.nodeId, parentIdToUnlink: n.parentId })), timestamp);
    },
    execute: (draft: WritableDraft<TreeFile[]>) => {
      const treeToUpdate = draft.find((t) => t.id === activeTreeId);
      if (!treeToUpdate) return;

      let allNodesMap = flattenTree(treeToUpdate.tree);

      const parentsToResequence = new Set<string | null>();
      const nodesToCheckForOrphans = new Set<string>();

      for (const { nodeId, parentId } of nodesToDelete) {
        const node = allNodesMap.get(nodeId);
        if (!node) continue;

        parentsToResequence.add(parentId);
        const pIdStr = parentId ?? 'root';
        const idx = (node.parentIds || []).indexOf(pIdStr);
        if (idx > -1) {
          node.parentIds.splice(idx, 1);
          node.order.splice(idx, 1);
        }
        nodesToCheckForOrphans.add(nodeId);
      }

      // FIX: If parentIds is empty, we MUST remove it from the map 
      // or reconstructTree will assume it's a root node.
      nodesToCheckForOrphans.forEach(id => {
        const node = allNodesMap.get(id);
        if (node && (!node.parentIds || node.parentIds.length === 0)) {
          // Also remove its descendants from the map to prevent "ghost" roots
          const removeRecursive = (n: WritableDraft<TreeNode>) => {
            allNodesMap.delete(n.id);
            if (n.children) n.children.forEach(removeRecursive);
          };
          removeRecursive(node);
        }
      });

      treeToUpdate.tree = reconstructTree(Array.from(allNodesMap.values()));

      // Re-map for resequencing
      allNodesMap = flattenTree(treeToUpdate.tree);

      parentsToResequence.forEach(pId => {
        const siblings = pId ? allNodesMap.get(pId)?.children : treeToUpdate.tree;
        if (siblings) resequenceSiblingsInDraft(siblings, pId);
      });
    },
    undo: async (timestamp?: string) => {
      if (!activeTreeId) return;

      for (const state of command.originalState) {
        for (const node of state.allDeletedNodes) {
          const exists = await findNodeById(node.id);
          if (!exists) {
            await batchCreateNodes([node], timestamp);
          } else {
            await batchUpdateNodes([{
              id: node.id,
              updates: { parentIds: node.parentIds, order: node.order }
            }], timestamp);
          }
        }
      }

      const parents = new Set<string | null>();
      nodesToDelete.forEach(n => parents.add(n.parentId));
      for (const pId of parents) {
        await resequenceSiblings(pId, activeTreeId);
      }
    },
    getUndoState: (draft: WritableDraft<TreeFile[]>, cmd: Command) => {
      const treeToUpdate = draft.find((t) => t.id === activeTreeId);
      if (!treeToUpdate) return;

      let allNodesMap = flattenTree(treeToUpdate.tree);

      (cmd as DeleteNodesCommand).originalState.forEach(state => {
        state.allDeletedNodes.forEach(node => {
          allNodesMap.set(node.id, JSON.parse(JSON.stringify(node)));
        });
        state.originalSiblings.forEach(sibling => {
          allNodesMap.set(sibling.id, JSON.parse(JSON.stringify(sibling)));
        });
      });

      treeToUpdate.tree = reconstructTree(Array.from(allNodesMap.values()));

      allNodesMap = flattenTree(treeToUpdate.tree);
      const parentsToFix = new Set<string | null>();
      nodesToDelete.forEach(n => parentsToFix.add(n.parentId));
      parentsToFix.forEach(pId => {
        const siblings = pId ? allNodesMap.get(pId)?.children : treeToUpdate.tree;
        if (siblings) resequenceSiblingsInDraft(siblings, pId);
      });
    }
  };

  await executeCommand(command);
}

export async function deleteNodeAction(ctx: ActionContext, nodeId: string, contextualParentId: string | null) {
  await deleteNodesAction(ctx, [`${nodeId}_${contextualParentId || 'root'}`]);
}

export async function copyNodesAction(
  ctx: ActionContext,
  targetNodeId: string,
  position: 'child' | 'sibling' | 'child-bottom',
  contextualParentId: string | null,
  nodes?: TreeNode[]
) {
  const { clipboard, activeTree, findNodeAndContextualParent, currentUser } = ctx;
  const nodesToProcess = nodes || clipboard?.nodes;
  if (!nodesToProcess || !activeTree) return;

  const idMap = new Map<string, string>();
  const allNewNodesFlat: any[] = [];

  const parentInfo = (targetNodeId === 'start' || targetNodeId === 'end') ? null : findNodeAndContextualParent(targetNodeId, contextualParentId, activeTree.tree);
  if (!parentInfo && targetNodeId !== 'start' && targetNodeId !== 'end') return;
  const targetNode = parentInfo?.node;
  const targetParent = parentInfo?.parent;

  const newParentIdForTopNodes = (position === 'child' || position === 'child-bottom')
    ? targetNodeId
    : (targetNodeId === 'start' || targetNodeId === 'end' ? (contextualParentId || 'root') : (targetParent?.id || 'root'));

  const siblings = (newParentIdForTopNodes === 'root' ? activeTree.tree : findNodeAndContextualParent(newParentIdForTopNodes, null, activeTree.tree)?.node.children) || [];
  let newOrderForTopNodes;

  if (position === 'child' || position === 'child-bottom') {
    const childrenOfTarget = targetNode ? (targetNode.children || []) : [];
    newOrderForTopNodes = childrenOfTarget.length > 0
      ? Math.max(...childrenOfTarget.map(c => getContextualOrder(c, childrenOfTarget, targetNodeId))) + 1
      : 0;
  } else {
    if (targetNodeId === 'start') {
      newOrderForTopNodes = 0;
    } else if (targetNodeId === 'end') {
      newOrderForTopNodes = siblings.length > 0
        ? Math.max(...siblings.map(s => getContextualOrder(s, siblings, newParentIdForTopNodes === 'root' ? null : newParentIdForTopNodes))) + 1
        : 0;
    } else {
      newOrderForTopNodes = targetNode ? getContextualOrder(targetNode, siblings, newParentIdForTopNodes === 'root' ? null : newParentIdForTopNodes) + 1 : 0;
    }
  }


  // Recursive function to clone, map IDs, and flatten.
  // Clone-aware with two distinct behaviors:
  // 1. Top-level clones (same node selected multiple times): each gets a separate
  //    independent copy, since they all target the same destination parent and cannot
  //    form a meaningful clone relationship there.
  // 2. Descendant clones (same node encountered via different parents within the
  //    copied hierarchy): reuse the mapped ID and append additional parentIds/order
  //    entries, preserving the clone relationship in the pasted result.
  //
  // The `isDirectTopLevel` flag distinguishes direct iteration of `nodesToProcess`
  // from recursive child processing. Without this, a clone that is both selected
  // AND a descendant of another selected node would incorrectly be placed at root.
  const processHierarchy = (nodesToClone: TreeNode[], isDirectTopLevel: boolean, currentMappedParentId: string | null = null) => {
    nodesToClone.forEach((node, index) => {
      const alreadyMapped = idMap.has(node.id);
      const isTopLevel = isDirectTopLevel && nodesToProcess.some(n => n.id === node.id);

      if (alreadyMapped && isTopLevel) {
        // Top-level clone that was already encountered (as a descendant of
        // another selected node, or as a prior top-level item). Preserve the
        // clone relationship by adding the paste destination as an additional
        // parent to the existing node, rather than creating an independent copy.
        const existingNewNode = allNewNodesFlat.find((n: any) => n.id === idMap.get(node.id));
        if (existingNewNode && !existingNewNode.parentIds.includes(newParentIdForTopNodes)) {
          existingNewNode.parentIds.push(newParentIdForTopNodes);
          existingNewNode.order.push(newOrderForTopNodes + index);
        }
        // Children were already processed during the first encounter — no
        // need to recurse again.
        return;
      }

      if (!alreadyMapped) {
        const newId = generateClientSideId();
        idMap.set(node.id, newId);
      }

      const newId = idMap.get(node.id)!;
      const expectedParentId = isTopLevel ? newParentIdForTopNodes : currentMappedParentId;

      if (!alreadyMapped) {
        // First encounter: create the new flat node entry
        const finalParentIds = expectedParentId ? [expectedParentId] : [];

        const { children, _id, id, ...rest } = node;

        const originalParentId = node.parentIds.find(pid => idMap.get(pid) === expectedParentId) || node.parentIds[0];
        const originalParentIndex = node.parentIds.indexOf(originalParentId);
        
        let orderToUse = isTopLevel ? (newOrderForTopNodes + index) : 0;
        if (!isTopLevel && originalParentIndex !== -1) {
            orderToUse = node.order[originalParentIndex] ?? 0;
        }

        allNewNodesFlat.push({
          ...rest,
          id: newId,
          _id: newId,
          treeId: activeTree.id,
          userId: currentUser?.id || rest.userId,
          parentIds: finalParentIds,
          order: [orderToUse],
          children: []
        });
      } else {
        // Subsequent encounter of a descendant clone: update existing node's
        // parentIds/order to include this additional parent context.
        const existingNewNode = allNewNodesFlat.find((n: any) => n.id === newId);
        if (existingNewNode && expectedParentId) {
          if (!existingNewNode.parentIds.includes(expectedParentId)) {
            const originalParentId = node.parentIds.find(pid => idMap.get(pid) === expectedParentId);
            const originalParentIndex = originalParentId
              ? node.parentIds.indexOf(originalParentId)
              : -1;
            const orderForContext = originalParentIndex !== -1 ? node.order[originalParentIndex] : 0;

            existingNewNode.parentIds.push(expectedParentId);
            existingNewNode.order.push(orderForContext);
          }
        }
      }

      // Always recurse into children — duplicate encounters of the same
      // descendant will be caught by the alreadyMapped check above.
      if (node.children && node.children.length > 0) {
        processHierarchy(node.children, false, newId);
      }
    });
  };

  processHierarchy(nodesToProcess, true, newParentIdForTopNodes);

  // DEBUG: log the flat list to diagnose top-level clone issues
  //console.log('[copyNodesAction] allNewNodesFlat:', JSON.stringify(allNewNodesFlat.map(n => ({
  //  id: n.id, name: n.name, parentIds: n.parentIds, order: n.order
  //})), null, 2));
  //console.log('[copyNodesAction] idMap:', JSON.stringify(Array.from(idMap.entries())));

  if (allNewNodesFlat.length > 0) {
    await addNodesAction(ctx, allNewNodesFlat);
  }
}

export async function moveNodesAction(
  ctx: ActionContext,
  moves: {
    nodeId: string;
    targetNodeId: string;
    position: "child" | "sibling" | "child-bottom";
    sourceContextualParentId: string | null;
    targetContextualParentId: string | null;
    isCutOperation?: boolean;
  }[]
) {
  const { activeTree, activeTreeId, executeCommand } = ctx;
  if (!activeTree || moves.length === 0) return;

  const validation = validateMoveTargets(
    moves.map((m) => ({
      nodeId: m.nodeId,
      targetNodeId: m.targetNodeId,
      position: m.position === 'sibling' ? 'sibling' : 'child',
      targetContextualParentId: m.targetContextualParentId,
    })),
    activeTree.tree,
    { checkTargetInSelection: true }
  );
  if (!validation.ok) {
    ctx.toast?.({
      variant: 'destructive',
      title: 'Cannot move here',
      description: getMoveTargetErrorMessage(validation.code),
    });
    return;
  }

  const originalTreeState = JSON.parse(JSON.stringify(activeTree.tree));

  const command: MoveNodesCommand = {
    type: "MOVE_NODES",
    payload: { moves },
    originalState: { tree: originalTreeState },

    post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      if (!finalTreeFile) {
        console.warn("MoveNodes Post-op failed: Missing tree file states.");
        return;
      }

      const originalNodesMap = flattenTree(command.originalState.tree);
      const finalNodesMap = flattenTree(finalTreeFile.tree);

      const updates: { id: string; updates: Partial<TreeNode> }[] = [];

      finalNodesMap.forEach((finalNode) => {
        const originalNode = originalNodesMap.get(finalNode.id);
        if (!originalNode) return;

        const orderChanged = JSON.stringify(finalNode.order) !== JSON.stringify(originalNode.order);
        const parentsChanged = JSON.stringify(finalNode.parentIds) !== JSON.stringify(originalNode.parentIds);

        if (orderChanged || parentsChanged) {
          updates.push({
            id: finalNode.id,
            updates: {
              parentIds: finalNode.parentIds,
              order: finalNode.order,
            },
          });
        }
      });

      if (updates.length > 0) {
        console.log(`INFO: Found ${updates.length} nodes with changed order/parentage. Batch updating DB.`);
        await batchUpdateNodes(updates, timestamp);
      } else {
        console.warn("WARN: No changes detected between original and final tree states. No DB update performed.");
      }
    },

    execute: (draft: WritableDraft<TreeFile[]>) => {
      const treeToUpdate = draft.find((t) => t.id === activeTreeId);
      if (!treeToUpdate) return;

      const allNodesMap = flattenTree(treeToUpdate.tree);

      moves.forEach((move) => {
        const {
          nodeId,
          targetNodeId,
          position,
          sourceContextualParentId,
          targetContextualParentId,
        } = move;

        const nodeToMove = allNodesMap.get(nodeId);
        const targetNode = (targetNodeId === 'start' || targetNodeId === 'end') ? null : allNodesMap.get(targetNodeId);

        if (!nodeToMove || (targetNodeId !== 'start' && targetNodeId !== 'end' && !targetNode)) {
          console.warn(`Could not find nodeToMove (${nodeId}) or targetNode (${targetNodeId}) in draft.`);
          return;
        }

        const sourceKey = sourceContextualParentId ?? "root";
        const sourceParentNode = sourceKey === "root" ? null : allNodesMap.get(sourceKey);
        const sourceSiblings = sourceParentNode ? sourceParentNode.children : treeToUpdate.tree;

        const sourceIndex = sourceSiblings.findIndex((n) => n.id === nodeToMove.id);
        if (sourceIndex > -1) sourceSiblings.splice(sourceIndex, 1);

        const sourceParentIndexInNode = nodeToMove.parentIds.indexOf(sourceKey);
        if (sourceParentIndexInNode > -1) {
          nodeToMove.parentIds.splice(sourceParentIndexInNode, 1);
          nodeToMove.order.splice(sourceParentIndexInNode, 1);
        }

        const isChildDrop = position === "child" || position === "child-bottom";
        const newParentKey = isChildDrop ? targetNodeId : targetContextualParentId ?? "root";
        const newParentNode = newParentKey === "root" ? null : allNodesMap.get(newParentKey);
        const newSiblings = newParentNode ? newParentNode.children : treeToUpdate.tree;

        if (!nodeToMove.parentIds.includes(newParentKey)) {
          nodeToMove.parentIds.push(newParentKey);
          nodeToMove.order.push(-1); // placeholder, will be updated after resequencing
        }

        let targetIndex = targetNodeId === 'start' ? -1 : newSiblings.findIndex((n) => n.id === targetNodeId);
        let insertIndex = isChildDrop ? newSiblings.length : targetNodeId === 'start' ? 0 : targetIndex !== -1 ? targetIndex + 1 : newSiblings.length;

        if (isChildDrop && targetNode) {
          targetNode.children.push(nodeToMove);
        } else {
          newSiblings.splice(insertIndex, 0, nodeToMove);
        }

        // Resequence destination siblings
        resequenceSiblingsInDraft(newSiblings, newParentKey === "root" ? null : newParentKey);

        // Resequence source siblings (if still valid)
        if (sourceSiblings.length > 0) {
          resequenceSiblingsInDraft(sourceSiblings, sourceKey === "root" ? null : sourceKey);
        }
        const sourceAffectedNodes = new Set<string>(sourceSiblings.map(n => n.id));
        sourceAffectedNodes.forEach((id) => {
          const instance = allNodesMap.get(id);
          if (instance) {
            instance.parentIds.forEach((pid, idx) => {
              const siblings = pid === "root" ? treeToUpdate.tree : allNodesMap.get(pid)?.children;
              if (!siblings) return;
              const orderIndex = siblings.findIndex((n) => n.id === id);
              if (orderIndex > -1) {
                instance.order[idx] = orderIndex;
              }
            });
          }
        });
        // Update all clones of affected siblings
        const affectedNodes = new Set<string>(newSiblings.map((n) => n.id));
        affectedNodes.forEach((id) => {
          const instance = allNodesMap.get(id);
          if (instance) {
            instance.parentIds.forEach((pid, idx) => {
              const siblings = pid === "root" ? treeToUpdate.tree : allNodesMap.get(pid)?.children;
              if (!siblings) return;
              const orderIndex = siblings.findIndex((n) => n.id === id);
              if (orderIndex > -1) {
                instance.order[idx] = orderIndex;
              }
            });
          }
        });

        // Rebuild tree
        treeToUpdate.tree = reconstructTree(Array.from(allNodesMap.values()));
      });
    },

    undo: async (timestamp?: string) => {
      const updates: { id: string; updates: Partial<TreeNode> }[] = [];
      const originalTree = command.originalState.tree;
      const allNodesFromOriginal: TreeNode[] = [];

      const flatten = (nodes: TreeNode[]) => {
        nodes.forEach((n) => {
          allNodesFromOriginal.push(n);
          if (n.children) flatten(n.children);
        });
      };
      flatten(originalTree);

      for (const originalNode of allNodesFromOriginal) {
        updates.push({
          id: originalNode.id,
          updates: {
            parentIds: originalNode.parentIds,
            order: originalNode.order,
          },
        });
      }

      if (updates.length > 0) {
        await batchUpdateNodes(updates, timestamp);
      }
    },

    getUndoState: (draft: WritableDraft<TreeFile[]>, command: Command) => {
      const treeToUpdate = draft.find((t) => t.id === activeTreeId);
      if (treeToUpdate) {
        treeToUpdate.tree = (command as MoveNodesCommand).originalState.tree as WritableDraft<TreeNode>[];
      }
    },
  };

  await executeCommand(command);
}

export async function moveNodeOrderAction(
  ctx: ActionContext,
  nodeId: string,
  direction: "up" | "down",
  contextualParentId: string | null
) {
  const { activeTree, findNodeAndContextualParent } = ctx;
  if (!activeTree || !findNodeAndContextualParent) return;

  const parentInfo = findNodeAndContextualParent(nodeId, contextualParentId, activeTree.tree);
  const parentNode = parentInfo?.parent;
  const siblings = parentNode ? parentNode.children : (activeTree.tree || []);

  if (!siblings || siblings.length < 2) return;

  const sortedSiblings = [...siblings].sort((a, b) =>
    getContextualOrder(a, siblings, contextualParentId) - getContextualOrder(b, siblings, contextualParentId)
  );

  const currentIndex = sortedSiblings.findIndex((s) => s.id === nodeId);
  if (currentIndex === -1) return;

  let moves: Parameters<typeof moveNodesAction>[1] = [];

  if (direction === "up") {
    if (currentIndex === 0) return;
    const precedingNode = sortedSiblings[currentIndex - 1];
    moves.push({
      nodeId: precedingNode.id,
      targetNodeId: nodeId,
      position: 'sibling',
      sourceContextualParentId: contextualParentId,
      targetContextualParentId: contextualParentId,
    });
  } else { // "down"
    if (currentIndex >= sortedSiblings.length - 1) return;
    const targetNode = sortedSiblings[currentIndex + 1];
    moves.push({
      nodeId: nodeId,
      targetNodeId: targetNode.id,
      position: 'sibling',
      sourceContextualParentId: contextualParentId,
      targetContextualParentId: contextualParentId
    });
  }

  if (moves.length > 0) {
    await moveNodesAction(ctx, moves);
  }
}

export async function pasteNodesAsClonesAction(
  ctx: ActionContext,
  targetNodeId: string,
  as: 'child' | 'sibling',
  nodeIdsToClone: string[],
  contextualParentId: string | null
) {
  const { activeTree, findNodeAndContextualParent, executeCommand, findNodeAndParent, activeTreeId } = ctx;
  if (!activeTree || nodeIdsToClone.length === 0) return;

  const parentInfo = (targetNodeId === 'start' || targetNodeId === 'end') ? null : findNodeAndContextualParent(targetNodeId, contextualParentId, activeTree.tree);
  const targetNode = parentInfo?.node;
  if (!targetNode && targetNodeId !== 'start' && targetNodeId !== 'end') return;

  const newParentId = as === 'child' ? targetNodeId : (targetNodeId === 'start' || targetNodeId === 'end' ? (contextualParentId || null) : parentInfo?.parent?.id || null);

  const cloneValidation = validateMoveTargets(
    nodeIdsToClone.map((nodeId) => ({
      nodeId,
      targetNodeId,
      position: as,
      targetContextualParentId: newParentId,
    })),
    activeTree.tree,
    { checkTargetInSelection: false }
  );
  if (!cloneValidation.ok) {
    ctx.toast?.({
      variant: 'destructive',
      title: 'Cannot paste here',
      description: getMoveTargetErrorMessage(cloneValidation.code),
    });
    return;
  }
  const parentNodeForSiblings = newParentId ? findNodeAndParent(newParentId, activeTree.tree)?.node : null;
  const siblings = parentNodeForSiblings ? parentNodeForSiblings.children : (activeTree.tree || []);

  let newOrder;
  if (as === 'child') {
    newOrder = siblings.length > 0 ? Math.max(...siblings.map(c => getContextualOrder(c, siblings, newParentId))) + 1 : 0;
  } else {
    if (targetNodeId === 'start') {
      newOrder = 0;
    } else if (targetNodeId === 'end') {
      newOrder = siblings.length > 0 ? Math.max(...siblings.map(c => getContextualOrder(c, siblings, newParentId))) + 1 : 0;
    } else {
      newOrder = targetNode ? getContextualOrder(targetNode, siblings, newParentId) + 1 : 0;
    }
  }

  const newParentKey = newParentId || 'root';
  const nonNoopNodeIds = Array.from(new Set(nodeIdsToClone)).filter((nodeId) => {
    const existingNode = findNodeAndParent(nodeId, activeTree.tree)?.node;
    return existingNode && !(existingNode.parentIds || []).includes(newParentKey);
  });
  if (nonNoopNodeIds.length === 0) {
    ctx.toast?.({
      title: 'Nothing to paste',
      description: 'Nothing to paste: already under this parent',
    });
    return;
  }

  const updates = nonNoopNodeIds.map((nodeId, index) => ({
    nodeId,
    newParentId,
    newOrder: newOrder + index,
    originalParentIds: findNodeAndParent(nodeId, activeTree.tree)?.node.parentIds || [],
    originalOrder: findNodeAndParent(nodeId, activeTree.tree)?.node.order || [],
  }));

  const command: PasteAsClonesCommand = {
    type: 'PASTE_AS_CLONES',
    payload: { clones: updates },
    originalState: {}, // Not needed for this specific undo logic
    execute: (draft: WritableDraft<TreeFile[]>) => {
      const tree = draft.find((t: TreeFile) => t.id === activeTreeId);
      if (!tree) return;

      const allNodesMap = flattenTree(tree.tree);

      if (as === 'sibling') {
        const parentNode = newParentId ? allNodesMap.get(newParentId) : null;
        const siblingsInDraft = parentNode ? parentNode.children : tree.tree;
        if (siblingsInDraft) {
          siblingsInDraft.forEach((sibling) => {
            const pIndex = (sibling.parentIds || []).indexOf(newParentKey);
            if (pIndex !== -1 && sibling.order[pIndex] >= newOrder) {
              forEachInstance(tree.tree, sibling.id, (inst) => {
                inst.order[pIndex] += updates.length;
              });
            }
          });
        }
      }

      updates.forEach(({ nodeId, newParentId: parentId, newOrder: order }) => {
        const parentKey = parentId || 'root';
        forEachInstance(tree.tree, nodeId, (inst) => {
          inst.parentIds.push(parentKey);
          inst.order.push(order);
        });
      });

      tree.tree = reconstructTree(Array.from(allNodesMap.values()));
    },
    post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      if (as === 'sibling') {
        await reorderSiblingsForAdd(activeTree.id, newParentId, newOrder, timestamp, updates.length);
      }
      await Promise.all(updates.map(u => addParentToNode(u.nodeId, u.newParentId, u.newOrder, timestamp)));
    },
    undo: async (timestamp?: string) => {
      await Promise.all(updates.map(u => removeParentFromNode(u.nodeId, u.newParentId, timestamp)));
    },
    getUndoState: (draft: WritableDraft<TreeFile[]>, cmd: Command) => {
      const tree = draft.find((t: TreeFile) => t.id === activeTreeId);
      if (!tree) return;

      const allNodesMap = flattenTree(tree.tree);

      (cmd as PasteAsClonesCommand).payload.clones.forEach(({ nodeId, newParentId }) => {
        const node = allNodesMap.get(nodeId);
        if (node) {
          const indexToRemove = node.parentIds.lastIndexOf(newParentId || 'root');
          if (indexToRemove > -1) {
            forEachInstance(tree.tree, nodeId, (inst) => {
              inst.parentIds.splice(indexToRemove, 1);
              inst.order.splice(indexToRemove, 1);
            });
          }
        }
      });

      tree.tree = reconstructTree(Array.from(allNodesMap.values()));
      if (as === 'sibling') {
        const parentNode = newParentId ? flattenTree(tree.tree).get(newParentId) : null;
        const siblingsAfterUndo = parentNode ? parentNode.children : tree.tree;
        if (siblingsAfterUndo) {
          resequenceSiblingsInDraft(siblingsAfterUndo, newParentId);
        }
      }
    }
  };

  await executeCommand(command);
}

export async function toggleStarredForSelectedNodesAction(ctx: ActionContext) {
  const { selectedNodeIds, activeTree, executeCommand, findNodeAndParent, activeTreeId } = ctx;
  if (!selectedNodeIds || selectedNodeIds.length === 0 || !activeTree) return;
  const nodeIds = Array.from(new Set(selectedNodeIds.map(id => id.split('_')[0])));

  const firstNodeToToggle = findNodeAndParent(nodeIds[0], activeTree.tree)?.node;
  if (!firstNodeToToggle) return;
  const newStarredState = !firstNodeToToggle.isStarred;

  const updates = nodeIds.map(nodeId => ({
    id: nodeId,
    updates: { isStarred: newStarredState }
  }));

  const originalData = nodeIds.map(nodeId => ({
    nodeId,
    originalData: { isStarred: !!findNodeAndParent(nodeId, activeTree.tree)?.node.isStarred }
  }));

  const command: UpdateNodesCommand = {
    type: 'UPDATE_NODES',
    payload: updates.map(u => ({ nodeId: u.id, updates: u.updates, originalData: originalData.find(o => o.nodeId === u.id)!.originalData })),
    execute: (draft: WritableDraft<TreeFile[]>) => {
      const tree = draft.find((t: TreeFile) => t.id === activeTree.id)?.tree;
      if (!tree) return;
      updates.forEach(({ id, updates }) => {
        forEachInstance(tree, id, (instance) => {
          Object.assign(instance, updates);
        });
      });
    },
    post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
      await batchUpdateNodes(updates, timestamp);
    },
    undo: async (timestamp?: string) => {
      const undoUpdates: { id: string, updates: Partial<TreeNode> }[] = [];
      originalData.forEach(({ nodeId, originalData }) => {
        undoUpdates.push({ id: nodeId, updates: originalData });
      });
      await batchUpdateNodes(undoUpdates, timestamp);
    },
    getUndoState: (draft: WritableDraft<TreeFile[]>, command: Command) => {
      const tree = draft.find((t: TreeFile) => t.id === activeTree.id)?.tree;
      if (!tree) return;
      (command as UpdateNodesCommand).payload.forEach(({ nodeId, originalData }) => {
        forEachInstance(tree, nodeId, (instance) => {
          Object.assign(instance, originalData);
        });
      });
    },
  };

  await executeCommand(command);
}
