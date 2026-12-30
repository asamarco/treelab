
/**
 * @fileoverview
 * Renders a floating action bar at the bottom of the screen when multiple
 * nodes are selected, providing bulk actions like copy, cut, and delete.
 * It also handles selection-related keyboard shortcuts.
 * Optimized for mobile screens with a stacking layout.
 */
"use client";

import { validateMoveTargets, getMoveTargetErrorMessage, findCloneParentConflict } from '@/lib/tree-draft-utils';
import { useTreeContext } from "@/contexts/tree-context";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
    Copy, Scissors, Trash2, ChevronsUpDown, ChevronsDownUp, X, Download,
    FileJson, ClipboardCopy, FileCode, Archive, ChevronDown, Eye, RefreshCcw,
    ClipboardPlus,
    Pencil,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { TreeNode } from "@/lib/types";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useUIContext } from "@/contexts/ui-context";
import { useAuthContext } from "@/contexts/auth-context";
import { useEffect, useCallback, useRef, useMemo } from "react";
import { HtmlExportView } from "./html-export-view";
import { useIsMobile } from "@/hooks/use-mobile";

export function TreeSelectionBar() {
    const {
        selectedNodeIds,
        setSelectedNodeIds,
        lastSelectedNodeId,
        setLastSelectedNodeId,
        isSelectionModeActive,
        setIsSelectionModeActive,
        tree,
        findNodeAndParent,
        setClipboard,
        deleteNodes,
        exportNodesAsArchive,
        exportNodesAsHtml,
        exportNodesAsJson,
        copyNodesAsJson,
        getTemplateById,
        clipboard,
        pasteNodes,
        moveNodes,
        pasteNodesAsClones,
        expandAllFromNode,
        collapseAllFromNode,
        toggleStarredForSelectedNodes,
        batchUpdateNodeData,
        linkTreeToRepo,
    } = useTreeContext();
    const { dialogState, setDialogState, isAnyModalOpen } = useUIContext();
    const { currentUser } = useAuthContext();
    const { toast } = useToast();
    const isMobile = useIsMobile();

    const areAllSameTemplate = useMemo(() => {
        if (selectedNodeIds.length === 0) return false;
        if (selectedNodeIds.length === 1) return true;
        const firstNodeId = selectedNodeIds[0].split('_')[0];
        const firstNodeInfo = findNodeAndParent(firstNodeId);
        if (!firstNodeInfo) return false;
        const firstTemplateId = firstNodeInfo.node.templateId;
        return selectedNodeIds.every(id => {
            const nodeInfo = findNodeAndParent(id.split('_')[0]);
            return nodeInfo?.node.templateId === firstTemplateId;
        });
    }, [selectedNodeIds, findNodeAndParent]);

    const getSelectedTopLevelNodes = useCallback((): { node: TreeNode, parentId: string | null }[] => {
        const topLevelInstanceIds = new Set(selectedNodeIds);

        for (const instanceId of selectedNodeIds) {
            const [nodeId] = instanceId.split('_');
            const nodeInfo = findNodeAndParent(nodeId, tree);

            if (nodeInfo?.parent) {
                const parentIsSelected = selectedNodeIds.some(id => id.startsWith(`${nodeInfo.parent?.id}_`));
                if (parentIsSelected) {
                    topLevelInstanceIds.delete(instanceId);
                }
            }
        }

        return Array.from(topLevelInstanceIds).map(instanceId => {
            const [nodeId, parentId] = instanceId.split('_');
            const nodeInfo = findNodeAndParent(nodeId, tree);
            return { node: nodeInfo!.node, parentId: parentId === 'root' ? null : parentId };
        }).filter(item => !!item.node);
    }, [selectedNodeIds, findNodeAndParent, tree]);

    const handleCopySelection = useCallback(() => {
        const visuallyOrderedInstances: { instanceId: string; node: TreeNode }[] = [];
        const traverse = (nodes: TreeNode[], parentId: string | null) => {
            nodes.forEach(node => {
                const instanceId = `${node.id}_${parentId || 'root'}`;
                visuallyOrderedInstances.push({ instanceId, node });
                if (node.children) traverse(node.children, node.id);
            });
        };
        traverse(tree, null);

        const orderedSelectedInstanceIds = visuallyOrderedInstances
            .map(i => i.instanceId)
            .filter(id => selectedNodeIds.includes(id));

        const topLevelInstanceIds = new Set(orderedSelectedInstanceIds);
        for (const instanceId of orderedSelectedInstanceIds) {
            // Use the contextual parent from the instanceId itself, not
            // findNodeAndParent (which may return a different parent for clones).
            const contextualParentId = instanceId.split('_').slice(1).join('_');
            if (contextualParentId && contextualParentId !== 'root') {
                const parentIsSelected = selectedNodeIds.some(id => id.startsWith(`${contextualParentId}_`));
                if (parentIsSelected) {
                    topLevelInstanceIds.delete(instanceId);
                }
            }
        }

        const fullNodesToCopy = Array.from(topLevelInstanceIds)
            .map(instanceId => findNodeAndParent(instanceId.split('_')[0])?.node)
            .filter((n): n is TreeNode => !!n);

        if (fullNodesToCopy.length > 0) {
            const uniqueNodeCount = new Set(fullNodesToCopy.map(n => n.id)).size;
            setClipboard({ nodes: fullNodesToCopy, operation: 'copy' });
            toast({
                title: 'Copied',
                description: `${uniqueNodeCount} node(s) and their children copied to clipboard.`
            });
        }
    }, [selectedNodeIds, tree, findNodeAndParent, setClipboard, toast]);

    const handleCutSelection = useCallback(() => {
        const instancesToCut = selectedNodeIds.map(instanceId => {
            const [nodeId, parentIdStr] = instanceId.split('_');
            const parentId = parentIdStr === 'root' ? null : parentIdStr;
            const node = findNodeAndParent(nodeId)?.node;
            if (!node) return null;
            return { ...node, parentIds: [parentId!] };
        }).filter((n): n is TreeNode => !!n);

        if (instancesToCut.length > 0) {
            setClipboard({ nodes: instancesToCut, operation: 'cut' });
            toast({ title: 'Cut', description: `${instancesToCut.length} node instance(s) cut to clipboard.` });
        }
    }, [selectedNodeIds, findNodeAndParent, setClipboard, toast]);

    const handlePreviewSelection = useCallback(() => {
        const topLevelIds = getSelectedTopLevelNodes().map(n => n.node.id);
        if (topLevelIds.length > 0) {
            setDialogState({ isExplorerOpen: true, nodeIdsForExplorer: topLevelIds });
        } else {
            toast({ variant: 'destructive', title: 'Preview Error', description: 'Could not find any top-level nodes in your selection to view.' });
        }
    }, [getSelectedTopLevelNodes, setDialogState, toast]);

    const handleEditSelection = useCallback(() => {
        if (selectedNodeIds.length === 1) {
            const instanceId = selectedNodeIds[0];
            const currentIds = dialogState.openNodeEditInstanceIds || [];
            if (!currentIds.includes(instanceId)) {
                setDialogState({
                    openNodeEditInstanceIds: [...currentIds, instanceId],
                    isMultiNodeEditOpen: false
                });
            }
            setSelectedNodeIds([]);
        } else if (selectedNodeIds.length > 1) {
            setDialogState({ isMultiNodeEditOpen: true });
        }
    }, [selectedNodeIds, dialogState.openNodeEditInstanceIds, setDialogState, setSelectedNodeIds]);

    const handleExpandAllSelection = useCallback(() => {
        const nodesToExpand = selectedNodeIds.map(instanceId => {
            const [nodeId, parentId] = instanceId.split('_');
            return { nodeId, parentId: parentId === 'root' ? null : parentId };
        });
        if (nodesToExpand.length > 0) {
            expandAllFromNode(nodesToExpand);
        }
    }, [selectedNodeIds, expandAllFromNode]);

    const handleCollapseAllSelection = useCallback(() => {
        const nodesToCollapse = selectedNodeIds.map(instanceId => {
            const [nodeId, parentId] = instanceId.split('_');
            return { nodeId, parentId: parentId === 'root' ? null : parentId };
        });
        if (nodesToCollapse.length > 0) {
            collapseAllFromNode(nodesToCollapse);
        }
    }, [selectedNodeIds, collapseAllFromNode]);

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            const activeElement = document.activeElement as HTMLElement;
            if (activeElement && (
                activeElement.tagName === 'INPUT' ||
                activeElement.tagName === 'TEXTAREA' ||
                activeElement.tagName === 'SELECT' ||
                activeElement.isContentEditable ||
                activeElement.closest('form') ||
                activeElement.closest('[role="dialog"]') ||
                activeElement.closest('.jexcel') ||
                activeElement.closest('.jspreadsheet') ||
                activeElement.closest('.ds-grid-container') ||
                activeElement.closest('.dsg-container') ||
                activeElement.classList.contains('jexcel_textarea')
            )) {
                return;
            }
            // If the user has text selected, let the browser handle Ctrl+C natively
            // instead of hijacking it for node-copy.
            const selection = window.getSelection();
            if (event.key === 'c' && (event.ctrlKey || event.metaKey) && selection && selection.toString().length > 0) {
                return;
            }

            if (isAnyModalOpen) {
                return;
            }

            if (event.key === '*') {
                if (selectedNodeIds.length === 0) return;
                event.preventDefault();
                toggleStarredForSelectedNodes();
                return;
            }

            if (event.ctrlKey || event.metaKey) {
                if (event.key === 'c') {
                    if (selectedNodeIds.length === 0) return;
                    event.preventDefault();
                    handleCopySelection();
                } else if (event.key === 'x') {
                    if (selectedNodeIds.length === 0) return;
                    event.preventDefault();
                    handleCutSelection();
                } else if (event.key === 'v') {
                    event.preventDefault();
                    if (selectedNodeIds.length !== 1 || !clipboard.nodes) return;

                    const targetInstanceId = selectedNodeIds[0];
                    const [targetNodeId, contextualParentId] = targetInstanceId.split('_');

                    if (event.altKey) {
                        if (clipboard.operation === 'cut') return;
                        const nodeIdsToClone = clipboard.nodes.map(n => n.id);
                        const conflictingNode = findCloneParentConflict(nodeIdsToClone, targetNodeId, tree || []);
                        if (conflictingNode) {
                            toast({
                                title: 'Cannot paste as clone here',
                                description: `"${conflictingNode.name}" is already a child of this node. Cloning under the same parent is not allowed.`,
                            });
                            return;
                        }
                        const cloneValidation = validateMoveTargets(
                            nodeIdsToClone.map(id => ({
                                nodeId: id,
                                targetNodeId,
                                position: 'child' as const,
                                targetContextualParentId: contextualParentId === 'root' ? null : contextualParentId,
                            })),
                            tree || [],
                            { checkTargetInSelection: false }
                        );
                        if (!cloneValidation.ok) {
                            toast({
                                variant: 'destructive',
                                title: 'Cannot paste here',
                                description: getMoveTargetErrorMessage(cloneValidation.code),
                            });
                            return;
                        }
                        pasteNodesAsClones(targetNodeId, 'child', nodeIdsToClone, contextualParentId === 'root' ? null : contextualParentId).then(() => {
                            toast({ title: `Cloned ${clipboard.nodes?.length} node(s)`, description: `Pasted as clones.` });
                            setClipboard({ nodes: null, operation: null });
                            setSelectedNodeIds([]);
                        });
                    } else {
                        if (clipboard.operation === 'cut') {
                            const moves = clipboard.nodes.map(sourceNode => ({
                                nodeId: sourceNode.id,
                                targetNodeId: targetNodeId,
                                position: 'child' as 'child' | 'sibling',
                                sourceContextualParentId: sourceNode.parentIds[0] ?? null,
                                targetContextualParentId: contextualParentId === 'root' ? null : contextualParentId,
                                isCutOperation: true,
                            }));
                            const validation = validateMoveTargets(moves, tree || [], { checkTargetInSelection: true });
                            if (!validation.ok) {
                                toast({
                                    variant: 'destructive',
                                    title: 'Cannot move here',
                                    description: getMoveTargetErrorMessage(validation.code),
                                });
                                return;
                            }
                            moveNodes(moves).then(() => {
                                setClipboard({ nodes: null, operation: null });
                                setSelectedNodeIds([]);
                            });
                        } else {
                            pasteNodes(targetNodeId, 'child', contextualParentId === 'root' ? null : contextualParentId);
                            setClipboard({ nodes: null, operation: null });
                            setSelectedNodeIds([]);
                        }
                    }
                }
            } else if (event.key === 'Delete' || event.key === 'Backspace') {
                if (selectedNodeIds.length === 0) return;
                event.preventDefault();
                setDialogState({ isDeleteNodesConfirmOpen: true });

            } else if ((event.key === 't' || event.key === 'T') && !event.ctrlKey && !event.metaKey && !event.altKey) {
                if (selectedNodeIds.length === 0) return;
                event.preventDefault();
                setDialogState({ isChangeTemplateMultipleOpen: true });
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [selectedNodeIds, clipboard, handleCopySelection, handleCutSelection, pasteNodes, moveNodes, pasteNodesAsClones, setClipboard, setSelectedNodeIds, toast, handlePreviewSelection, setDialogState, handleExpandAllSelection, handleCollapseAllSelection, toggleStarredForSelectedNodes, isAnyModalOpen]);

    if (selectedNodeIds.length === 0) {
        return null;
    }

    const isPlural = selectedNodeIds.length > 1;

    // Hide UI for single node selection, but keep component mounted for shortcuts
    // Show only if selection mode was explicitly triggered (e.g. via long-press)
    if (selectedNodeIds.length === 1 && !isSelectionModeActive && !isMobile) {
        return <></>;
    }

    const handleDeleteSelection = () => {
        deleteNodes(selectedNodeIds);
        toast({ title: 'Deleted', description: `${selectedNodeIds.length} node instance(s) deleted.` });
    };

    const handlePublicExportClick = () => {
        if (!currentUser) {
            toast({
                variant: 'destructive',
                title: 'Feature Disabled',
                description: 'This export option is not available on public pages.',
            });
        }
    };

    const handleExport = (format: 'json' | 'archive' | 'html' | 'copy-json') => {
        if (!currentUser) {
            handlePublicExportClick();
            return;
        }

        const nodes = getSelectedTopLevelNodes().map(item => item.node);
        if (nodes.length === 0) {
            toast({ variant: 'destructive', title: 'Export Error', description: 'Could not find any top-level nodes in your selection to export.' });
            return;
        }

        const exportName = `${nodes.length}-nodes-export`;
        const exportTitle = `${nodes.length} Selected Nodes`;
        const exportId = 'export-container-selection';

        switch (format) {
            case 'json':
                exportNodesAsJson(nodes, exportName);
                break;
            case 'copy-json':
                copyNodesAsJson(nodes, exportName);
                break;
            case 'archive':
                exportNodesAsArchive(nodes, exportName);
                break;
            case 'html':
                setDialogState({ exportNodes: nodes, exportTitle, exportElementId: exportId });
                setTimeout(() => {
                    exportNodesAsHtml(exportId, nodes, exportTitle);
                    setDialogState({ exportNodes: undefined });
                }, 100);
                break;
        }
    };

    return (
        <Card className="fixed bottom-4 left-1/2 -translate-x-1/2 w-auto max-w-[95vw] sm:max-w-lg z-20 shadow-lg animate-in slide-in-from-bottom-2 read-only-control overflow-hidden">
            <CardContent className="p-2">
                <div className="flex flex-col sm:flex-row items-center gap-2 sm:gap-4">
                    <p className="text-xs sm:text-sm font-medium whitespace-nowrap">
                        {selectedNodeIds.length} {isPlural ? 'nodes' : 'node'} selected
                    </p>
                    <div className="flex-grow border-t sm:border-t-0 sm:border-l w-full sm:w-auto pt-2 sm:pt-0 sm:pl-2 flex items-center justify-center sm:justify-start gap-1">
                        <TooltipProvider>
                            <Tooltip>
                                <TooltipTrigger asChild><Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Preview Selection" onClick={handlePreviewSelection}><Eye className="h-4 w-4" /></Button></TooltipTrigger>
                                <TooltipContent><p>Preview Selection (v)</p></TooltipContent>
                            </Tooltip>
                            <Tooltip>
                                <TooltipTrigger asChild><Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Change Template" onClick={() => setDialogState({ isChangeTemplateMultipleOpen: true })}><RefreshCcw className="h-4 w-4" /></Button></TooltipTrigger>
                                <TooltipContent><p>Change Template (t)</p></TooltipContent>
                            </Tooltip>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Edit Selection" onClick={handleEditSelection} disabled={!areAllSameTemplate}>
                                        <Pencil className="h-4 w-4" />
                                    </Button>
                                </TooltipTrigger>
                                <TooltipContent><p>Edit Selection</p></TooltipContent>
                            </Tooltip>
                            <Tooltip>
                                <TooltipTrigger asChild><Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Copy" onClick={handleCopySelection}><Copy className="h-4 w-4" /></Button></TooltipTrigger>
                                <TooltipContent><p>Copy (Ctrl+C)</p></TooltipContent>
                            </Tooltip>
                            <Tooltip>
                                <TooltipTrigger asChild><Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Cut" onClick={handleCutSelection}><Scissors className="h-4 w-4" /></Button></TooltipTrigger>
                                <TooltipContent><p>Cut (Ctrl+X)</p></TooltipContent>
                            </Tooltip>
                            <Tooltip>
                                <TooltipTrigger asChild><Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Expand All" onClick={handleExpandAllSelection}><ChevronsUpDown className="h-4 w-4" /></Button></TooltipTrigger>
                                <TooltipContent><p>Expand All</p></TooltipContent>
                            </Tooltip>
                            <Tooltip>
                                <TooltipTrigger asChild><Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Collapse All" onClick={handleCollapseAllSelection}><ChevronsDownUp className="h-4 w-4" /></Button></TooltipTrigger>
                                <TooltipContent><p>Collapse All</p></TooltipContent>
                            </Tooltip>
                            <DropdownMenu>
                                <Tooltip>
                                    <TooltipTrigger asChild>
                                        <DropdownMenuTrigger asChild>
                                            <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Export Selection"><Download className="h-4 w-4" /></Button>
                                        </DropdownMenuTrigger>
                                    </TooltipTrigger>
                                    <TooltipContent><p>Export Selection</p></TooltipContent>
                                </Tooltip>
                                <DropdownMenuContent>
                                    <DropdownMenuItem onSelect={() => handleExport('json')}><FileJson className="mr-2 h-4 w-4" />JSON</DropdownMenuItem>
                                    <DropdownMenuItem onSelect={() => handleExport('copy-json')}><ClipboardCopy className="mr-2 h-4 w-4" />Copy for LLM</DropdownMenuItem>
                                    <DropdownMenuItem onSelect={() => handleExport('html')} disabled={!currentUser}><FileCode className="mr-2 h-4 w-4" />HTML</DropdownMenuItem>
                                    <DropdownMenuItem onSelect={() => handleExport('archive')} disabled={!currentUser}><Archive className="mr-2 h-4 w-4" />Archive (.zip)</DropdownMenuItem>
                                </DropdownMenuContent>
                            </DropdownMenu>

                            <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8 text-destructive hover:text-destructive"
                                aria-label="Delete Nodes"
                                onClick={() => setDialogState({ isDeleteNodesConfirmOpen: true })}
                            >
                                <Trash2 className="h-4 w-4" />
                            </Button>
                        </TooltipProvider>
                        <TooltipProvider>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Clear selection" onClick={() => setSelectedNodeIds([])}>
                                        <X className="h-4 w-4" />
                                    </Button>
                                </TooltipTrigger>
                                <TooltipContent>
                                    <p>Clear selection</p>
                                </TooltipContent>
                            </Tooltip>
                        </TooltipProvider>
                    </div>
                </div>
            </CardContent>
        </Card>
    );
}
