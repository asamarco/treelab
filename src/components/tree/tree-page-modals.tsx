/**
 * @fileoverview
 * This component manages all the dialogs (modals) for the main tree page.
 * This keeps the modal logic separate from the main page layout.
 */
"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useRouter } from 'next/navigation';
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogDescription,
    DialogFooter,
    DialogClose,
} from "@/components/ui/dialog";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    SelectGroup,
    SelectLabel,
    SelectSeparator,
} from "../ui/select";
import { Label } from "../ui/label";
import { Button } from "../ui/button";
import { NodeForm } from "@/components/tree/node-form";
import { useAuthContext } from "@/contexts/auth-context";
import { useTreeContext } from "@/contexts/tree-context";
import { useToast } from "@/hooks/use-toast";
import { Template, TreeFile, GitCommit, TreeNode } from "@/lib/types";
import { Github, Loader2, Eye, AlertTriangle, RefreshCcw, ArrowLeft, ArrowRight, ArrowUp, Printer, Download, FileJson, ClipboardCopy, FileCode, FileText, Archive, ChevronDown, ChevronRight, CornerDownRight, ListPlus, Maximize2, Minimize2 } from "lucide-react";
import { formatDistanceToNow, parseISO } from 'date-fns';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "../ui/alert-dialog";
import { HtmlExportView } from "./html-export-view";
import { TreeView } from "./tree-view";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { useUIContext } from "@/contexts/ui-context";
// import { PdfExportDialog } from "./pdf-export-dialog";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuPortal, DropdownMenuSubContent } from "../ui/dropdown-menu";
import { Icon } from "../icon";
import { icons } from "lucide-react";
import { Separator } from "../ui/separator";
import { Slider } from "../ui/slider";
import { computeExpandedIds } from "@/lib/tree-expansion";
import { resolveNodeDisplayName } from "@/lib/template-text";


interface TreePageModalsProps {
    activeTree: TreeFile;
    templates: Template[];
    getTemplateById: (id: string) => Template | undefined;
    onSaveNewRootNode: (newNode: any) => void;
    conflictState: { localTree: TreeFile, serverTree: TreeFile } | null;
    onConflictResolve: (resolution: 'local' | 'server') => Promise<void>;
    syncFromRepo: (treeFile: TreeFile, token: string) => Promise<{ success: boolean; message: string; }>;
    filteredTree?: TreeNode[];
}

const EXPLORER_FULL_LEVEL = 6;

