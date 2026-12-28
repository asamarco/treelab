"use client";

import React, { useContext } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkNodeLinks } from '@/lib/remark-node-links';
import { markdownElementComponents } from '@/components/markdown-elements';
import { FileText } from 'lucide-react';
import { FieldTypePlugin } from '@/lib/field-types/registry';
import { Textarea } from '@/components/ui/textarea';
import { Button, buttonVariants } from '@/components/ui/button';
import { Field, TreeNode } from '@/lib/types';
import { cn } from '@/lib/utils';
import { TreeContext } from '@/contexts/tree-context';
import { AuthContext } from '@/contexts/auth-context';
import { getAncestorChain, resolveNodeDisplayName, resolveTemplateText } from '@/lib/template-text';

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

const MarkdownEditorComponent = React.memo(
  ({
    field,
    value,
    onChange,
    readOnly,
  }: {
    field: Field;
    value: any;
    onChange: (val: any) => void;
    readOnly?: boolean;
  }) => {
    return (
      <Textarea
        rows={6}
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        placeholder={`Enter ${field.name}...`}
        disabled={readOnly}
        className="min-h-[140px] resize-y font-mono text-sm"
      />
    );
  }
);
MarkdownEditorComponent.displayName = 'MarkdownEditorComponent';

// ---------------------------------------------------------------------------
// Viewer
// ---------------------------------------------------------------------------

const MarkdownViewerComponent = ({
  field,
  value,
  node,
  isCompactView,
  ancestorChain = [],
}: {
  field: Field;
  value: any;
  node?: TreeNode;
  readOnly?: boolean;
  isCompactView?: boolean;
  ancestorChain?: TreeNode[];
}) => {
  const treeContext = useContext(TreeContext);
  const authContext = useContext(AuthContext);
  const currentUser = authContext?.currentUser;

  if (!value || (typeof value === 'string' && !value.trim())) {
    return null;
  }

  const template = node ? treeContext?.templates.find(t => t.id === node.templateId) : undefined;
  const allTemplates = treeContext?.templates ?? [];
  const dateFormat = currentUser?.dateFormat;

  let resolvedText = String(value);
  if (node && template) {
    resolvedText = resolveTemplateText(
      String(value),
      node,
      template,
      allTemplates,
      ancestorChain,
      dateFormat,
      {
        escapeForMarkdown: true,
        findNodeAndParent: treeContext?.findNodeAndParent,
      }
    ).join('\n');
  }

  return (
    <div
      className="mt-2"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div
        className={cn(
          'text-foreground/90 break-words',
          isCompactView ? 'text-xs' : 'text-sm'
        )}
      >
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkNodeLinks]}
          urlTransform={(url) => url.startsWith('node://') ? url : defaultUrlTransform(url)}
          components={{
            ...markdownElementComponents,
            a: ({ href, children }) => {
              if (href?.startsWith('node://')) {
                const nodeId = href.substring(7);
                // If children is the raw URI (auto-linked bare node:// URI), swap in the
                // resolved node name so the user sees something meaningful.
                const isRawUri =
                  typeof children === 'string'
                    ? children === href
                    : Array.isArray(children) &&
                      children.length === 1 &&
                      typeof children[0] === 'string' &&
                      children[0] === href;
                const linkedInfo = isRawUri && treeContext ? treeContext.findNodeAndParent(nodeId) : null;
                const resolvedName = linkedInfo && treeContext
                  ? resolveNodeDisplayName(
                      linkedInfo.node,
                      treeContext.getTemplateById(linkedInfo.node.templateId),
                      treeContext.templates,
                      () => getAncestorChain(nodeId, treeContext.findNodeAndParent),
                      currentUser?.dateFormat,
                    )
                  : undefined;
                return (
                  <span
                    role="button"
                    tabIndex={0}
                    className={cn(buttonVariants({ variant: 'link' }), 'p-0 h-auto cursor-pointer')}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      treeContext?.selectAndCenterNode({ nodeId });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        e.stopPropagation();
                        treeContext?.selectAndCenterNode({ nodeId });
                      }
                    }}
                  >
                    {resolvedName ?? children}
                  </span>
                );
              }
              return (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary underline hover:text-primary/80 break-words"
                  onClick={(e) => e.stopPropagation()}
                >
                  {children}
                </a>
              );
            },
          }}
        >
          {resolvedText}
        </ReactMarkdown>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

export const MarkdownPlugin: FieldTypePlugin = {
  type: 'markdown',
  label: 'Markdown',
  icon: FileText,
  EditorComponent: MarkdownEditorComponent,
  ViewerComponent: MarkdownViewerComponent,
  isEmpty: (value: any, field?: Field) =>
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === ''),
};
