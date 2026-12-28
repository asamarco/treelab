import type { Components } from 'react-markdown';
import { cn } from '@/lib/utils';

export const markdownElementComponents: Components = {
  h1: ({ children }) => <h1 className="text-lg font-bold mt-2 mb-1">{children}</h1>,
  h2: ({ children }) => <h2 className="text-base font-semibold mt-2 mb-1">{children}</h2>,
  h3: ({ children }) => <h3 className="text-sm font-semibold mt-1.5 mb-0.5">{children}</h3>,
  h4: ({ children }) => <h4 className="text-sm font-medium mt-1 mb-0.5">{children}</h4>,
  p: ({ children }) => <p className="mb-1.5 last:mb-0 leading-relaxed">{children}</p>,
  ul: ({ children }) => <ul className="list-disc pl-5 mb-1.5 space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-5 mb-1.5 space-y-0.5">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-border pl-3 italic text-muted-foreground my-1.5">
      {children}
    </blockquote>
  ),
  code: ({ className, children }) => (
    <code className={cn('bg-muted px-1 py-0.5 rounded text-[0.85em] font-mono', className)}>
      {children}
    </code>
  ),
  pre: ({ children }) => (
    <pre className="bg-muted p-2 rounded-md overflow-x-auto text-[0.85em] font-mono my-1.5">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto my-1.5">
      <table className="min-w-full divide-y divide-border border border-border text-xs">
        {children}
      </table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border border-border bg-muted/50 px-2 py-1 text-left font-medium">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="border border-border px-2 py-1">
      {children}
    </td>
  ),
  hr: () => <hr className="my-2 border-border" />,
};
