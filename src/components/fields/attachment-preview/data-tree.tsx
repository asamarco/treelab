"use client";

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import type { DataNode, DataTone } from "./parse-data-tree";

const ITEMS_PAGE_SIZE = 100;
const EXPANDED_DEPTH = 2;

const TONE_CLASS: Record<DataTone, string> = {
  string: "text-emerald-600 dark:text-emerald-400",
  number: "text-sky-600 dark:text-sky-400",
  boolean: "text-violet-600 dark:text-violet-400",
  null: "italic text-muted-foreground",
  text: "text-foreground",
};

type BranchNode = Extract<DataNode, { kind: "branch" }>;

export function DataTree({ root }: { root: DataNode }) {
  return (
    <div className="min-w-max font-mono text-xs">
      <DataTreeNode node={root} depth={0} />
    </div>
  );
}

function DataTreeNode({ node, depth }: { node: DataNode; depth: number }) {
  if (node.kind === "branch") return <DataBranch node={node} depth={depth} />;
  return (
    <div className="whitespace-nowrap py-0.5 pl-4">
      {node.label !== null && <span className="font-semibold">{node.label}: </span>}
      <span className={TONE_CLASS[node.tone]}>{node.text}</span>
    </div>
  );
}

function DataBranch({ node, depth }: { node: BranchNode; depth: number }) {
  const [open, setOpen] = useState(depth < EXPANDED_DEPTH);
  const [shownCount, setShownCount] = useState(ITEMS_PAGE_SIZE);
  const hiddenCount = node.children.length - shownCount;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-center gap-1 rounded-sm py-0.5 text-left hover:bg-muted/50">
        <ChevronRight className={cn("h-3 w-3 shrink-0 transition-transform", open && "rotate-90")} />
        {node.label !== null && <span className="font-semibold">{node.label}</span>}
        <span className="text-muted-foreground">{node.summary}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="ml-1.5 border-l border-border pl-3">
        {node.children.slice(0, shownCount).map((child, index) => (
          <DataTreeNode key={index} node={child} depth={depth + 1} />
        ))}
        {hiddenCount > 0 && (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs"
            onClick={() => setShownCount((count) => count + ITEMS_PAGE_SIZE)}
          >
            Show more ({hiddenCount} left)
          </Button>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