export function TreePageModals({
    activeTree,
    templates,
    getTemplateById,
    onSaveNewRootNode,
    conflictState,
    onConflictResolve,
    syncFromRepo,
    filteredTree,
}: TreePageModalsProps) {
    const { currentUser } = useAuthContext();
    const router = useRouter();
    const {
        exportNodesAsJson,
        copyNodesAsJson,
        exportNodesAsArchive,
        exportNodesAsHtml,
        commitToRepo,
        fetchRepoHistory,
        restoreToCommit,
        setTreeTitle,
        tree: allNodes,
        findNodeAndParent,
        allTrees,
        setActiveTreeId,
        activeTreeId,
        changeMultipleNodesTemplate,
        selectedNodeIds,
        setSelectedNodeIds,
        deleteNodes,
        batchUpdateNodeData,
    } = useTreeContext();
    const { dialogState, setDialogState } = useUIContext();
    const { toast } = useToast();

    // Add Node Dialog State
    const [selectedTemplateForNewNode, setSelectedTemplateForNewNode] = useState<Template | null>(null);

    // Rename Tree Dialog State
    const [newTitle, setNewTitle] = useState(dialogState.initialTreeTitle || activeTree.title);
    useEffect(() => {
        if (dialogState.isRenameTreeOpen) {
            setNewTitle(dialogState.initialTreeTitle || activeTree.title);
        }
    }, [dialogState.isRenameTreeOpen, dialogState.initialTreeTitle, activeTree.title]);


    // Commit Dialog State
    const [commitMessage, setCommitMessage] = useState("");
    const [isCommitting, setIsCommitting] = useState(false);
    const [isSyncing, setIsSyncing] = useState(false);

    // History Dialog State
    const [history, setHistory] = useState<GitCommit[]>([]);
    const [isHistoryLoading, setIsHistoryLoading] = useState(false);
    const [isRestoring, setIsRestoring] = useState(false);

    // Explorer Dialog State
    const [explorerExpandedNodeIds, setExplorerExpandedNodeIds] = useState<string[]>([]);
    const [explorerLevel, setExplorerLevel] = useState(0);
    const [isExplorerFullscreen, setIsExplorerFullscreen] = useState(false);

    // Change Multiple Templates Dialog State
    const [targetTemplateId, setTargetTemplateId] = useState<string | null>(null);

    const nodesForExplorer = useMemo(() => {
        if (!dialogState.isExplorerOpen || !dialogState.nodeIdsForExplorer) return [];

        const searchTree = filteredTree || allNodes;
        return dialogState.nodeIdsForExplorer.map(id => findNodeAndParent(id, searchTree)?.node).filter((n): n is TreeNode => !!n);

    }, [dialogState.isExplorerOpen, dialogState.nodeIdsForExplorer, allNodes, filteredTree, findNodeAndParent]);

    const commonTemplateForMultiEdit = useMemo(() => {
        if (!dialogState.isMultiNodeEditOpen || selectedNodeIds.length === 0) return null;
        const firstNodeId = selectedNodeIds[0].split('_')[0];
        const firstNode = findNodeAndParent(firstNodeId)?.node;
        if (!firstNode) return null;
        const templateId = firstNode.templateId;
        const allSame = selectedNodeIds.every(id => findNodeAndParent(id.split('_')[0])?.node.templateId === templateId);
        return allSame ? getTemplateById(templateId) : null;
    }, [dialogState.isMultiNodeEditOpen, selectedNodeIds, findNodeAndParent, getTemplateById]);

    const explorerNavigation = useMemo(() => {
        if (nodesForExplorer.length !== 1) {
            return { prev: null, next: null, parent: null };
        }
        const searchTree = filteredTree || allNodes;
        const nodeInfo = findNodeAndParent(nodesForExplorer[0].id, searchTree);
        if (!nodeInfo) {
            return { prev: null, next: null, parent: null };
        }
        const { node, parent } = nodeInfo;
        const siblings = parent ? parent.children : searchTree;

        // Note: This simple index based navigation might not be ideal for cloned nodes with multiple parents
        // but for a straightforward explorer view it's acceptable.
        const currentIndex = siblings.findIndex(s => s.id === node.id);

        const prev = currentIndex > 0 ? siblings[currentIndex - 1] : null;
        const next = currentIndex < siblings.length - 1 ? siblings[currentIndex + 1] : null;

        return { prev, next, parent };
    }, [nodesForExplorer, findNodeAndParent, allNodes, filteredTree]);

    const explorerBreadcrumbs = useMemo(() => {
        if (nodesForExplorer.length !== 1) return [];

        const pathNodes: TreeNode[] = [];
        let currentId = nodesForExplorer[0].id;
        const visited = new Set<string>();
        const searchTree = filteredTree || allNodes;

        while (currentId && !visited.has(currentId)) {
            visited.add(currentId);
            const info = findNodeAndParent(currentId, searchTree);
            if (!info) break;
            pathNodes.unshift(info.node);
            currentId = info.parent?.id || '';
        }

        return pathNodes.map((node, index) => {
            const template = getTemplateById(node.templateId);
            return {
                id: node.id,
                name: resolveNodeDisplayName(node, template, templates, pathNodes.slice(0, index), currentUser?.dateFormat),
                icon: template?.icon,
                color: template?.color
            };
        });
    }, [nodesForExplorer, findNodeAndParent, getTemplateById, filteredTree, allNodes, templates, currentUser?.dateFormat]);

    const explorerDisplayedIdsKey = nodesForExplorer.map(n => n.id).join(',');
    const explorerNodesRef = useRef(nodesForExplorer);
    useEffect(() => {
        explorerNodesRef.current = nodesForExplorer;
    });

    const explorerDefaultDepth = currentUser?.twoPanelExpansionDepth ?? 1;
    useEffect(() => {
        if (!dialogState.isExplorerOpen || explorerNodesRef.current.length === 0) return;
        const items = explorerNodesRef.current.map(node => ({ node, contextualParentId: null }));
        setExplorerExpandedNodeIds(computeExpandedIds(items, explorerDefaultDepth));
        setExplorerLevel(Math.min(explorerDefaultDepth + 1, EXPLORER_FULL_LEVEL));
    }, [dialogState.isExplorerOpen, explorerDisplayedIdsKey, explorerDefaultDepth]);

    const explorerHasChildren = nodesForExplorer.some(node => node.children?.length > 0);

    const applyExplorerLevel = (level: number) => {
        const items = nodesForExplorer.map(node => ({ node, contextualParentId: null }));
        setExplorerExpandedNodeIds(computeExpandedIds(items, level === EXPLORER_FULL_LEVEL ? Infinity : level - 1));
        setExplorerLevel(level);
    };


    const handleFetchHistory = useCallback(async () => {
        if (!activeTree?.gitSync || !currentUser?.gitSettings?.githubPat) return;
        setIsHistoryLoading(true);
        try {
            const historyData = await fetchRepoHistory(activeTree, currentUser.gitSettings.githubPat);
            setHistory(historyData);
        } catch (error) {
            toast({ variant: "destructive", title: "Failed to fetch history", description: (error as Error).message });
            setDialogState({ isHistoryOpen: false });
        } finally {
            setIsHistoryLoading(false);
        }
    }, [activeTree, currentUser?.gitSettings?.githubPat, fetchRepoHistory, setDialogState, toast]);

    useEffect(() => {
        if (dialogState.isHistoryOpen) {
            handleFetchHistory();
        }
    }, [dialogState.isHistoryOpen, handleFetchHistory]);


    // Event Handlers
    const handleTitleSave = (e: React.FormEvent) => {
        e.preventDefault();
        if (newTitle.trim()) {
            setTreeTitle(activeTree.id, newTitle.trim());
            setDialogState({ isRenameTreeOpen: false });
        }
    }

    const handleCommit = async (force: boolean = false) => {
        if (!activeTree?.gitSync || !currentUser?.gitSettings?.githubPat) {
            toast({ variant: "destructive", title: "Cannot Commit", description: "Git integration is not configured correctly." });
            return;
        }
        if (!commitMessage.trim()) {
            toast({ variant: "destructive", title: "Commit Message Required", description: "Please provide a summary of your changes." });
            return;
        }

        setIsCommitting(true);

        // Immediately close the appropriate dialog
        if (force) {
            setDialogState({ isOutOfSyncCommitOpen: false });
        } else {
            setDialogState({ isCommitOpen: false });
        }

        toast({ title: "Committing...", description: `Pushing changes to ${activeTree.gitSync.repoName}` });

        try {
            const result = await commitToRepo(activeTree.id, commitMessage, currentUser.gitSettings.githubPat, force);
            if (result.success) {
                toast({ title: "Commit Successful", description: `Changes pushed to branch '${activeTree.gitSync.branch}'.` });
                setCommitMessage("");
            } else {
                if (result.error === 'out-of-sync') {
                    setDialogState({ isOutOfSyncCommitOpen: true });
                } else {
                    throw new Error(result.error || "An unknown error occurred.");
                }
            }
        } catch (error) {
            const err = error as Error;
            toast({ variant: "destructive", title: "Commit Failed", description: err.message });
        } finally {
            setIsCommitting(false);
        }
    };

    const handleRestoreCommit = async (sha: string) => {
        if (!activeTree || !currentUser?.gitSettings?.githubPat) return;
        setIsRestoring(true);
        toast({ title: "Restoring version..." });
        try {
            await restoreToCommit(activeTree.id, sha, currentUser.gitSettings.githubPat);
            setDialogState({ isHistoryOpen: false });
            toast({ title: "Restore Complete", description: "The tree has been restored to the selected version." });
        } catch (error) {
            toast({ variant: "destructive", title: "Failed to restore version", description: (error as Error).message });
        } finally {
            setIsRestoring(false);
        }
    };

    const handleSyncFromDialog = async () => {
        if (!activeTree || !currentUser?.gitSettings?.githubPat) return;
        setIsSyncing(true);
        setDialogState({ isOutOfSyncCommitOpen: false });
        toast({ title: "Syncing...", description: "Fetching latest version from repository." });
        try {
            const result = await syncFromRepo(activeTree, currentUser.gitSettings.githubPat);
            toast({ title: "Sync Complete", description: result.message });
        } catch (error) {
            toast({ variant: "destructive", title: "Sync Failed", description: (error as Error).message });
        } finally {
            setIsSyncing(false);
        }
    };

    const handleExplorerNavigate = (nodeId: string | undefined) => {
        if (nodeId) {
            setDialogState({ nodeIdsForExplorer: [nodeId] });
        }
    };

    const handleBreadcrumbClick = (id: string) => {
        handleExplorerNavigate(id);
    };

    const handlePrint = () => {
        window.print();
    }

    const handleExport = (format: 'json' | 'archive' | 'html' | 'copy-json') => {
        if (nodesForExplorer.length === 0) {
            toast({ variant: 'destructive', title: 'Export Error', description: 'Could not find any nodes to export.' });
            return;
        }

        const exportName = `${nodesForExplorer.length}-nodes-export`;
        const exportTitle = `${nodesForExplorer.length} Selected Nodes`;
        const exportId = 'export-container-selection';

        switch (format) {
            case 'json':
                exportNodesAsJson(nodesForExplorer, exportName);
                break;
            case 'copy-json':
                copyNodesAsJson(nodesForExplorer, exportName);
                break;
            case 'archive':
                exportNodesAsArchive(nodesForExplorer, exportName);
                break;
            case 'html':
                setDialogState({ exportNodes: nodesForExplorer, exportTitle, exportElementId: exportId });
                setTimeout(() => {
                    exportNodesAsHtml(exportId, nodesForExplorer, exportTitle);
                    setDialogState({ exportNodes: undefined });
                }, 100);
                break;
        }
    };

    const handleChangeMultipleTemplates = () => {
        if (!targetTemplateId) {
            toast({ variant: 'destructive', title: 'No Template Selected' });
            return;
        }
        changeMultipleNodesTemplate(selectedNodeIds, targetTemplateId);
        toast({ title: "Templates Changed", description: `Updated ${selectedNodeIds.length} nodes.` });
        setDialogState({ isChangeTemplateMultipleOpen: false });
        setTargetTemplateId(null);
    };

    const handleMultiNodeSave = (savedNode: TreeNode) => {
        batchUpdateNodeData(selectedNodeIds, savedNode.data);
        setDialogState({ isMultiNodeEditOpen: false });
        toast({
            title: "Nodes Updated",
            description: `${selectedNodeIds.length} nodes have been updated.`
        });
    };

    return (
        <>
            {/* Add Node Dialog */}
            <Dialog
                open={dialogState.isAddNodeOpen || false}
                onOpenChange={(open) => {
                    setDialogState({ isAddNodeOpen: open });
                    if (!open) setSelectedTemplateForNewNode(null);
                }}
            >
                <DialogContent
                    className="max-h-[90vh] flex flex-col max-w-2xl"
                    onInteractOutside={(e) => {
                        const target = e.target as HTMLElement;
                        if (target.closest('.jcontextmenu') || target.closest('.jcolor') || target.closest('.jexcel')) {
                            e.preventDefault();
                        }
                    }}
                >
                    <DialogHeader><DialogTitle>Add New Root Node</DialogTitle></DialogHeader>
                    <div className="flex-1 overflow-y-auto px-1">
                        <div className="space-y-2 pt-4">
                            <Label>Template</Label>
                            <Select
                                value={selectedTemplateForNewNode?.id || ""}
                                onValueChange={(templateId) => {
                                    if (templateId === 'create_new') {
                                        router.push('/templates');
                                        setDialogState({ isAddNodeOpen: false });
                                        return;
                                    }
                                    const newTemplate = getTemplateById(templateId);
                                    setSelectedTemplateForNewNode(newTemplate || null);
                                }}
                            >
                                <SelectTrigger>
                                    <SelectValue placeholder="Select a template">
                                        {selectedTemplateForNewNode ? (
                                            <div className="flex items-center gap-2">
                                                <Icon
                                                    name={(selectedTemplateForNewNode.icon as keyof typeof icons) || "FileText"}
                                                    className="h-4 w-4"
                                                    style={{ color: selectedTemplateForNewNode.color || "hsl(var(--primary))" }}
                                                />
                                                <span>{selectedTemplateForNewNode.name}</span>
                                            </div>
                                        ) : (
                                            "Select a template"
                                        )}
                                    </SelectValue>
                                </SelectTrigger>
                                <SelectContent>
                                    {templates.map((t) => (
                                        <SelectItem key={t.id} value={t.id}>
                                            <div className="flex items-center gap-2">
                                                <Icon
                                                    name={(t.icon as keyof typeof icons) || "FileText"}
                                                    className="h-4 w-4"
                                                    style={{ color: t.color || "hsl(var(--primary))" }}
                                                />
                                                <span>{t.name}</span>
                                            </div>
                                        </SelectItem>
                                    ))}
                                    <Separator className="my-1" />
                                    <SelectItem value="create_new">
                                        <div className="flex items-center gap-2 text-primary">
                                            <ListPlus className="h-4 w-4" />
                                            <span>Create new template...</span>
                                        </div>
                                    </SelectItem>
                                </SelectContent>
                            </Select>
                        </div>

                        {selectedTemplateForNewNode && (
                            <NodeForm
                                template={selectedTemplateForNewNode}
                                onSave={(newNode) => {
                                    onSaveNewRootNode(newNode);
                                    setDialogState({ isAddNodeOpen: false });
                                    setSelectedTemplateForNewNode(null);
                                }}
                                onClose={() => {
                                    setDialogState({ isAddNodeOpen: false });
                                    setSelectedTemplateForNewNode(null);
                                }}
                                contextualParentId={null}
                            />
                        )}
                    </div>
                </DialogContent>
            </Dialog>

            {/* Explorer Dialog */}
            <Dialog open={dialogState.isExplorerOpen || false} onOpenChange={(open) => {
                setDialogState({ isExplorerOpen: open, nodeIdsForExplorer: open ? dialogState.nodeIdsForExplorer : undefined });
                if (!open) setIsExplorerFullscreen(false);
            }}>
                <DialogContent className={`flex flex-col printable-area transition-all duration-200 ${isExplorerFullscreen ? 'max-w-[100vw] max-h-[100vh] w-screen h-screen rounded-none border-0' : 'max-w-[100vw] max-h-[100vh] w-screen h-screen rounded-none border-0 sm:max-w-[90vw] sm:max-h-[80vh] sm:w-full sm:h-full sm:rounded-lg sm:border'}`}>
                    <DialogHeader className="no-print">
                        <DialogTitle className="sr-only">Explorer</DialogTitle>
                    </DialogHeader>
                    <div id="explorer-content" className="flex-1 overflow-y-auto -mx-6 px-6">
                        {explorerBreadcrumbs.length > 0 && (
                            <div className="flex items-center flex-wrap gap-1 mb-4 py-2 px-3 bg-muted/30 rounded-md border text-sm no-print sticky top-0 z-10 backdrop-blur-sm">
                                {explorerBreadcrumbs.map((crumb, index) => (
                                    <div key={crumb.id} className="flex items-center">
                                        <button
                                            onClick={() => handleBreadcrumbClick(crumb.id)}
                                            className={`flex items-center gap-1.5 hover:text-primary transition-colors py-1 px-1.5 rounded-sm hover:bg-muted/50 ${
                                                index === explorerBreadcrumbs.length - 1 ? "font-semibold text-foreground pointer-events-none" : "text-muted-foreground"
                                            }`}
                                        >
                                            <Icon
                                                name={(crumb.icon as keyof typeof icons) || "FileText"}
                                                className="h-3.5 w-3.5"
                                                style={{ color: crumb.color || "hsl(var(--primary))" }}
                                            />
                                            <span className="truncate max-w-[150px]">{crumb.name}</span>
                                        </button>
                                        {index < explorerBreadcrumbs.length - 1 && (
                                            <ChevronRight className="h-4 w-4 text-muted-foreground/40 mx-0.5" />
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                        {nodesForExplorer.length > 0 && (
                            <TreeView
                                nodes={nodesForExplorer}
                                overrideExpandedIds={explorerExpandedNodeIds}
                                onExpandedChange={setExplorerExpandedNodeIds}
                                readOnly={true}
                                onNodeClick={handleExplorerNavigate}
                            />
                        )}
                    </div>
                    <div className="flex items-center justify-between border-t pt-2 mt-auto -mx-6 px-6 no-print shrink-0">
                        <div className="flex items-center gap-1 sm:gap-2">
                            <Button variant="ghost" size="icon" className="hidden sm:inline-flex" onClick={() => setIsExplorerFullscreen(!isExplorerFullscreen)} title={isExplorerFullscreen ? "Restore" : "Maximize"}>
                                {isExplorerFullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
                            </Button>
                            <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                    <Button variant="outline" size="icon" className="sm:w-auto sm:px-3">
                                        <Download className="h-4 w-4" /> <span className="hidden sm:inline sm:ml-2">Export</span> <ChevronDown className="hidden sm:inline ml-2 h-4 w-4" />
                                    </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent>
                                    <DropdownMenuItem onSelect={() => handleExport('json')}><FileJson className="mr-2 h-4 w-4" />JSON</DropdownMenuItem>
                                    <DropdownMenuItem onSelect={() => handleExport('copy-json')}><ClipboardCopy className="mr-2 h-4 w-4" />Copy for LLM</DropdownMenuItem>
                                    <DropdownMenuItem onSelect={() => handleExport('html')}><FileCode className="mr-2 h-4 w-4" />HTML</DropdownMenuItem>
                                    <DropdownMenuItem onSelect={() => handleExport('archive')}><Archive className="mr-2 h-4 w-4" />Archive (.zip)</DropdownMenuItem>
                                </DropdownMenuContent>
                            </DropdownMenu>
                            <Button variant="outline" size="icon" className="sm:w-auto sm:px-3" onClick={handlePrint} title="Print">
                                <Printer className="h-4 w-4" />
                                <span className="hidden sm:inline sm:ml-2">Print</span>
                            </Button>
                            <div className="flex items-center gap-2 w-28 sm:w-44" title="Expansion level">
                                <Slider
                                    min={0}
                                    max={EXPLORER_FULL_LEVEL}
                                    step={1}
                                    value={[explorerLevel]}
                                    onValueChange={([level]) => applyExplorerLevel(level)}
                                    disabled={!explorerHasChildren}
                                    aria-label="Expansion level"
                                />
                                <span className="w-16 shrink-0 text-xs text-muted-foreground tabular-nums">
                                    {explorerLevel === 0 ? 'Collapsed' : explorerLevel === EXPLORER_FULL_LEVEL ? 'Full' : `Level ${explorerLevel}`}
                                </span>
                            </div>
                        </div>
                        <div className="flex items-center gap-1 sm:gap-2">
                            {nodesForExplorer.length === 1 && (
                                <>
                                    <Button variant="outline" size="icon" className="sm:w-auto sm:px-3" onClick={() => handleExplorerNavigate(explorerNavigation.prev?.id)} disabled={!explorerNavigation.prev} title="Previous Node">
                                        <ArrowLeft className="h-4 w-4" /> <span className="hidden sm:inline sm:ml-2">Previous</span>
                                    </Button>
                                    <Button variant="outline" size="icon" className="sm:w-auto sm:px-3" onClick={() => handleExplorerNavigate(explorerNavigation.parent?.id)} disabled={!explorerNavigation.parent} title="Parent Node">
                                        <ArrowUp className="h-4 w-4" /> <span className="hidden sm:inline sm:ml-2">Parent</span>
                                    </Button>
                                    <Button variant="outline" size="icon" className="sm:w-auto sm:px-3" onClick={() => handleExplorerNavigate(explorerNavigation.next?.id)} disabled={!explorerNavigation.next} title="Next Node">
                                        <span className="hidden sm:inline sm:mr-2">Next</span> <ArrowRight className="h-4 w-4" />
                                    </Button>
                                </>
                            )}
                        </div>
                    </div>
                </DialogContent>
            </Dialog>

            {/* Rename Tree Dialog */}
            <Dialog open={dialogState.isRenameTreeOpen || false} onOpenChange={(open) => setDialogState({ isRenameTreeOpen: open })}>
                <DialogContent>
                    <form onSubmit={handleTitleSave}>
                        <DialogHeader><DialogTitle>Rename Root</DialogTitle></DialogHeader>
                        <div className="grid gap-4 py-4">
                            <div className="grid grid-cols-4 items-center gap-4">
                                <Label htmlFor="tree-title" className="text-right">Title</Label>
                                <Input id="tree-title" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} className="col-span-3" />
                            </div>
                        </div>
                        <DialogFooter>
                            <DialogClose asChild><Button type="button" variant="ghost">Cancel</Button></DialogClose>
                            <Button type="submit">Save</Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>

            {/* Commit Dialog */}
            <Dialog open={dialogState.isCommitOpen || false} onOpenChange={(open) => setDialogState({ isCommitOpen: open })}>
                <DialogContent>
                    <form onSubmit={(e) => { e.preventDefault(); handleCommit(false); }}>
                        <DialogHeader>
                            <DialogTitle>Commit Changes to GitHub</DialogTitle>
                            {activeTree.gitSync?.lastSync && (
                                <DialogDescription>
                                    Last sync: {formatDistanceToNow(new Date(activeTree.gitSync.lastSync), { addSuffix: true })}
                                </DialogDescription>
                            )}
                        </DialogHeader>
                        <div className="grid gap-4 py-4">
                            <div className="space-y-2">
                                <Label htmlFor="commit-message">Commit Message</Label>
                                <Textarea id="commit-message" placeholder="e.g., Add initial project structure" value={commitMessage} onChange={(e) => setCommitMessage(e.target.value)} required />
                            </div>
                        </div>
                        <DialogFooter>
                            <DialogClose asChild><Button type="button" variant="ghost">Cancel</Button></DialogClose>
                            <Button type="submit" disabled={isCommitting}>
                                {isCommitting && <Loader2 className="animate-spin mr-2" />}
                                Commit and Push
                            </Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>

            {/* Out of Sync Commit Dialog */}
            <Dialog open={dialogState.isOutOfSyncCommitOpen || false} onOpenChange={(open) => setDialogState({ isOutOfSyncCommitOpen: open })}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2"><AlertTriangle className="text-destructive" />Remote Changes Detected</DialogTitle>
                        <DialogDescription>
                            Your local version is out of sync with the remote repository. To avoid losing data, please choose an option below.
                        </DialogDescription>
                    </DialogHeader>
                    <div className="flex flex-col gap-2 pt-4">
                        <Button variant="destructive" onClick={() => handleCommit(true)}>
                            Force Commit (Overwrite Remote)
                        </Button>
                        <Button variant="outline" onClick={handleSyncFromDialog} disabled={isSyncing}>
                            {isSyncing && <Loader2 className="animate-spin mr-2" />}
                            Sync (Lose Local Changes)
                        </Button>
                    </div>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Button type="button" variant="ghost" className="w-full">Cancel</Button>
                        </DialogClose>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* History Dialog */}
            <Dialog open={dialogState.isHistoryOpen || false} onOpenChange={(open) => setDialogState({ isHistoryOpen: open })}>
                <DialogContent className="max-w-2xl">
                    <DialogHeader><DialogTitle>Commit History for {activeTree?.gitSync?.repoName}</DialogTitle></DialogHeader>
                    <div className="max-h-[60vh] overflow-y-auto">
                        {isHistoryLoading ? (
                            <div className="flex justify-center items-center h-48"><Loader2 className="animate-spin h-8 w-8 text-primary" /></div>
                        ) : history.length > 0 ? (
                            <ul className="space-y-4">
                                {history.map(commit => (
                                    <li key={commit.sha} className="flex items-start gap-4">
                                        <Github className="h-5 w-5 mt-1 text-muted-foreground" />
                                        <div className="flex-1">
                                            <p className="font-medium">{commit.message}</p>
                                            <p className="text-sm text-muted-foreground">{commit.author} committed {formatDistanceToNow(parseISO(commit.date))} ago</p>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <AlertDialog>
                                                <AlertDialogTrigger asChild>
                                                    <Button variant="outline" size="sm" disabled={isRestoring}>
                                                        {isRestoring ? <Loader2 className="animate-spin mr-2 h-4 w-4" /> : <RefreshCcw className="mr-2 h-4 w-4" />}
                                                        Restore
                                                    </Button>
                                                </AlertDialogTrigger>
                                                <AlertDialogContent>
                                                    <AlertDialogHeader>
                                                        <AlertDialogTitle>Are you sure?</AlertDialogTitle>
                                                        <AlertDialogDescription>
                                                            This will replace your current tree with the version from this commit. All local changes made since the last commit will be lost. This action will create a new commit for the restoration.
                                                        </AlertDialogDescription>
                                                    </AlertDialogHeader>
                                                    <AlertDialogFooter>
                                                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                                                        <AlertDialogAction onClick={() => handleRestoreCommit(commit.sha)} className="bg-destructive hover:bg-destructive/90">
                                                            Restore to this Version
                                                        </AlertDialogAction>
                                                    </AlertDialogFooter>
                                                </AlertDialogContent>
                                            </AlertDialog>
                                            <Button variant="ghost" size="sm" asChild>
                                                <a href={`https://github.com/${activeTree?.gitSync?.repoOwner}/${activeTree?.gitSync?.repoName}/commit/${commit.sha}`} target="_blank" rel="noopener noreferrer">
                                                    <span className="font-mono text-xs">{commit.sha.substring(0, 7)}</span>
                                                </a>
                                            </Button>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <p className="text-muted-foreground text-center">No commit history found.</p>
                        )}
                    </div>
                </DialogContent>
            </Dialog>

            {/* Hidden render target for PDF/HTML exports */}
            {dialogState.exportNodes && (
                <div id={dialogState.exportElementId} className="hidden printable-area">
                    <HtmlExportView
                        nodes={dialogState.exportNodes}
                        title={dialogState.exportTitle || 'Export'}
                        getTemplateById={getTemplateById}
                        imageMap={new Map()}
                        attachmentsMap={new Map()}
                        currentUser={currentUser}
                    />
                </div>
            )}

            {/* Change Multiple Templates Dialog */}
            <Dialog open={dialogState.isChangeTemplateMultipleOpen || false} onOpenChange={(open) => { setDialogState({ isChangeTemplateMultipleOpen: open }); if (!open) setTargetTemplateId(null); }}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Change Template for {selectedNodeIds.length} Nodes</DialogTitle>
                        <DialogDescription>Select the new template to apply to all selected nodes.</DialogDescription>
                    </DialogHeader>
                    <div className="py-4 space-y-2">
                        <Label htmlFor="multi-change-template-select">New Template</Label>
                        <Select onValueChange={setTargetTemplateId}>
                            <SelectTrigger id="multi-change-template-select">
                                <SelectValue placeholder="Select a template..." />
                            </SelectTrigger>
                            <SelectContent>
                                {templates.map(t => (
                                    <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                    <DialogFooter>
                        <DialogClose asChild><Button variant="ghost">Cancel</Button></DialogClose>
                        <Button onClick={handleChangeMultipleTemplates} disabled={!targetTemplateId}>Apply to All</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Multi Node Edit Dialog */}
            <Dialog open={dialogState.isMultiNodeEditOpen || false} onOpenChange={(open) => setDialogState({ isMultiNodeEditOpen: open })}>
                <DialogContent
                    className="max-h-[90vh] flex flex-col max-w-2xl"
                    onInteractOutside={(e) => {
                        const target = e.target as HTMLElement;
                        if (target.closest('.jcontextmenu') || target.closest('.jcolor') || target.closest('.jexcel')) {
                            e.preventDefault();
                        }
                    }}
                >
                    <DialogHeader><DialogTitle>Editing {selectedNodeIds.length} nodes</DialogTitle></DialogHeader>
                    <div className="flex-1 overflow-y-auto px-1">
                        {commonTemplateForMultiEdit && (
                            <NodeForm
                                template={commonTemplateForMultiEdit}
                                onSave={handleMultiNodeSave}
                                onClose={() => setDialogState({ isMultiNodeEditOpen: false })}
                                contextualParentId={null}
                                isMultiEdit={true}
                            />
                        )}
                    </div>
                </DialogContent>
            </Dialog>

            {/* Delete Nodes Confirmation Dialog */}
            <AlertDialog
                open={dialogState.isDeleteNodesConfirmOpen || false}
                onOpenChange={(open) => setDialogState({ isDeleteNodesConfirmOpen: open, ...(!open ? { nodeInstanceIdForAction: undefined } : {}) })}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Are you sure?</AlertDialogTitle>
                        <AlertDialogDescription>
                            This will delete {dialogState.nodeInstanceIdForAction ? 1 : selectedNodeIds.length} selected {dialogState.nodeInstanceIdForAction ? 'node' : (selectedNodeIds.length === 1 ? 'node' : 'nodes')} and all their children.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel onClick={() => setDialogState({ isDeleteNodesConfirmOpen: false, nodeInstanceIdForAction: undefined })}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={() => {
                                const idsToDelete = dialogState.nodeInstanceIdForAction ? [dialogState.nodeInstanceIdForAction] : selectedNodeIds;
                                deleteNodes(idsToDelete);
                                if (!dialogState.nodeInstanceIdForAction) {
                                    setSelectedNodeIds([]);
                                }
                                setDialogState({ isDeleteNodesConfirmOpen: false, nodeInstanceIdForAction: undefined });
                                toast({
                                    title: 'Deleted',
                                    description: `${idsToDelete.length} node ${idsToDelete.length === 1 ? 'instance' : 'instances'} deleted.`
                                });
                            }}
                            className="bg-destructive hover:bg-destructive/90"
                        >
                            Delete
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );


}
