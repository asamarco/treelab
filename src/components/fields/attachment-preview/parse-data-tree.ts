export type DataTone = "string" | "number" | "boolean" | "null" | "text";

export type DataNode =
  | { kind: "leaf"; label: string | null; text: string; tone: DataTone }
  | { kind: "branch"; label: string | null; summary: string; children: DataNode[] };

export type DataParseResult = { ok: true; root: DataNode } | { ok: false; message: string };

const plural = (count: number, singular: string, pluralForm: string) =>
  `${count} ${count === 1 ? singular : pluralForm}`;

function jsonToNode(value: unknown, label: string | null): DataNode {
  if (Array.isArray(value)) {
    return {
      kind: "branch",
      label,
      summary: plural(value.length, "item", "items"),
      children: value.map((item, index) => jsonToNode(item, String(index))),
    };
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    return {
      kind: "branch",
      label,
      summary: plural(entries.length, "key", "keys"),
      children: entries.map(([key, item]) => jsonToNode(item, key)),
    };
  }
  if (typeof value === "string") return { kind: "leaf", label, text: JSON.stringify(value), tone: "string" };
  if (typeof value === "number") return { kind: "leaf", label, text: String(value), tone: "number" };
  if (typeof value === "boolean") return { kind: "leaf", label, text: String(value), tone: "boolean" };
  return { kind: "leaf", label, text: "null", tone: "null" };
}

export function parseJsonTree(text: string): DataParseResult {
  try {
    return { ok: true, root: jsonToNode(JSON.parse(text), null) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Invalid JSON" };
  }
}

function elementToNode(element: Element): DataNode {
  const children: DataNode[] = [];
  for (const attribute of Array.from(element.attributes)) {
    children.push({ kind: "leaf", label: `@${attribute.name}`, text: JSON.stringify(attribute.value), tone: "string" });
  }
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      children.push(elementToNode(child as Element));
    } else if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
      const text = child.textContent?.trim();
      if (text) children.push({ kind: "leaf", label: "#text", text, tone: "text" });
    }
  }
  return {
    kind: "branch",
    label: `<${element.tagName}>`,
    summary: plural(children.length, "item", "items"),
    children,
  };
}

export function parseXmlTree(text: string): DataParseResult {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const error = doc.querySelector("parsererror");
  if (error || !doc.documentElement) {
    return { ok: false, message: error?.textContent?.split("\n")[0] || "Invalid XML" };
  }
  return { ok: true, root: elementToNode(doc.documentElement) };
}
