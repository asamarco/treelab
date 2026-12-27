/**
 * @fileoverview
 * This file is the single source of truth for all tree-related state management.
 * It defines the context, the provider component, the main state hook (`useTreeRoots`),
 * and the consumer hook (`useTreeContext`).
 */
"use client";

import React, { useState, useEffect, useCallback, useMemo, Dispatch, SetStateAction, useRef } from "react";
import { useRouter, usePathname } from 'next/navigation';
import { useImmer } from "use-immer";
import { produce, WritableDraft } from "immer";
import { useToast } from '@/hooks/use-toast';
import {
  TreeFile,
  User,
  Field,
  ExampleInfo,
  AttachmentInfo,
  GitCommit,
  StorageInfo,
  PurgeResult,
  TreeNode,
  Template,
  AddNodesCommand,
  DeleteNodesCommand,
  MoveNodesCommand,
  UpdateNodesCommand,
  UpdateTreeFileCommand,
  ExpandCollapseCommand,
  ClipboardState,
  ReorderNodesCommand,
  ActionContext,
  PasteAsClonesCommand,
  Command,
  UseTreeRootsResult,
  TreeContextType,
  QueryDefinition,
  ConditionalRuleOperator,
  SimpleQueryRule,
  TreePermissions,
  Team,
} from '@/lib/types';
import { generateJsonForExport, getContextualOrder, generateClientSideId, evaluateCondition, extractOriginalName, copyToClipboard } from '@/lib/utils';
import { buildLlmCompactExport } from '@/lib/llm-export';
import { createNodesArchive } from "@/lib/archive";
import { HtmlExportView } from "@/components/tree/html-export-view";
import {
  loadAllTreeFiles,
  createTreeFile as createTreeFileInDb,
  loadTreeFile,
  saveTreeFile,
  deleteTreeFile as deleteTreeFileFromDb,
  listExamples as listExamplesFromDataService,
  loadExampleFromFile,
  shareTreeWithUser,
  revokeShareFromUser,
  setTreePublicStatus as setTreePublicStatusInDb,
  createRepo,
  getRepoCommits,
  getLatestCommitSha,
  getTreeFromGit,
  saveAttachment as uploadAttachmentToServer,
  fetchFileAsBuffer,
  batchCreateNodes,
  batchDeleteNodes,
  updateTreeOrder as updateTreeOrderInDb,
  reorderSiblingsForAdd,
  resequenceSiblings,
  addParentToNode,
  removeParentFromNode,
  batchUpdateNodes,
  findNodeById,
  createTeam as createTeamInDb,
  loadUserTeams as loadUserTeamsFromDb,
  updateTeamMembers as updateTeamMembersInDb,
  assignTeamLeaders as assignTeamLeadersInDb,
  deleteTeam as deleteTeamFromDb,
  renameTeam as renameTeamInDb,
  shareTreeWithTeam as shareTreeWithTeamInDb,
  revokeShareFromTeam as revokeShareFromTeamInDb,
} from '@/lib/data-service';
import { getStorageInfo, purgeUnusedFiles } from '@/lib/storage-service';
import { readArchive } from "@/lib/archive";
import { useAuthContext } from "./auth-context";
import { resolveNodeDisplayName } from "@/lib/template-text";
import { updateUserSettings } from "@/lib/auth-service";
import { getShortcutHintsForTree, remapShortcutHints, sanitizeNodeShortcuts } from "@/lib/node-shortcuts";
import path from 'path';
import { useDebouncedCallback } from "use-debounce";
import { useGitSync } from "@/hooks/useGitSync";
import { arrayMove } from "@dnd-kit/sortable";
import {
  addNodesAction as executeAddNodes,
  addRootNodeAction,
  addChildNodeAction,
  addSiblingNodeAction,
  updateNodeAction,
  updateNodeNamesForTemplateAction,
  changeNodeTemplateAction,
  changeMultipleNodesTemplateAction,
  deleteNodeAction,
  deleteNodesAction,
  copyNodesAction,
  moveNodesAction,
  moveNodeOrderAction,
  pasteNodesAsClonesAction,
  toggleStarredForSelectedNodesAction,
  batchUpdateNodesDataAction,
} from '@/lib/node-actions';
import ReactDOMServer from "react-dom/server";
import { useUIContext } from "./ui-context";
import { TreeContext } from './tree-context';


