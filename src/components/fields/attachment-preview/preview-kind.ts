export type PreviewKind = "text" | "csv" | "tsv" | "json" | "xml" | "markdown";

const KIND_BY_EXTENSION = new Map<string, PreviewKind>([
  ["txt", "text"],
  ["log", "text"],
  ["csv", "csv"],
  ["tsv", "tsv"],
  ["json", "json"],
  ["xml", "xml"],
  ["md", "markdown"],
  ["markdown", "markdown"],
]);

export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

export function getPreviewKind(fileName: string): PreviewKind | null {
  const dot = fileName.lastIndexOf(".");
  if (dot === -1) return null;
  return KIND_BY_EXTENSION.get(fileName.slice(dot + 1).toLowerCase()) ?? null;
}

export function isTooLargeToPreview(size: number): boolean {
  return size > MAX_PREVIEW_BYTES;
}
