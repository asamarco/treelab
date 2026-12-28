"use client";

import { useId, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Download, Loader2, Maximize2, Minimize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { markdownElementComponents } from "@/components/markdown-elements";
import { cn, formatBytes } from "@/lib/utils";
import type { AttachmentInfo } from "@/lib/types";
import { DataTree } from "./data-tree";
import { parseCsv } from "./parse-csv";
import { parseJsonTree, parseXmlTree, type DataParseResult } from "./parse-data-tree";
import { MAX_PREVIEW_BYTES, getPreviewKind, type PreviewKind } from "./preview-kind";
import { useAttachmentText, type AttachmentText } from "./use-attachment-text";

const CSV_PAGE_SIZE = 500;
const HTTP_URL_PATTERN = /^https?:\/\//i;

export function attachmentDownloadUrl(attachment: AttachmentInfo): string {
  return `${attachment.path}?name=${encodeURIComponent(attachment.name)}`;
}

export function AttachmentPreviewDialog({
  attachment,
  onClose,
}: {
  attachment: AttachmentInfo;
  onClose: () => void;
}) {
  const kind = getPreviewKind(attachment.name);
  const state = useAttachmentText(attachment);
  const [maximized, setMaximized] = useState(false);
  if (!kind) return null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className={cn(
          "flex flex-col gap-3 p-4 transition-all duration-200 sm:p-6",
          maximized
            ? "h-screen max-h-screen w-screen max-w-[100vw] rounded-none border-0 sm:rounded-none"
            : "h-[85vh] max-w-4xl"
        )}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 pr-8">
          <DialogHeader className="min-w-0 flex-1 gap-1 text-left">
            <DialogTitle className="truncate">{attachment.name}</DialogTitle>
            <DialogDescription>{formatBytes(attachment.size)}</DialogDescription>
          </DialogHeader>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="hidden w-9 shrink-0 px-0 sm:inline-flex"
            onClick={() => setMaximized((value) => !value)}
            title={maximized ? "Restore" : "Maximize"}
            aria-label={maximized ? "Restore" : "Maximize"}
          >
            {maximized ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </Button>
          <Button asChild variant="outline" size="sm" className="shrink-0">
            <a
              href={attachmentDownloadUrl(attachment)}
              download={attachment.name}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Download className="mr-2 h-4 w-4" /> Download
            </a>
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <PreviewBody kind={kind} state={state} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PreviewBody({ kind, state }: { kind: PreviewKind; state: AttachmentText }) {
  if (state.status === "loading") {
    return (
      <div className="flex justify-center py-12" role="status" aria-label="Loading">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (state.status === "too-large") {
    return <Notice>This file is too large to preview (over {formatBytes(MAX_PREVIEW_BYTES)}). Use the download button instead.</Notice>;
  }
  if (state.status === "error") {
    return <Notice tone="error">{state.message}</Notice>;
  }
  if (state.text.length === 0) {
    return <Notice>This file is empty.</Notice>;
  }

  switch (kind) {
    case "text":
      return <RawText text={state.text} />;
    case "csv":
    case "tsv":
      return <CsvView text={state.text} tsv={kind === "tsv"} />;
    case "json":
      return <JsonPreview text={state.text} />;
    case "xml":
      return <XmlPreview text={state.text} />;
    case "markdown":
      return <TabbedView formatted={<MarkdownView text={state.text} />} raw={<RawText text={state.text} />} />;
  }
}

function Notice({ children, tone }: { children: ReactNode; tone?: "error" }) {
  return (
    <div
      className={cn(
        "flex items-center justify-center p-12 text-center text-sm",
        tone === "error" ? "text-destructive" : "text-muted-foreground"
      )}
    >
      {children}
    </div>
  );
}

function RawText({ text }: { text: string }) {
  return (
    <pre className="whitespace-pre rounded-md bg-muted/50 p-3 font-mono text-xs">{text}</pre>
  );
}

function TabbedView({ formatted, raw }: { formatted: ReactNode; raw: ReactNode }) {
  return (
    <Tabs defaultValue="formatted">
      <TabsList>
        <TabsTrigger value="formatted">Formatted</TabsTrigger>
        <TabsTrigger value="raw">Raw</TabsTrigger>
      </TabsList>
      <TabsContent value="formatted" className="mt-2">
        {formatted}
      </TabsContent>
      <TabsContent value="raw" className="mt-2">
        {raw}
      </TabsContent>
    </Tabs>
  );
}

function ParseFallback({ message, text }: { message: string; text: string }) {
  return (
    <div className="space-y-2">
      <p className="text-xs text-destructive">Could not parse this file: {message}</p>
      <RawText text={text} />
    </div>
  );
}

function StructuredPreview({ text, result }: { text: string; result: DataParseResult }) {
  if (!result.ok) return <ParseFallback message={result.message} text={text} />;
  return <TabbedView formatted={<DataTree root={result.root} />} raw={<RawText text={text} />} />;
}

function JsonPreview({ text }: { text: string }) {
  const result = useMemo(() => parseJsonTree(text), [text]);
  return <StructuredPreview text={text} result={result} />;
}

function XmlPreview({ text }: { text: string }) {
  const result = useMemo(() => parseXmlTree(text), [text]);
  return <StructuredPreview text={text} result={result} />;
}

function delimiterName(delimiter: string): string {
  if (delimiter === "\t") return "tab";
  if (delimiter === ";") return "semicolon";
  return "comma";
}

function CsvView({ text, tsv }: { text: string; tsv: boolean }) {
  const { delimiter, rows } = useMemo(() => parseCsv(text, tsv ? "\t" : undefined), [text, tsv]);
  const [hasHeader, setHasHeader] = useState(true);
  const [visibleCount, setVisibleCount] = useState(CSV_PAGE_SIZE);
  const switchId = useId();

  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const padRow = (row: string[]) => Array.from({ length: columnCount }, (_, index) => row[index] ?? "");
  const headerCells = hasHeader
    ? padRow(rows[0] ?? [])
    : Array.from({ length: columnCount }, (_, index) => `Column ${index + 1}`);
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const visibleRows = dataRows.slice(0, visibleCount);
  const hiddenCount = dataRows.length - visibleRows.length;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {dataRows.length} rows · {delimiterName(delimiter)}-separated
        </span>
        <div className="flex items-center gap-2">
          <Switch id={switchId} checked={hasHeader} onCheckedChange={setHasHeader} />
          <Label htmlFor={switchId} className="text-xs font-normal">
            First row is header
          </Label>
        </div>
      </div>
      <div className="max-h-[60vh] overflow-auto rounded-md border">
        <table className="w-max min-w-full caption-bottom text-sm">
          <TableHeader>
            <TableRow>
              {headerCells.map((cell, index) => (
                <TableHead key={index} className="whitespace-pre">
                  {cell}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleRows.map((row, rowIndex) => (
              <TableRow key={rowIndex}>
                {padRow(row).map((cell, cellIndex) => (
                  <TableCell key={cellIndex} className="whitespace-pre align-top">
                    {cell}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </table>
      </div>
      {hiddenCount > 0 && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setVisibleCount((count) => count + CSV_PAGE_SIZE)}
        >
          Show more ({hiddenCount} rows left)
        </Button>
      )}
    </div>
  );
}

function toHttpUrl(url: string): string {
  return HTTP_URL_PATTERN.test(url) ? url : "";
}

const markdownPreviewComponents: Components = {
  ...markdownElementComponents,
  a: ({ href, children }) =>
    href ? (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline hover:text-primary/80 break-words"
      >
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span className="italic text-muted-foreground">[image{alt ? `: ${alt}` : ""}]</span>,
};

function MarkdownView({ text }: { text: string }) {
  return (
    <div className="break-words text-sm text-foreground/90">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={toHttpUrl}
        components={markdownPreviewComponents}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