// Helper to create a default tree structure
async function createDefaultTreeFile(title: string, userId: string, order: number): Promise<{
  treeFile: Omit<TreeFile, 'tree' | 'id'>;
  initialNodes: Omit<TreeNode, 'id' | 'children' | '_id'>[];
}> {
  let defaultTemplates: Template[] = [];
  try {
    const templateNames = ['folder.json', 'note.json'];
    const templatePromises = templateNames.map(name =>
      fetch(`/templates/${name}`).then(res => res.json())
    );
    defaultTemplates = await Promise.all(templatePromises);
  } catch (error) {
    console.warn("Could not load default templates:", error);
    // Proceed without default templates if they fail to load
  }

  return {
    treeFile: {
      title,
      userId,
      templates: defaultTemplates,
      expandedNodeIds: [],
      order,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    initialNodes: [],
  };
}


interface UseTreeRootsProps {
  initialTree?: TreeFile;
}

const EXPANDED_SAVE_DEBOUNCE_MS = 500;
const MAX_EXPANDED_NODE_IDS = 5000;

function sanitizeExpandedNodeIds(ids: string[], tree: TreeNode[]): string[] {
  const topLevelIds = new Set(tree.map((node) => node.id));
  const allNodeIds = new Set<string>();
  const collectNodeIds = (nodes: TreeNode[]) => {
    for (const node of nodes) {
      allNodeIds.add(node.id);
      if (node.children) collectNodeIds(node.children);
    }
  };
  collectNodeIds(tree);

  const isValidInstanceId = (instanceId: string) => {
    for (let i = instanceId.indexOf('_'); i !== -1; i = instanceId.indexOf('_', i + 1)) {
      const nodeId = instanceId.slice(0, i);
      const parentId = instanceId.slice(i + 1);
      const isValid = parentId === 'root'
        ? topLevelIds.has(nodeId)
        : allNodeIds.has(nodeId) && allNodeIds.has(parentId);
      if (isValid) return true;
    }
    return false;
  };

  return Array.from(new Set(ids.filter(isValidInstanceId))).slice(-MAX_EXPANDED_NODE_IDS);
}

export function useTreeRoots({ initialTree }: UseTreeRootsProps = {}): UseTreeRootsResult {
  const { currentUser, setLastActiveTreeId: setLastActiveTreeIdForUser, setNodeShortcuts } = useAuthContext();
  const [isDataLoaded, setIsDataLoaded] = useState(!!initialTree);
  const [isTreeDataLoading, setIsTreeDataLoading] = useState(!initialTree);
  const [isTeamsLoading, setIsTeamsLoading] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const [allTrees, setAllTrees] = useImmer<TreeFile[]>(initialTree ? [JSON.parse(JSON.stringify(initialTree))] : []);

  const [commandHistory, setCommandHistory] = useImmer<Command[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);

  const [activeTreeId, _setActiveTreeId] = useState<string | null>(initialTree ? initialTree.id : null);
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(isDataLoaded === false);

  const [clipboard, setClipboard] = useState<ClipboardState>({ nodes: null, operation: null });
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [lastSelectedNodeId, setLastSelectedNodeId] = useState<string | null>(null);
  const [isSelectionModeActive, setIsSelectionModeActive] = useState(false);
  const [userTeams, setUserTeams] = useState<Team[]>([]);

  const { toast } = useToast();

  const performAction = useCallback((updater: (draft: WritableDraft<TreeFile[]>) => TreeFile[] | void, isUndoable: boolean = true) => {
    setAllTrees(updater as (draft: WritableDraft<TreeFile[]>) => WritableDraft<TreeFile[]> | void);
    if (currentUser) {
      if (isUndoable) {
        console.warn("performAction called directly with isUndoable=true for an authenticated user. This should be handled by executeCommand.");
      }
      setIsDirty(true);
    }
  }, [setAllTrees, currentUser]);

  const reloadActiveTree = useCallback(
    async (treeIdToLoad?: string) => {
      const idToLoad = treeIdToLoad || activeTreeId;
      if (!idToLoad) return;

      const reloadedTree = await loadTreeFile(idToLoad);
      if (reloadedTree) {
        setAllTrees((draft: WritableDraft<TreeFile[]>) => {
          const index = draft.findIndex((t: TreeFile) => t.id === idToLoad);
          if (index > -1) {
            // Preserve view state while updating everything else.
            // Use the in-memory values as they are always at least as fresh as the DB
            // (saves are async and may not have completed before this reload was triggered).
            const oldExpanded = draft[index].expandedNodeIds;
            const oldLastDrilled = draft[index].lastDrilledNodeId;
            draft[index] = {
              ...reloadedTree,
              expandedNodeIds: oldExpanded,
              lastDrilledNodeId: oldLastDrilled ?? reloadedTree.lastDrilledNodeId,
            };
          }
        });
        toast({ title: "Tree Reloaded", description: "The latest version of the tree has been loaded." });
        console.log('INFO: Reloaded tree due to external change.')
      } else {
        toast({ variant: "destructive", title: "Reload Failed", description: `Could not reload the tree.` });
        console.error(`ERROR: Failed to reload tree with ID ${idToLoad}.`);
      }
    },
    [activeTreeId, setAllTrees, toast, currentUser]
  );

  const executeCommand = useCallback(async (command: Command, isUndoable: boolean = true) => {
    if (!activeTreeId || !currentUser) { // CRITICAL: Stop if no user
      performAction(command.execute, false);
      return;
    }

    const newTimestamp = new Date().toISOString();

    const finalTreeSnapshot = produce(allTrees, draft => {
      const treeToUpdate = draft.find(t => t.id === activeTreeId);
      if (treeToUpdate) {
        command.execute(draft);
        treeToUpdate.updatedAt = newTimestamp;
      }
    });

    const finalTreeFile = finalTreeSnapshot.find(t => t.id === activeTreeId);

    setAllTrees(() => finalTreeSnapshot as WritableDraft<TreeFile[]>);

    if (command.post && finalTreeFile) {
      try {
        await command.post(finalTreeFile, newTimestamp);
      } catch (error) {
        console.error("Database operation failed:", error);
        toast({
          variant: 'destructive',
          title: 'Save Failed',
          description: 'Your change could not be saved. Reloading the tree to ensure data consistency.'
        });
        await reloadActiveTree();
        return; // Important to stop further execution like history update
      }
    }

    if (isUndoable) {
      const newHistory = commandHistory.slice(0, historyIndex + 1);
      newHistory.push(command);
      if (newHistory.length > 30) {
        newHistory.shift();
      }
      setCommandHistory(() => newHistory);
      setHistoryIndex(newHistory.length - 1);
    }

  }, [allTrees, activeTreeId, commandHistory, historyIndex, setAllTrees, setCommandHistory, currentUser, performAction, toast, reloadActiveTree]);

  const canUndo = historyIndex >= 0;
  const canRedo = historyIndex < commandHistory.length - 1;

  const getActionDescription = (command?: Command): string | null => {
    if (!command) return null;
    return command.type.replace(/_/g, ' ').toLowerCase();
  }

  const undoActionDescription = useMemo(() => getActionDescription(commandHistory[historyIndex]), [commandHistory, historyIndex]);
  const redoActionDescription = useMemo(() => getActionDescription(commandHistory[historyIndex + 1]), [commandHistory, historyIndex]);

  // Client-side security filter. Only show trees the user has access to.
  const visibleTrees = useMemo(() => {
    if (initialTree && !currentUser) {
      // For public pages, always include the server-rendered tree.
      return [initialTree];
    }
    if (!currentUser) return allTrees; // For demo mode

    return allTrees.filter(tree =>
      tree.userId === currentUser.id ||
      (tree.sharedWith && tree.sharedWith.includes(currentUser.id)) ||
      (tree.shares && tree.shares.some(s => s.userId === currentUser.id)) ||
      (tree.teamShares && tree.teamShares.some(ts => userTeams.some(t => t.id === ts.teamId)))
    );
  }, [allTrees, currentUser, initialTree, userTeams]);

  const activeTree = allTrees.find((t) => t.id === activeTreeId);

  const getTemplateById = useCallback(
    (id: string): Template | undefined => {
      return activeTree?.templates?.find((t) => t.id === id);
    },
    [activeTree]
  );

  // O(1) lookup map: nodeId -> { node, parent }
  // Built once per tree change, eliminates recursive O(N) searches.
  const nodeMap = useMemo(() => {
    const map = new Map<string, { node: TreeNode; parent: TreeNode | null }>();
    if (!activeTree?.tree) return map;

    const buildMap = (nodes: TreeNode[], parent: TreeNode | null) => {
      for (const node of nodes) {
        // Only store the first occurrence (closest to root) to match
        // the original recursive search behavior.
        if (!map.has(node.id)) {
          map.set(node.id, { node, parent });
        }
        if (node.children) {
          buildMap(node.children, node);
        }
      }
    };
    buildMap(activeTree.tree, null);
    return map;
  }, [activeTree?.tree]);

  const findNodeAndParent = useCallback((nodeId: string, nodes?: TreeNode[]): { node: TreeNode; parent: TreeNode | null } | null => {
    // Fast path: O(1) lookup when searching the default tree
    if (!nodes) {
      return nodeMap.get(nodeId) ?? null;
    }

    // Fallback: recursive search for custom subtree overrides
    for (const node of nodes) {
      if (node.id === nodeId) {
        return { node, parent: null };
      }
      if (node.children) {
        const found = findNodeAndParent(nodeId, node.children);
        if (found) {
          return { ...found, parent: found.parent || node };
        }
      }
    }
    return null;
  }, [nodeMap]);

  const findNodesByQuery = useCallback((query: QueryDefinition): TreeNode[] => {
    if (!activeTree || !query || !query.targetTemplateId) return [];

    const targetTemplate = getTemplateById(query.targetTemplateId);
    if (!targetTemplate) return [];

    const hasMatchingAncestor = (node: TreeNode, relationTemplateId: string, relationRules: SimpleQueryRule[]): boolean => {
      let current = node;
      while (true) {
        // Uses O(1) nodeMap lookup (no nodes argument)
        const parentInfo = findNodeAndParent(current.id);
        if (!parentInfo || !parentInfo.parent) {
          return false; // Reached root
        }
        const parent = parentInfo.parent;
        if (parent.templateId === relationTemplateId) {
          const matches = (relationRules || []).every(rule => {
            const fieldValue = (parent.data || {})[rule.fieldId!];
            return evaluateCondition(rule.operator, fieldValue, rule.value!);
          });
          if (matches) return true;
        }
        current = parent;
      }
    };

    const hasMatchingDescendant = (node: TreeNode, relationTemplateId: string, relationRules: SimpleQueryRule[]): boolean => {
      const queue: TreeNode[] = [...(node.children || [])];
      while (queue.length > 0) {
        const currentNode = queue.shift()!;
        if (currentNode.templateId === relationTemplateId) {
          const matches = (relationRules || []).every(rule => {
            const fieldValue = (currentNode.data || {})[rule.fieldId!];
            return evaluateCondition(rule.operator, fieldValue, rule.value!);
          });
          if (matches) return true;
        }
        if (currentNode.children) {
          queue.push(...currentNode.children);
        }
      }
      return false;
    };

    const results: TreeNode[] = [];

    // Iterate directly over the pre-built nodeMap instead of flattening the tree
    for (const [, { node }] of nodeMap) {
      if (node.templateId === query.targetTemplateId) {
        const matches = (query.rules || []).every(rule => {
          const { type = 'field' } = rule;
          if (type === 'field') {
            if (!rule.fieldId) return false;
            const fieldValue = (node.data || {})[rule.fieldId];
            return evaluateCondition(rule.operator as ConditionalRuleOperator, fieldValue, rule.value!);
          }
          if (type === 'ancestor') {
            if (!rule.relationTemplateId) return false;
            return hasMatchingAncestor(node, rule.relationTemplateId, rule.relationRules!);
          }
          if (type === 'descendant') {
            if (!rule.relationTemplateId) return false;
            return hasMatchingDescendant(node, rule.relationTemplateId, rule.relationRules!);
          }
          return false;
        });

        if (matches) {
          results.push(node);
        }
      }
    }
    return results;
  }, [activeTree, getTemplateById, findNodeAndParent, nodeMap]);

  const reloadAllTrees = useCallback(async () => {
    if (!currentUser) return;
    console.log("INFO: Reloading all trees from server...");
    const loadedTrees = await loadAllTreeFiles();
    loadedTrees.sort((a, b) => (a.order || 0) - (b.order || 0));
    setAllTrees(() => loadedTrees);
  }, [currentUser, setAllTrees]);

  const setActiveTreeId = useCallback((id: string | null) => {
    _setActiveTreeId(id);
    setCommandHistory(() => []);
    setHistoryIndex(-1);
    setSelectedNodeIds([]);
    setLastSelectedNodeId(null);
    setIsSelectionModeActive(false);
    if (currentUser) {
      setLastActiveTreeIdForUser(id);
    }
  }, [setCommandHistory, setHistoryIndex, setLastActiveTreeIdForUser, currentUser, setSelectedNodeIds, setLastSelectedNodeId]);


  const createNewTree = useCallback(
    async (title: string, user?: User): Promise<string | null> => {
      const userToCreateFor = user || currentUser;
      if (!userToCreateFor) return null;
      const newOrder = allTrees.length;
      const { treeFile, initialNodes } = await createDefaultTreeFile(title, userToCreateFor.id, newOrder);

      const createdTree = await createTreeFileInDb(
        treeFile,
        initialNodes
      );

      const fullCreatedTree = await loadTreeFile(createdTree.id);
      if (fullCreatedTree) {
        setAllTrees((draft) => { draft.push(fullCreatedTree) });
        setActiveTreeId(fullCreatedTree.id);
        return fullCreatedTree.id;
      }
      return null;
    },
    [currentUser, allTrees, setAllTrees, setActiveTreeId]
  );

  const importTreeFromJson = useCallback(
    async (jsonData: any, user?: User, rewriteAttachmentPaths: boolean = false): Promise<string | null> => {
      const userToImportFor = user || currentUser;
      if (!userToImportFor) {
        throw new Error("You must be logged in to import a tree.");
      }

      const nodes = jsonData.nodes || jsonData.tree;
      if (!nodes) {
        throw new Error("JSON file must contain a 'nodes' or 'tree' property.");
      }

      const idMap = new Map<string, string>();
      const templates = jsonData.templates || [];
      const newUserId = userToImportFor.id;

      // First pass: create new IDs and map old to new
      const nodeDataToCreate: Partial<TreeNode>[] = nodes.map((node: TreeNode) => {
        const newId = generateClientSideId();
        idMap.set(node.id, newId);
        return {
          ...node,
          _id: newId,
          id: newId,
          children: [], // Children are handled via parentIds
        };
      });

      // Regex to find internal links
      const linkRegex = /node:\/\/([\w.:-]+)/g;

      // Second pass: remap parentIds and internal links
      nodeDataToCreate.forEach((node) => {
        // Remap parentIds
        if (node.parentIds) {
          node.parentIds = node.parentIds.map((pid: string) => idMap.get(pid)!).filter(Boolean);
        }

        // Remap fields in data
        if (node.data) {
          const template = templates.find((t: Template) => t.id === node.templateId);
          if (template) {
            template.fields.forEach((field: Field) => {
              if (node.data![field.id]) {
                const processValue = (value: string): string => {
                  return value.replace(linkRegex, (match: string, oldId: string) => {
                    return idMap.get(oldId) ? `node://${idMap.get(oldId)}` : match;
                  });
                };

                if ((field.type === "link" || field.type === "textarea" || field.type === "markdown") && typeof node.data![field.id] === 'string') {
                  node.data![field.id] = processValue(node.data![field.id]);
                }
                // Only rewrite attachment paths if explicitly told to (i.e., for ZIP imports)
                else if (rewriteAttachmentPaths && (field.type === "picture" || field.type === "attachment")) {
                  const value = node.data![field.id];
                  const attachmentRegex = /\/attachments\/([^/]+)\/(.+)/;

                  const rewritePath = (item: string | AttachmentInfo) => {
                    const serverPath = typeof item === "string" ? item : item.path;
                    const match = serverPath.match(attachmentRegex);
                    if (!match) return item; // Not a recognized attachment path

                    const newPath = `/attachments/${newUserId}/${match[2]}`;
                    return typeof item === "string" ? newPath : { ...item, path: newPath };
                  };

                  if (Array.isArray(value)) {
                    node.data![field.id] = value.map(rewritePath);
                  } else if (typeof value === "string" || (typeof value === "object" && (value as any).path)) {
                    node.data![field.id] = rewritePath(value as any);
                  }
                }
              }
            });
          }
        }
      });

      const { id, shortcuts: shortcutHints, ...restOfTreeFile } = jsonData;
      const newTreeData = {
        ...restOfTreeFile,
        title: jsonData.title || "Imported Tree",
        userId: userToImportFor.id,
        templates: jsonData.templates || [],
        expandedNodeIds: [],
        order: allTrees.length, // Add to the end by default
      };

      const createdTree = await createTreeFileInDb(newTreeData, []);
      const treeId = createdTree.id;

      const nodesForDb = nodeDataToCreate.map((n) => ({ ...n, treeId, userId: userToImportFor.id }));

      if (nodesForDb.length > 0) {
        await batchCreateNodes(nodesForDb);
      }

      const importedShortcuts = remapShortcutHints(shortcutHints, idMap, treeId);
      if (importedShortcuts.length > 0) {
        const isCurrentUser = currentUser?.id === userToImportFor.id;
        const existingShortcuts = currentUser?.id === userToImportFor.id ? currentUser.nodeShortcuts : userToImportFor.nodeShortcuts;
        const mergedShortcuts = sanitizeNodeShortcuts([...(existingShortcuts ?? []), ...importedShortcuts]);
        try {
          if (isCurrentUser) {
            setNodeShortcuts(mergedShortcuts);
          } else {
            await updateUserSettings({ nodeShortcuts: mergedShortcuts });
          }
        } catch (error) {
          console.error("ERROR: Failed to save imported node shortcuts:", error);
        }
      }

      const finalTree = await loadTreeFile(treeId);
      if (finalTree) {
        setAllTrees((draft) => { draft.push(finalTree) });
        setActiveTreeId(treeId);
        return finalTree.id;
      }
      return null;
    },
    [currentUser, allTrees, setAllTrees, setActiveTreeId, setNodeShortcuts]
    );

  const deleteTree = async (id: string) => {
    if (!currentUser) return;
    const treeToDelete = allTrees.find((t: TreeFile) => t.id === id);
    if (!treeToDelete) return;

    try {
      await deleteTreeFileFromDb(id);

      setAllTrees((draft) => {
        const index = draft.findIndex((t: TreeFile) => t.id === id);
        if (index > -1) draft.splice(index, 1);
      });

      if (activeTreeId === id) {
        const newActiveId = allTrees.length > 1 ? allTrees.find(t => t.id !== id)?.id || null : null;
        setActiveTreeId(newActiveId);
        if (newActiveId === null) router.push("/roots");
      }

      toast({ title: "Tree Deleted", description: `"${treeToDelete.title}" was permanently deleted.` });
    } catch (error) {
      toast({ variant: "destructive", title: "Error", description: `Failed to delete the tree.` });
      await reloadAllTrees();
    }
  };

  const duplicateTree = useCallback(async (treeId: string) => {
    if (!currentUser) return;
    const treeToDuplicate = allTrees.find(t => t.id === treeId);
    if (!treeToDuplicate) {
      toast({ variant: "destructive", title: "Error", description: "Could not find the tree to duplicate." });
      return;
    }

    try {
      const treeJson = generateJsonForExport(
        treeToDuplicate.title,
        treeToDuplicate.tree,
        treeToDuplicate.templates,
        getShortcutHintsForTree(currentUser.nodeShortcuts, treeId)
      );
      treeJson.title = `${treeToDuplicate.title} - Copy`;

      await importTreeFromJson(treeJson, currentUser);
      toast({ title: "Tree Duplicated", description: `A copy of "${treeToDuplicate.title}" has been created.` });
    } catch (err) {
      const error = err as Error;
      toast({ variant: "destructive", title: "Duplication Failed", description: error.message });
    }
  }, [allTrees, currentUser, importTreeFromJson, toast]);


  const {
    conflictState,
    setConflictState,
    linkTreeToRepo,
    fetchRepoHistory,
    syncFromRepo,
    restoreToCommit,
    resolveConflict,
    unlinkTreeFromRepo,
    createAndLinkTreeToRepo,
    commitToRepo: commitToRepoViaSync,
  } = useGitSync({
    currentUser,
    allTrees,
    performAction,
    importTreeFromJson,
    deleteTree,
    reloadActiveTree,
    reloadAllTrees,
    setActiveTreeId,
    replaceTree: async (oldTreeId: string, newTreeId: string, metaToKeep: Partial<TreeFile>) => {
      await deleteTreeFileFromDb(oldTreeId);
      const { tree, ...rest } = metaToKeep as any;
      await saveTreeFile({ ...rest, id: newTreeId });
    },
  });

  const undoLastAction = useCallback(async () => {
    if (!canUndo || !currentUser) return; // Must be logged in to undo
    const commandToUndo = commandHistory[historyIndex];
    if (!commandToUndo) return;

    const newTimestamp = new Date().toISOString();

    const undoSnapshot = produce(allTrees, draft => {
      if (commandToUndo.getUndoState) {
        commandToUndo.getUndoState(draft, commandToUndo);
      }
      const treeToUpdate = draft.find(t => t.id === activeTreeId);
      if (treeToUpdate) {
        treeToUpdate.updatedAt = newTimestamp;
      }
    });

    try {
      await commandToUndo.undo(newTimestamp);
    } catch (error) {
      console.error("Undo operation failed in database:", error);
      toast({ variant: 'destructive', title: 'Undo Failed', description: 'Could not save the undo operation. Reloading to prevent data inconsistency.' });
      await reloadActiveTree();
      return;
    }

    setAllTrees(() => undoSnapshot);
    setHistoryIndex((prev) => prev - 1);

    toast({
      title: "Undo",
      description: `Reversed action: ${getActionDescription(commandToUndo)}`,
    });

  }, [canUndo, commandHistory, historyIndex, setAllTrees, setHistoryIndex, toast, allTrees, activeTreeId, currentUser, reloadActiveTree]);

  const redoLastAction = useCallback(async () => {
    const newIndex = historyIndex + 1;
    if (!canRedo || newIndex >= commandHistory.length || !currentUser) return; // Must be logged in to redo

    const commandToRedo = commandHistory[newIndex];
    if (!commandToRedo) return;

    const newTimestamp = new Date().toISOString();

    const afterState = produce(allTrees, draft => {
      const treeToUpdate = draft.find(t => t.id === activeTreeId);
      if (treeToUpdate) {
        commandToRedo.execute(draft);
        treeToUpdate.updatedAt = newTimestamp;
      }
    });

    const finalTreeFile = afterState.find(t => t.id === activeTreeId);

    // Optimistically update UI first.
    setAllTrees(() => afterState);
    setHistoryIndex(newIndex);

    toast({
      title: 'Redo',
      description: `Re-applied action: ${getActionDescription(commandToRedo)}`,
    });

    try {
      if (commandToRedo.redo) {
        await commandToRedo.redo(finalTreeFile, newTimestamp);
      } else if (commandToRedo.post && finalTreeFile) {
        await commandToRedo.post(finalTreeFile, newTimestamp);
      }
    } catch (error) {
      console.error("Redo operation failed in database:", error);
      toast({ variant: 'destructive', title: 'Redo Failed', description: 'Could not save the redo operation. Reloading to prevent data inconsistency.' });
      await reloadActiveTree();
      return;
    }
  }, [canRedo, commandHistory, historyIndex, allTrees, activeTreeId, setAllTrees, setHistoryIndex, toast, currentUser, reloadActiveTree]);


  const loadUserSpecificData = useCallback(
    async (user: User) => {
      setIsTreeDataLoading(true);
      try {
        let loadedTrees = await loadAllTreeFiles();
        if (loadedTrees.length === 0) {
          const welcomeGuideData = await loadExampleFromFile("welcome-guide.json");
          if (welcomeGuideData) {
            await importTreeFromJson(welcomeGuideData, user, true);
            loadedTrees = await loadAllTreeFiles();
          } else {
            await createNewTree("My First Tree", user);
            loadedTrees = await loadAllTreeFiles();
          }
        }

        loadedTrees.sort((a, b) => (a.order || 0) - (b.order || 0));

        setAllTrees(() => loadedTrees);
        const lastActiveTreeId = user.lastActiveTreeId;
        if (lastActiveTreeId && loadedTrees.some((t) => t.id === lastActiveTreeId)) {
          setActiveTreeId(lastActiveTreeId);
        } else {
          setActiveTreeId(loadedTrees[0]?.id || null);
        }

      } catch (error) {
        console.error("ERROR: Failed to initialize auth:", error);
      } finally {
        setIsDataLoaded(true);
        setIsTreeDataLoading(false);
      }
    },
    [createNewTree, importTreeFromJson, setAllTrees, setActiveTreeId]
  );

  const activeTreeRef = useRef<TreeFile | undefined>(undefined);
  useEffect(() => {
    activeTreeRef.current = activeTree;
  }, [activeTree]);

  useEffect(() => {
    // Don't poll if there's an initialTree (public view) or no user.
    if (initialTree || !currentUser) return;

    const intervalId = setInterval(async () => {
      if (!activeTreeRef.current) return;
      try {
        const response = await fetch(`/api/tree-status/${activeTreeRef.current.id}`);
        if (response.ok) {
          const { updatedAt: serverUpdatedAt } = await response.json();

          if (!activeTreeRef.current) return;
          const localUpdatedAt = activeTreeRef.current.updatedAt;

          if (serverUpdatedAt && localUpdatedAt) {
            const serverTime = new Date(serverUpdatedAt).getTime();
            const localTime = new Date(localUpdatedAt).getTime();

            if (serverTime > localTime + 1000) {
              await reloadActiveTree();
            }
          }
        }
      } catch (error) {
        console.warn("Polling for tree status failed:", error);
      }
    }, 5000);

    return () => clearInterval(intervalId);
  }, [initialTree, currentUser, reloadActiveTree]);


  const initializedUserIdRef = useRef<string | null>(null);
  useEffect(() => {
    // If there's no initialTree (standard authenticated flow), load user data.
    if (!initialTree && currentUser && !isDataLoaded) {
      if (initializedUserIdRef.current === currentUser.id) return;
      initializedUserIdRef.current = currentUser.id;
      loadUserSpecificData(currentUser);
    } else if (!initialTree && !currentUser && isDataLoaded) {
      // If the user logs out, reset the state.
      initializedUserIdRef.current = null;
      setAllTrees(() => []);
      setActiveTreeId(null);
      setCommandHistory(() => []);
      setHistoryIndex(-1);
      setIsDataLoaded(false);
      setIsTreeDataLoading(true);
    }
  }, [currentUser, isDataLoaded, loadUserSpecificData, setAllTrees, setActiveTreeId, setCommandHistory, setHistoryIndex, initialTree]);

  const commitToRepo = useCallback(
    (treeId: string, message: string, token: string, force: boolean = false, treeFileToCommit?: TreeFile): Promise<{ success: boolean; error?: string, commitSha?: string }> => {
      if (!currentUser) {
        toast({ variant: 'destructive', title: 'Action Denied', description: 'You must be logged in to commit.' });
        return Promise.resolve({ success: false, error: 'Not authenticated' });
      }
      // Clear history on commit to prevent complex state issues
      setCommandHistory(() => []);
      setHistoryIndex(-1);
      setIsDirty(false);
      return commitToRepoViaSync(treeId, message, token, force, treeFileToCommit);
    },
    [commitToRepoViaSync, setCommandHistory, setHistoryIndex, currentUser, toast]
  );

  /* ------------------------------- Teams ---------------------------------- */

  const loadTeams = useCallback(async () => {
    if (!currentUser) return;
    setIsTeamsLoading(true);
    try {
      const teams = await loadUserTeamsFromDb();
      setUserTeams(teams);
    } catch (error) {
      console.error("Failed to load teams:", error);
    } finally {
      setIsTeamsLoading(false);
    }
  }, [currentUser]);

  useEffect(() => {
    if (currentUser && isDataLoaded) {
      loadTeams();
    }
  }, [currentUser, isDataLoaded, loadTeams]);

  const createTeam = useCallback(async (name: string, leaderIds: string[]) => {
    try {
      await createTeamInDb(name, leaderIds);
      await loadTeams();
      toast({ title: "Team Created", description: `Team "${name}" has been created.` });
    } catch (error: any) {
      toast({ variant: "destructive", title: "Error", description: error.message });
    }
  }, [loadTeams, toast]);

  const updateTeamMembers = useCallback(async (teamId: string, memberIds: string[]) => {
    try {
      await updateTeamMembersInDb(teamId, memberIds);
      await loadTeams();
      toast({ title: "Members Updated", description: "Team members have been updated." });
    } catch (error: any) {
      toast({ variant: "destructive", title: "Error", description: error.message });
    }
  }, [loadTeams, toast]);

  const assignTeamLeaders = useCallback(async (teamId: string, leaderIds: string[]) => {
    try {
      await assignTeamLeadersInDb(teamId, leaderIds);
      await loadTeams();
      toast({ title: "Leaders Assigned", description: "Team leaders have been updated." });
    } catch (error: any) {
      toast({ variant: "destructive", title: "Error", description: error.message });
    }
  }, [loadTeams, toast]);

  const deleteTeam = useCallback(async (teamId: string) => {
    try {
      await deleteTeamFromDb(teamId);
      await loadTeams();
      toast({ title: "Team Deleted", description: "The team has been deleted." });
    } catch (error: any) {
      toast({ variant: "destructive", title: "Error", description: error.message });
    }
  }, [loadTeams, toast]);

  const shareTreeWithTeam = useCallback(async (treeId: string, teamId: string, permissions: Partial<TreePermissions>) => {
    try {
      await shareTreeWithTeamInDb(treeId, teamId, permissions);
      await reloadAllTrees();
      toast({ title: "Shared with Team", description: "The tree is now shared with the team." });
    } catch (error: any) {
      toast({ variant: "destructive", title: "Error", description: error.message });
    }
  }, [reloadAllTrees, toast]);

  const revokeShareFromTeam = useCallback(async (treeId: string, teamId: string) => {
    try {
      await revokeShareFromTeamInDb(treeId, teamId);
      await reloadAllTrees();
      toast({ title: "Share Revoked", description: "Team access has been revoked." });
    } catch (error: any) {
      toast({ variant: "destructive", title: "Error", description: error.message });
    }
  }, [reloadAllTrees, toast]);

  const shareTree = useCallback(async (treeId: string, userId: string, permissions?: Partial<TreePermissions>) => {
    try {
      await shareTreeWithUser(treeId, userId, permissions);
      await reloadAllTrees();
      toast({ title: "Shared with User", description: "Access granted successfully." });
    } catch (error: any) {
      toast({ variant: "destructive", title: "Error", description: error.message });
    }
  }, [reloadAllTrees, toast]);

  const revokeShare = useCallback(async (treeId: string, userId: string) => {
    try {
      await revokeShareFromUser(treeId, userId);
      await reloadAllTrees();
      toast({ title: "Share Revoked", description: "User access has been revoked." });
    } catch (error: any) {
      toast({ variant: "destructive", title: "Error", description: error.message });
    }
  }, [reloadAllTrees, toast]);

  const renameTeam = useCallback(async (teamId: string, newName: string) => {
    try {
      await renameTeamInDb(teamId, newName);
      await loadTeams();
      toast({ title: "Team Renamed", description: `Team is now known as "${newName}".` });
    } catch (error: any) {
      toast({ variant: "destructive", title: "Error", description: error.message });
    }
  }, [loadTeams, toast]);

  const debouncedSave = useDebouncedCallback((treeToSave: TreeFile) => {
    if (!currentUser || isSaving) return; // CRITICAL: Only save if logged in

    const newTimestamp = new Date().toISOString();
    const updatedTree = { ...treeToSave, updatedAt: newTimestamp };

    setAllTrees((draft) => {
      const treeIndex = draft.findIndex((t: TreeFile) => t.id === treeToSave.id);
      if (treeIndex > -1) {
        draft[treeIndex].updatedAt = newTimestamp;
      }
    });
    setIsDirty(false);
    setIsSaving(true);

    const { tree, ...metaData } = updatedTree;

    saveTreeFile(metaData, newTimestamp)
      .then(() => {
        console.log(`INFO: Debounced save for tree '${treeToSave.title}' executed successfully.`);
      })
      .catch((error) => {
        console.error("Debounced save failed:", error);
        toast({
          variant: "destructive",
          title: "Auto-Save Failed",
          description: "A background save failed. Reloading the tree to ensure data consistency.",
        });
        reloadActiveTree();
      })
      .finally(() => {
        setIsSaving(false);
      });

  }, 1000);

  useEffect(() => {
    if (currentUser && isDirty && activeTree && !isSaving) { // CRITICAL: Only save if logged in
      debouncedSave(activeTree);
    }
  }, [currentUser, isDirty, activeTree, debouncedSave, isSaving]);

  const findNodeAndContextualParent = useCallback(
    (nodeId: string | null, contextualParentId: string | null, nodes?: TreeNode[]): { node: TreeNode, parent: TreeNode | null } | null => {
      const searchNodes = nodes || activeTree?.tree;
      if (!searchNodes || !nodeId) return null;

      const nodeInfo = findNodeAndParent(nodeId, searchNodes);
      if (!nodeInfo) return null;

      const contextualParent = contextualParentId ? findNodeAndParent(contextualParentId, searchNodes)?.node ?? null : null;
      return { node: nodeInfo.node, parent: contextualParent };
    },
    [activeTree, findNodeAndParent]
  );

  const isCloneOrDescendant = useCallback((nodeId: string, nodes?: TreeNode[]): boolean => {
    const nodeInfo = findNodeAndParent(nodeId, nodes);
    if (!nodeInfo) return false;
    const { node, parent } = nodeInfo;
    if ((node.parentIds || []).length > 1) return true;
    if (parent) return isCloneOrDescendant(parent.id, nodes);
    return false;
  }, [findNodeAndParent]);

  const getSiblingOrderRange = (siblings: TreeNode[], parentId: string | null): { minOrder: number; maxOrder: number } => {
    if (!siblings || siblings.length === 0) return { minOrder: 0, maxOrder: 0 };
    const orders = siblings.map(s => getContextualOrder(s, siblings, parentId));
    return {
      minOrder: Math.min(...orders),
      maxOrder: Math.max(...orders),
    };
  };

  const updateTreeOrder = useCallback(async (updates: { id: string; order: number }[]) => {
    if (!currentUser) return;

    performAction((draft: WritableDraft<TreeFile[]>) => {
      updates.forEach(({ id, order }) => {
        const tree = draft.find((t: TreeFile) => t.id === id);
        if (tree) {
          tree.order = order;
        }
      });
      draft.sort((a, b) => (a.order || 0) - (b.order || 0));
    }, false);

    try {
      await updateTreeOrderInDb(updates);
    } catch (error) {
      console.error("Failed to save tree order:", error);
      toast({
        variant: "destructive",
        title: "Error",
        description: "Could not save the new tree order.",
      });
      await reloadAllTrees();
    }
  }, [currentUser, performAction, reloadAllTrees, toast]);

  const setTreeTitle = (treeId: string, title: string) => {
    if (!activeTreeId) return;

    const currentTree = allTrees.find(t => t.id === treeId);
    if (!currentTree) return;
    const originalTitle = currentTree.title;

    const command: UpdateTreeFileCommand = {
      type: 'UPDATE_TREE_FILE',
      payload: { treeId, updates: { title } },
      originalState: { title: originalTitle },
      execute: (draft: WritableDraft<TreeFile[]>) => {
        const t = draft.find((t: TreeFile) => t.id === treeId);
        if (t) t.title = title;
      },
      post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
        await saveTreeFile({ id: treeId, title }, timestamp);
      },
      undo: async (timestamp?: string) => {
        await saveTreeFile({ id: treeId, title: originalTitle }, timestamp);
      },
      getUndoState: (draft: WritableDraft<TreeFile[]>, command: Command) => {
        const t = draft.find(t => t.id === treeId);
        if (t && (command as UpdateTreeFileCommand).originalState.title) {
          t.title = (command as UpdateTreeFileCommand).originalState.title!;
        }
      }
    };
    executeCommand(command);
  };

  const setTemplates = useCallback((updater: Template[] | ((current: Template[]) => Template[])) => {
    if (!activeTreeId) return;
    const currentTree = allTrees.find(t => t.id === activeTreeId);
    if (!currentTree) return;

    const originalTemplates = currentTree.templates;
    const newTemplates = typeof updater === 'function' ? updater(originalTemplates) : updater;

    const command: UpdateTreeFileCommand = {
      type: 'UPDATE_TREE_FILE',
      payload: { treeId: activeTreeId, updates: { templates: newTemplates } },
      originalState: { templates: originalTemplates },
      execute: (draft: WritableDraft<TreeFile[]>) => {
        const tree = draft.find((t: TreeFile) => t.id === activeTreeId);
        if (tree) {
          tree.templates = typeof updater === 'function'
            ? produce(tree.templates, updater as (draft: WritableDraft<Template[]>) => void)
            : updater;
        }
      },
      post: async (finalTreeFile?: TreeFile, timestamp?: string) => {
        if (finalTreeFile && activeTreeId) {
          await saveTreeFile({ id: activeTreeId, templates: finalTreeFile.templates }, timestamp);
        }
      },
      undo: async (timestamp?: string) => {
        if (activeTreeId) {
          await saveTreeFile({ id: activeTreeId, templates: originalTemplates }, timestamp);
        }
      },
      getUndoState: (draft: WritableDraft<TreeFile[]>, cmd: Command) => {
        if (!activeTreeId) return;
        const tree = draft.find((t: TreeFile) => t.id === activeTreeId);
        const originalState = (cmd as UpdateTreeFileCommand).originalState;
        if (tree && originalState.templates) {
          tree.templates = originalState.templates;
        }
      },
    };
    executeCommand(command, true);
  }, [activeTreeId, allTrees, executeCommand]);

  const importTemplates = useCallback((newTemplates: Template[]) => {
    setTemplates((currentTemplates: Template[]) => {
      const existingIds = new Set(currentTemplates.map((t) => t.id));
      let importedCount = 0;
      const templatesToAdd = [];
      for (const t of newTemplates) {
        if (!existingIds.has(t.id)) {
          templatesToAdd.push(t);
          existingIds.add(t.id);
          importedCount++;
        }
      }
      console.log(`INFO: Imported ${importedCount} new templates.`);
      return [...currentTemplates, ...templatesToAdd];
    });
  }, [setTemplates]);

  const pendingExpandedSaveRef = useRef<{ treeId: string; expandedNodeIds: string[] } | null>(null);
  const expandedSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushExpandedNodeIdsSave = useCallback(() => {
    if (expandedSaveTimerRef.current) {
      clearTimeout(expandedSaveTimerRef.current);
      expandedSaveTimerRef.current = null;
    }
    const pending = pendingExpandedSaveRef.current;
    if (!pending) return;
    pendingExpandedSaveRef.current = null;
    saveTreeFile({ id: pending.treeId, expandedNodeIds: pending.expandedNodeIds });
  }, []);

  useEffect(() => {
    window.addEventListener('beforeunload', flushExpandedNodeIdsSave);
    return () => {
      window.removeEventListener('beforeunload', flushExpandedNodeIdsSave);
      flushExpandedNodeIdsSave();
    };
  }, [activeTreeId, flushExpandedNodeIdsSave]);

  // Expansion is stored per tree and shared by everyone who opens a shared tree (existing behavior).
  const setExpandedNodeIds = useCallback((updater: (draft: WritableDraft<string[]>) => void | WritableDraft<string[]>, isUndoable = true) => {
    if (!activeTreeId) return;

    // Always update local state immediately for UI responsiveness
    const newExpandedIds = produce(activeTree?.expandedNodeIds ?? [], updater as any);
    setAllTrees((draft) => {
      const tree = draft.find((t) => t.id === activeTreeId);
      if (tree) {
        tree.expandedNodeIds = newExpandedIds;
      }
    });

    // Only save to DB if a user is logged in
    if (currentUser) {
      pendingExpandedSaveRef.current = {
        treeId: activeTreeId,
        expandedNodeIds: sanitizeExpandedNodeIds(newExpandedIds, activeTree?.tree ?? []),
      };
      if (expandedSaveTimerRef.current) clearTimeout(expandedSaveTimerRef.current);
      expandedSaveTimerRef.current = setTimeout(flushExpandedNodeIdsSave, EXPANDED_SAVE_DEBOUNCE_MS);
    }
  }, [activeTreeId, activeTree?.expandedNodeIds, activeTree?.tree, setAllTrees, currentUser, flushExpandedNodeIdsSave]);

  const setLastDrilledNodeId = useCallback((nodeId: string | null) => {
    if (!activeTreeId) return;

    setAllTrees((draft) => {
      const tree = draft.find((t) => t.id === activeTreeId);
      if (tree) {
        tree.lastDrilledNodeId = nodeId;
      }
    });

    if (currentUser) {
      saveTreeFile({ id: activeTreeId, lastDrilledNodeId: nodeId });
    }
  }, [activeTreeId, setAllTrees, currentUser]);

  const expandToNode = useCallback((nodeId: string) => {
    if (!activeTree) return;
    const pathToExpand: string[] = [];
    let currentId: string | null = nodeId;

    // We walk up the tree from the target node to the root.
    while (currentId) {
      const nodeInfo = findNodeAndParent(currentId, activeTree.tree);
      if (!nodeInfo) break; // Should not happen in a consistent tree

      const parent = nodeInfo.parent;
      // If there's a parent, we need to find its instance ID to ensure it's expanded.
      if (parent) {
        // To construct the parent's instance ID, we need ITS parent (the grandparent).
        // This assumes a single primary path for clones, which is acceptable for this feature.
        const grandParentInfo = findNodeAndParent(parent.id, activeTree.tree);
        const grandParentId = grandParentInfo?.parent?.id || 'root';
        const parentInstanceId = `${parent.id}_${grandParentId}`;
        pathToExpand.unshift(parentInstanceId); // Add to the front to maintain order from root down.
      }
      // Move up to the next parent.
      currentId = parent ? parent.id : null;
    }

    if (pathToExpand.length > 0) {
      setExpandedNodeIds((currentIds: WritableDraft<string[]>) => {
        const idSet = new Set(currentIds);
        pathToExpand.forEach(id => idSet.add(id));
        // No need to check if it's already there, Set handles it.
        return Array.from(idSet);
      }, false); // This is a view change, not undoable.
    }
  }, [activeTree, findNodeAndParent, setExpandedNodeIds]);

  const expandAllFromNode = useCallback((nodesToExpand: { nodeId: string, parentId: string | null }[]) => {
    if (!activeTree || nodesToExpand.length === 0) return;

    const allIdsToAdd = new Set<string>();

    const traverse = (nodes: TreeNode[], parentId: string | null) => {
      for (const node of nodes) {
        allIdsToAdd.add(`${node.id}_${parentId || "root"}`);
        (node.parentIds || []).forEach(pId => {
          if (pId !== (parentId || 'root')) {
            allIdsToAdd.add(`${node.id}_${pId}`);
          }
        });
        if (node.children) {
          traverse(node.children, node.id);
        }
      }
    };

    for (const { nodeId, parentId } of nodesToExpand) {
      const result = findNodeAndParent(nodeId, activeTree.tree);
      if (!result) continue;
      const { node } = result;
      traverse([node], parentId);
    }

    if (allIdsToAdd.size > 0) {
      setExpandedNodeIds((currentIds: WritableDraft<string[]>) => {
        const idSet = new Set(currentIds);
        allIdsToAdd.forEach(id => idSet.add(id));
        return Array.from(idSet);
      }, true);
    }
  }, [activeTree, findNodeAndParent, setExpandedNodeIds]);

  const collapseAllFromNode = useCallback((nodesToCollapse: { nodeId: string, parentId: string | null }[]) => {
    if (!activeTree || nodesToCollapse.length === 0) return;

    const allIdsToRemove = new Set<string>();

    const traverse = (nodes: TreeNode[], parentId: string | null) => {
      for (const node of nodes) {
        allIdsToRemove.add(`${node.id}_${parentId || "root"}`);
        (node.parentIds || []).forEach(pId => {
          if (pId !== (parentId || 'root')) {
            allIdsToRemove.add(`${node.id}_${pId}`);
          }
        });
        if (node.children) {
          traverse(node.children, node.id);
        }
      }
    };

    for (const { nodeId, parentId } of nodesToCollapse) {
      const result = findNodeAndParent(nodeId, activeTree.tree);
      if (!result) continue;
      const { node } = result;

      traverse([node], parentId);
    }

    if (allIdsToRemove.size > 0) {
      setExpandedNodeIds((currentIds: WritableDraft<string[]>) => {
        for (let i = currentIds.length - 1; i >= 0; i--) {
          if (allIdsToRemove.has(currentIds[i])) {
            currentIds.splice(i, 1);
          }
        }
      }, true);
    }
  }, [activeTree, findNodeAndParent, setExpandedNodeIds]);

  const actionContext: ActionContext = useMemo(() => ({
    activeTree,
    currentUser,
    activeTreeId,
    executeCommand,
    findNodeAndParent,
    allTrees: visibleTrees,
    findNodeAndContextualParent,
    reloadActiveTree,
    isCloneOrDescendant,
    clipboard,
    toast,
    getSiblingOrderRange,
    selectedNodeIds,
    getTemplateById,
  }), [
    activeTree, currentUser, activeTreeId, executeCommand, findNodeAndParent,
    visibleTrees, findNodeAndContextualParent, reloadActiveTree,
    isCloneOrDescendant, clipboard, toast, getSiblingOrderRange, selectedNodeIds,
    getTemplateById,
  ]);

  const addRootNode = async (nodeData: Partial<Omit<TreeNode, "id" | "children">>) => {
    await addRootNodeAction(actionContext, nodeData as Omit<TreeNode, 'id' | 'children' | 'treeId' | 'userId' | 'parentIds' | 'order'>);
  }

  const addChildNode = async (parentNodeId: string, childNodeData: Partial<Omit<TreeNode, "id" | "children">>, contextualParentId: string | null) => {
    await addChildNodeAction(actionContext, parentNodeId, childNodeData, contextualParentId);
  };

  const addSiblingNode = async (siblingNodeId: string, nodeToAddData: Partial<Omit<TreeNode, 'id' | 'children'>>, contextualParentId: string | null) => {
    await addSiblingNodeAction(actionContext, siblingNodeId, nodeToAddData, contextualParentId);
  };

  const updateNode = async (nodeId: string, newNodeData: Partial<Omit<TreeNode, 'id' | 'children'>>) => {
    await updateNodeAction(actionContext, nodeId, newNodeData);
  };

  const updateNodeNamesForTemplate = async (template: Template) => {
    await updateNodeNamesForTemplateAction(actionContext, template);
  };

  const changeNodeTemplate = async (nodeId: string, newTemplateId: string) => {
    await changeNodeTemplateAction(actionContext, nodeId, newTemplateId);
  };

  const changeMultipleNodesTemplate = async (instanceIds: string[], newTemplateId: string) => {
    await changeMultipleNodesTemplateAction(actionContext, instanceIds, newTemplateId);
  };

  const deleteNode = async (nodeId: string, contextualParentId: string | null) => {
    await deleteNodeAction(actionContext, nodeId, contextualParentId);
  };

  const deleteNodes = async (instanceIds: string[]) => {
    await deleteNodesAction(actionContext, instanceIds);
  };

  const pasteNodes = async (targetNodeId: string, position: 'child' | 'sibling', contextualParentId: string | null, nodes?: TreeNode[]) => {
    await copyNodesAction(actionContext, targetNodeId, position, contextualParentId, nodes);
  };

  const moveNodes = async (moves: { nodeId: string; targetNodeId: string; position: 'child' | 'sibling' | 'child-bottom'; sourceContextualParentId: string | null; targetContextualParentId: string | null; }[]) => {
    await moveNodesAction(actionContext, moves);
  };

  const moveNodeOrder = async (nodeId: string, direction: "up" | "down", contextualParentId: string | null) => {
    await moveNodeOrderAction(actionContext, nodeId, direction, contextualParentId);
  };

  const pasteNodesAsClones = async (targetNodeId: string, as: 'child' | 'sibling', nodeIdsToClone: string[], contextualParentId: string | null) => {
    await pasteNodesAsClonesAction(actionContext, targetNodeId, as, nodeIdsToClone, contextualParentId);
  };

  const toggleStarredForSelectedNodes = async () => {
    await toggleStarredForSelectedNodesAction(actionContext);
  };

  const batchUpdateNodeData = async (instanceIds: string[], data: Record<string, any>) => {
    await batchUpdateNodesDataAction(actionContext, instanceIds, data);
  };

  const exportNodesAsJson = (nodesToExport: TreeNode[], baseName: string) => {
    if (!activeTree || nodesToExport.length === 0) return;
    const dataToExport = generateJsonForExport(
      baseName,
      nodesToExport,
      activeTree.templates,
      getShortcutHintsForTree(currentUser?.nodeShortcuts, activeTree.id)
    );
    const data = JSON.stringify(dataToExport, null, 2);
    const blob = new Blob([data], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${baseName.replace(/\s/g, "_")}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const copyNodesAsJson = async (nodesToCopy: TreeNode[], baseName: string) => {
    if (!activeTree || nodesToCopy.length === 0) {
      toast({ variant: "destructive", title: "Nothing to copy", description: "There are no nodes to copy." });
      return;
    }
    const envelope = buildLlmCompactExport({
      title: baseName,
      nodes: nodesToCopy,
      templates: activeTree.templates,
      shortcuts: getShortcutHintsForTree(currentUser?.nodeShortcuts, activeTree.id),
      treeNodeCount: nodeMap.size,
    });
    const ok = await copyToClipboard(JSON.stringify(envelope, null, 2));
    toast(ok
      ? { title: "Copied for LLM", description: `${nodesToCopy.length} ${nodesToCopy.length === 1 ? "node" : "nodes"} copied to clipboard.` }
      : { variant: "destructive", title: "Copy failed", description: "Couldn't access the clipboard." });
  };

  const exportNodesAsArchive = async (nodes: TreeNode[], baseName: string) => {
    if (!activeTree || !currentUser) return;
    await createNodesArchive(
      nodes,
      activeTree.tree,
      activeTree.templates,
      baseName,
      (relativePath: string) => fetchFileAsBuffer(currentUser!.id, relativePath),
      getShortcutHintsForTree(currentUser.nodeShortcuts, activeTree.id)
    );
  };

  const exportNodesAsHtml = async (elementId: string, nodes: TreeNode[], title: string) => {
    if (!activeTree || !currentUser) return;

    toast({ title: "Generating HTML...", description: "This may take a moment." });

    let cssText = '';
    try {
      const styleLinks = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
        .map(link => (link as HTMLLinkElement).href)
        .filter(href => {
          try {
            const url = new URL(href, window.location.href);
            return url.origin === window.location.origin;
          } catch {
            return false;
          }
        });
      const cssTexts = await Promise.all(
        styleLinks.map(async (href) => {
          try {
            const res = await fetch(href);
            if (!res.ok) {
              console.warn(`HTML Export: Failed to fetch stylesheet ${href} (Status: ${res.status}).`);
              return '';
            }
            const contentType = res.headers.get("content-type") || '';
            if (!contentType.includes("css")) {
              console.warn(`HTML Export: Stylesheet ${href} returned non-CSS content. Skipping.`);
              return '';
            }
            return await res.text();
          } catch (err) {
            console.warn(`HTML Export: Network error fetching stylesheet ${href}`, err);
            return '';
          }
        })
      );
      cssText = cssTexts.filter(Boolean).join('\n');
    } catch (err) {
      console.warn("HTML Export: Error retrieving document stylesheets", err);
    }

    const imagePromises: Promise<{ path: string; dataUri: string }>[] = [];
    const attachmentsMap = new Map<string, string>();

    const traverseTree = (nodes: TreeNode[], cb: (node: TreeNode) => void) => {
      for (const node of nodes) {
        cb(node);
        if (node.children && node.children.length > 0) {
          traverseTree(node.children, cb);
        }
      }
    };

    traverseTree(nodes, (node) => {
      const template = getTemplateById(node.templateId);
      if (!template) return;
      for (const field of template.fields) {
        const value = (node.data || {})[field.id];
        if (!value) continue;

        const processItem = (fileOrPath: string | AttachmentInfo) => {
          const serverPath = typeof fileOrPath === 'string' ? fileOrPath : fileOrPath.path;
          if (typeof serverPath === 'string' && serverPath.startsWith('/attachments/')) {
            const uniqueName = path.basename(serverPath);
            const originalFileName = typeof fileOrPath === "object" ? fileOrPath.name : extractOriginalName(uniqueName);

            attachmentsMap.set(serverPath, originalFileName);
            const promise = fetch(serverPath)
              .then((res) => res.blob())
              .then(blobToDataURI)
              .then((dataUri) => ({ path: serverPath, dataUri }));
            imagePromises.push(promise);
          }
        };

        if (field.type === "picture" || field.type === "attachment") {
          (Array.isArray(value) ? value : [value]).forEach(processItem);
        }
      }
    });

    const imageResults = await Promise.all(imagePromises);
    const imageMap = new Map(imageResults.map((r) => [r.path, r.dataUri]));

    const staticHtml = ReactDOMServer.renderToStaticMarkup(
      <HtmlExportView
        nodes={nodes}
        title={title}
        getTemplateById={getTemplateById}
        imageMap={imageMap}
        attachmentsMap={attachmentsMap}
        currentUser={currentUser}
      />
    );

    const fullHtml = `
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <title>${title}</title>
          <style>${cssText}</style>
          <style>
            body { padding: 2rem; font-family: sans-serif; }
            .tree-node-card-wrapper { margin-bottom: 8px; }
            .tree-node-card { border: 1px solid #e5e7eb; border-radius: 0 0 0.5rem 0.5rem; border-top: none; }
            .tree-node-details[open] .tree-node-summary { border-bottom: 1px solid #e5e7eb; border-radius: 0.5rem 0.5rem 0 0; }
            .tree-node-summary { 
              padding: 12px; 
              cursor: pointer; 
              background: #f9fafb; 
              border: 1px solid #e5e7eb; 
              border-radius: 0.5rem;
              list-style: none; /* Hide default arrow */
              display: flex;
              align-items: center;
            }
            .tree-node-summary::-webkit-details-marker { display: none; } /* Safari */
            .tree-node-summary h3::before {
              content: '▶';
              display: inline-block;
              margin-right: 8px;
              transition: transform 0.2s;
              font-size: 0.8rem;
              color: #6b7280;
            }
            .tree-node-details[open] .tree-node-summary h3::before {
              transform: rotate(90deg);
            }
            .tree-node-header { padding: 12px; display: flex; align-items: center; gap: 8px; border-radius: 0.5rem; background: #f9fafb; border: 1px solid #e5e7eb; }
            .tree-node-content { padding: 12px; }
            .children-container { margin-top: 12px; }
            .attachment-link { display: block; margin-top: 4px; color: #3b82f6; text-decoration: none; }
            img { max-width: 100%; height: auto; border-radius: 0.375rem; margin-top: 4px; }
            table { border-collapse: collapse; width: 100%; margin-top: 8px; }
            th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
            th { background-color: #f2f2f2; }
          </style>
        </head>
        <body class="font-body antialiased">
          ${staticHtml}
        </body>
      </html>
    `;

    const blob = new Blob([fullHtml], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${title.replace(/\s/g, "_")}.html`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const updateActiveTree = (updater: (draft: TreeFile) => void) => {
    performAction(draft => {
      const treeIndex = draft.findIndex(t => t.id === activeTreeId);
      if (treeIndex !== -1) {
        draft[treeIndex] = produce(draft[treeIndex], updater);
      }
    });
  };

  const { setDialogState } = useUIContext();

  const selectAndCenterNode = useCallback((params: { nodeId?: string, instanceId?: string, ancestorInstanceIds?: string[] }) => {
    const { nodeId, instanceId: providedInstanceId, ancestorInstanceIds: providedAncestors } = params;

    let targetInstanceId = providedInstanceId;
    let ancestorsToExpand = providedAncestors || [];

    if (!targetInstanceId && nodeId) {
      const nodeInfo = findNodeAndParent(nodeId);
      if (nodeInfo) {
        const primaryParentId = nodeInfo.node.parentIds[0] || 'root';
        targetInstanceId = `${nodeInfo.node.id}_${primaryParentId}`;

        // If no ancestors provided, we calculate them using the primary path logic from expandToNode
        if (ancestorsToExpand.length === 0) {
          let currentId: string | null = nodeId;
          while (currentId) {
            const currentInfo = findNodeAndParent(currentId, activeTree?.tree);
            if (!currentInfo) break;
            const parent = currentInfo.parent;
            if (parent) {
              const grandParentInfo = findNodeAndParent(parent.id, activeTree?.tree);
              const grandParentId = grandParentInfo?.parent?.id || 'root';
              ancestorsToExpand.unshift(`${parent.id}_${grandParentId}`);
              currentId = parent.id;
            } else {
              currentId = null;
            }
          }
        }
      } else {
        toast({
          variant: 'destructive',
          title: 'Node not found',
          description: 'The target node could not be found in the current tree view.'
        });
        return;
      }
    }

    if (!targetInstanceId) return;

    // 1. Expand
    if (ancestorsToExpand.length > 0) {
      setExpandedNodeIds((currentIds: WritableDraft<string[]>) => {
        const idSet = new Set(currentIds);
        ancestorsToExpand.forEach(id => idSet.add(id));
        return Array.from(idSet);
      }, false);
    }

    // 2. Select
    setSelectedNodeIds([targetInstanceId]);
    setLastSelectedNodeId(targetInstanceId);

    // 3. Clear UI obstructions
    setDialogState({
      isExplorerOpen: false,
      openNodeEditInstanceIds: [],
      isAddChildOpen: false,
      isAddSiblingOpen: false,
      isAddNodeOpen: false,
      isCommitOpen: false,
      isHistoryOpen: false,
    });

    // 4. Scroll
    requestAnimationFrame(() => {
      const element = document.getElementById(`node-card-${targetInstanceId}`);
      if (element) {
        element.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else {
        setTimeout(() => {
          document.getElementById(`node-card-${targetInstanceId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 100);
      }
    });
  }, [activeTree, findNodeAndParent, setExpandedNodeIds, setSelectedNodeIds, setLastSelectedNodeId, setDialogState, toast]);

  const getNodeInstancePaths = useCallback(
    (nodeId: string) => {
      if (!activeTree) return [];
      const results: { name: string, displayName: string, id: string, instanceId: string, ancestorInstanceIds: string[] }[][] = [];
      const { templates } = activeTree;
      const dateFormat = currentUser?.dateFormat;

      const findPaths = (nodes: TreeNode[], currentPath: { name: string, displayName: string, id: string, instanceId: string, ancestorInstanceIds: string[] }[], nodeChain: TreeNode[], parentId: string | null) => {
        for (const node of nodes) {
          const instanceId = `${node.id}_${parentId || 'root'}`;
          const ancestors = currentPath.map(p => p.instanceId);
          const segment = { name: node.name, displayName: node.name, id: node.id, instanceId, ancestorInstanceIds: ancestors };
          const newPath = [...currentPath, segment];
          const newChain = [...nodeChain, node];

          if (node.id === nodeId) {
            results.push(newChain.map((n, i) => ({
              ...newPath[i],
              displayName: resolveNodeDisplayName(n, getTemplateById(n.templateId), templates, newChain.slice(0, i), dateFormat),
            })));
          }
          if (node.children) {
            findPaths(node.children, newPath, newChain, node.id);
          }
        }
      };

      findPaths(activeTree.tree, [], [], null);
      return results;
    },
    [activeTree, getTemplateById, currentUser]
  );

  return {
    allTrees: visibleTrees,
    setAllTrees,
    activeTree,
    activeTreeId,
    isTreeDataLoading,
    conflictState,
    setActiveTreeId,
    createNewTree,
    deleteTree,
    duplicateTree,
    updateTreeOrder,
    shareTree,
    revokeShare,
    setTreePublicStatus: async (treeId: string, isPublic: boolean) => {
      if (!currentUser) return undefined;
      const publicId = await setTreePublicStatusInDb(treeId, isPublic);
      performAction(draft => { const tree = draft.find(t => t.id === treeId); if (tree) { tree.isPublic = isPublic; if (publicId) tree.publicId = publicId; } });
      toast({ title: `Tree is now ${isPublic ? 'Public' : 'Private'}` });
      return publicId;
    },
    listExamples: () => listExamplesFromDataService(),
    loadExample: async (fileName: string) => {
      const exampleData = await loadExampleFromFile(fileName);
      if (exampleData) {
        const newTreeId = await importTreeFromJson(exampleData, undefined, true);
        if (newTreeId) {
          toast({ title: "Example Loaded", description: `The "${(exampleData as any).title}" example has been loaded as a new root.` });
          router.push("/");
          return newTreeId;
        }
      }
      toast({ variant: "destructive", title: "Failed to load example", description: `Could not load the example data from ${fileName}.` });
      return null;
    },
    importTreeArchive: async (file: File) => {
      if (!currentUser) throw new Error("You must be logged in to import an archive.");
      const { treeFile, files: fileBlobs } = await readArchive(file);
      const uploadPromises = Object.entries(fileBlobs).map(async ([relativePath, blob]) => {
        try {
          const dataUri = await blobToDataURI(blob);
          const uniqueName = path.basename(relativePath);
          const humanName = extractOriginalName(uniqueName);

          await uploadAttachmentToServer(currentUser!.id, uniqueName, dataUri, humanName);
        } catch (error) {
          console.error(`Failed to upload file ${relativePath} from archive`, error);
        }
      });
      await Promise.all(uploadPromises);
      await importTreeFromJson(treeFile, undefined, true);
    },
    importTreeFromJson,
    reloadAllTrees,
    reloadActiveTree,
    setTreeTitle,
    setTemplates,
    importTemplates,
    expandedNodeIds: activeTree?.expandedNodeIds ?? [],
    setExpandedNodeIds,
    expandAllFromNode,
    expandToNode,
    collapseAllFromNode,
    addRootNode,
    addChildNode,
    addSiblingNode,
    updateNode,
    updateNodeNamesForTemplate,
    changeNodeTemplate,
    changeMultipleNodesTemplate,
    deleteNode,
    deleteNodes,
    pasteNodes,
    moveNodes,
    moveNodeOrder,
    pasteNodesAsClones,
    undoLastAction,
    canUndo,
    redoLastAction,
    canRedo,
    undoActionDescription,
    redoActionDescription,
    getSiblingOrderRange,
    findNodeAndParent,
    findNodeAndContextualParent,
    uploadAttachment: (relativePath: string, dataUri: string, fileName: string) => {
      if (!currentUser) throw new Error("User not authenticated for upload");
      return uploadAttachmentToServer(currentUser.id, relativePath, dataUri, fileName);
    },
    commitToRepo,
    fetchRepoHistory,
    syncFromRepo,
    restoreToCommit,
    resolveConflict,
    analyzeStorage: (treeId?: string, isGlobal: boolean = false) => getStorageInfo(treeId, isGlobal),
    purgeStorage: (treeId?: string, isGlobal: boolean = false) => purgeUnusedFiles(treeId, isGlobal),
    toggleStarredForSelectedNodes,
    batchUpdateNodeData,
    clipboard,
    setClipboard,
    selectedNodeIds,
    setSelectedNodeIds,
    lastSelectedNodeId,
    setLastSelectedNodeId,
    isSelectionModeActive,
    setIsSelectionModeActive,
    linkTreeToRepo,
    unlinkTreeFromRepo,
    createAndLinkTreeToRepo,
    updateActiveTree,
    selectAndCenterNode,
    getNodeInstancePaths,
    lastDrilledNodeId: activeTree?.lastDrilledNodeId ?? null,
    setLastDrilledNodeId,
    // Properties that were missing from TreeContextType
    templates: activeTree?.templates ?? [],
    tree: activeTree?.tree ?? [],
    treeTitle: activeTree?.title ?? "",
    getTemplateById,
    findNodesByQuery,
    exportNodesAsJson,
    copyNodesAsJson,
    exportNodesAsArchive,
    exportNodesAsHtml,
    // Team methods
    userTeams,
    loadTeams,
    createTeam,
    updateTeamMembers,
    assignTeamLeaders,
    deleteTeam,
    renameTeam,
    shareTreeWithTeam,
    revokeShareFromTeam,
  };
}

// Dummy blobToDataURI helper if not already available
const blobToDataURI = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      if (e.target && typeof e.target.result === 'string') resolve(e.target.result);
      else reject(new Error("Failed to read blob as Data URI"));
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });

/* -------------------------------- Provider --------------------------------- */

interface TreeProviderProps {
  children: React.ReactNode;
  initialTree?: TreeFile;
}

export function TreeProvider({ children, initialTree }: TreeProviderProps) {
  const treeRootsHook = useTreeRoots({ initialTree });

  return <TreeContext.Provider value={treeRootsHook}>{children}</TreeContext.Provider>;
}
