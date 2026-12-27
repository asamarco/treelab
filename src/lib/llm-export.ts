import { HyperFormula } from 'hyperformula';
import { evaluateCondition, generateJsonForExport } from '@/lib/utils';
import {
    normalizeQueryFieldValue,
    type Field,
    type FieldType,
    type QueryDefinition,
    type QueryRule,
    type Template,
    type TreeNode,
    type XYChartData,
} from '@/lib/types';

type FlatNode = Omit<TreeNode, 'children' | '_id'>;

const LINK_PATTERN = /node:\/\/([\w.:-]+)/g;
const LINK_FIELD_TYPES: ReadonlySet<FieldType> = new Set<FieldType>(['text', 'textarea', 'markdown', 'link']);

interface LlmCompactCondition {
    fieldName: string | null;
    operator?: string;
    value?: string;
}

type LlmCompactRule =
    | LlmCompactCondition
    | {
          type: 'ancestor' | 'descendant';
          relationTemplateName: string | null;
          conditions: LlmCompactCondition[];
      };

interface LlmCompactQuery {
    targetTemplateName: string | null;
    rules: LlmCompactRule[];
}

interface LlmCompactSpreadsheetCell {
    value: string;
    evaluatedValue?: unknown;
}

interface LlmCompactField {
    type: FieldType;
    value: unknown;
}

interface LlmCompactNode {
    id: string;
    name: string;
    template: string | null;
    isRoot?: true;
    isClone?: true;
    paths: string[][];
    childrenIds?: string[];
    fields?: Record<string, LlmCompactField>;
    references?: {
        outgoingNodeLinks?: string[];
        queryMatchedNodeIds?: string[];
    };
}

interface BuildLlmCompactExportInput {
    title: string;
    nodes: TreeNode[];
    templates: Template[];
    shortcuts?: Parameters<typeof generateJsonForExport>[3];
    treeNodeCount: number;
}

const uniqueLabels = (items: { id: string; name: string }[]): Map<string, string> => {
    const counts = new Map<string, number>();
    for (const item of items) {
        counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
    }
    return new Map(
        items.map(item => [item.id, (counts.get(item.name) ?? 0) > 1 ? `${item.name} (${item.id})` : item.name])
    );
};

const fieldEntries = (template: Template): [string, Field][] => {
    const labels = uniqueLabels(template.fields);
    return template.fields.map(field => [labels.get(field.id) ?? field.name, field]);
};

const cellText = (cell: unknown): string =>
    cell && typeof cell === 'object' && typeof (cell as { value?: unknown }).value === 'string'
        ? (cell as { value: string }).value
        : '';

const spreadsheetGrid = (rows: unknown[]): LlmCompactSpreadsheetCell[][] => {
    const colCount = rows.reduce<number>((max, row) => Math.max(max, Array.isArray(row) ? row.length : 0), 0);
    const sheet = rows.map(row =>
        Array.from({ length: colCount }, (_, col) => cellText(Array.isArray(row) ? row[col] : undefined))
    );
    const hasFormula = sheet.some(row => row.some(text => text.startsWith('=')));
    const engine = hasFormula ? HyperFormula.buildFromArray(sheet, { licenseKey: 'gpl-v3' }) : null;
    try {
        return sheet.map((row, rowIndex) =>
            row.map((text, colIndex): LlmCompactSpreadsheetCell => {
                if (!engine || !text.startsWith('=')) return { value: text };
                const result = engine.getCellValue({ sheet: 0, col: colIndex, row: rowIndex });
                return { value: text, evaluatedValue: typeof result === 'object' ? null : result };
            })
        );
    } finally {
        engine?.destroy();
    }
};

const compactXYChart = (value: unknown): unknown => {
    if (!value || typeof value !== 'object') return value ?? null;
    const chart = value as Partial<XYChartData>;
    if (!Array.isArray(chart.columns) || !Array.isArray(chart.rows)) return value;
    const columns = chart.columns;
    const labels = uniqueLabels(columns);
    return {
        xAxisLabel: chart.xAxisLabel,
        y1AxisLabel: chart.y1AxisLabel,
        y2AxisLabel: chart.y2AxisLabel,
        series: columns
            .filter(column => column.role !== 'x')
            .map(column => ({ name: labels.get(column.id) ?? column.name, axis: column.role })),
        rows: chart.rows.map(row =>
            Object.fromEntries(columns.map(column => [labels.get(column.id) ?? column.name, (row ?? {})[column.id] ?? null]))
        ),
    };
};

const isEmptyValue = (value: unknown): boolean =>
    value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

export function buildLlmCompactExport({
    title,
    nodes,
    templates,
    shortcuts,
    treeNodeCount,
}: BuildLlmCompactExportInput) {
    const flatExport = generateJsonForExport(title, nodes, templates, shortcuts);
    const flat: FlatNode[] = (flatExport.nodes ?? []).map(node => ({
        ...node,
        parentIds: node.parentIds ?? [],
        order: node.order ?? [],
    }));
    const byId = new Map(flat.map(node => [node.id, node]));
    const templatesById = new Map(templates.map(template => [template.id, template]));
    const rootSet = new Set(flatExport.rootNodeIds ?? []);
    const rootIds = flatExport.rootNodeIds ?? [];

    const fieldName = (templateId: string | null | undefined, fieldId: string | undefined): string | null =>
        templateId && fieldId ? templatesById.get(templateId)?.fields.find(field => field.id === fieldId)?.name ?? null : null;
    const templateName = (templateId: string | null | undefined): string | null =>
        templateId ? templatesById.get(templateId)?.name ?? null : null;

    const compactQueries = (value: unknown): LlmCompactQuery[] =>
        normalizeQueryFieldValue(value).queries.map((definition: QueryDefinition) => ({
            targetTemplateName: templateName(definition.targetTemplateId),
            rules: (definition.rules ?? []).map((rule: QueryRule): LlmCompactRule => {
                const type = rule.type ?? 'field';
                if (type === 'field') {
                    return {
                        fieldName: fieldName(definition.targetTemplateId, rule.fieldId),
                        operator: rule.operator,
                        value: rule.value,
                    };
                }
                const relationTemplateId = rule.relationTemplateId ?? null;
                return {
                    type,
                    relationTemplateName: templateName(relationTemplateId),
                    conditions: (rule.relationRules ?? []).map(relationRule => ({
                        fieldName: fieldName(relationTemplateId, relationRule.fieldId),
                        operator: relationRule.operator,
                        value: relationRule.value,
                    })),
                };
            }),
        }));

    const childEntries = new Map<string, { node: FlatNode; sortKey: number }[]>();
    for (const node of flat) {
        node.parentIds.forEach((parentId, index) => {
            const entries = childEntries.get(parentId) ?? [];
            entries.push({ node, sortKey: node.order[index] ?? Number.MAX_SAFE_INTEGER });
            childEntries.set(parentId, entries);
        });
    }
    for (const entries of childEntries.values()) {
        entries.sort((a, b) => a.sortKey - b.sortKey);
    }
    const childrenOf = (id: string): FlatNode[] => (childEntries.get(id) ?? []).map(entry => entry.node);

    const ordered: FlatNode[] = [];
    const visited = new Set<string>();
    const visitFrom = (start: FlatNode) => {
        const stack = [start];
        while (stack.length > 0) {
            const node = stack.pop()!;
            if (visited.has(node.id)) continue;
            visited.add(node.id);
            ordered.push(node);
            const children = childrenOf(node.id);
            for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
        }
    };
    for (const id of rootIds) {
        const root = byId.get(id);
        if (root) visitFrom(root);
    }
    for (const node of flat) visitFrom(node);

    const breadcrumbs = (node: FlatNode, active: Set<string>): string[][] => {
        if (node.parentIds.length === 0) return [[node.name]];
        active.add(node.id);
        const paths: string[][] = [];
        for (const parentId of node.parentIds) {
            const parent = byId.get(parentId);
            if (!parent) {
                paths.push([node.name]);
            } else if (!active.has(parent.id)) {
                for (const path of breadcrumbs(parent, active)) paths.push([...path, node.name]);
            }
        }
        active.delete(node.id);
        return paths.length > 0 ? paths : [[node.name]];
    };

    const relatedNodes = (start: FlatNode, direction: 'up' | 'down'): FlatNode[] =>
        direction === 'up'
            ? start.parentIds.flatMap(parentId => byId.get(parentId) ?? [])
            : childrenOf(start.id);

    const hasRelatedNode = (
        start: FlatNode,
        direction: 'up' | 'down',
        templateId: string,
        relationRules: NonNullable<QueryRule['relationRules']>
    ): boolean => {
        const visitedRelated = new Set<string>([start.id]);
        const queue = relatedNodes(start, direction);
        for (let i = 0; i < queue.length; i++) {
            const candidate = queue[i];
            if (visitedRelated.has(candidate.id)) continue;
            visitedRelated.add(candidate.id);
            if (
                candidate.templateId === templateId &&
                relationRules.every(rule => evaluateCondition(rule.operator, (candidate.data ?? {})[rule.fieldId], rule.value))
            ) {
                return true;
            }
            queue.push(...relatedNodes(candidate, direction));
        }
        return false;
    };

    const ruleMatches = (rule: QueryRule, candidate: FlatNode): boolean => {
        const type = rule.type ?? 'field';
        if (type === 'field') {
            return !!rule.fieldId && !!rule.operator && evaluateCondition(rule.operator, (candidate.data ?? {})[rule.fieldId], rule.value);
        }
        if (type === 'ancestor') {
            return !!rule.relationTemplateId && hasRelatedNode(candidate, 'up', rule.relationTemplateId, rule.relationRules ?? []);
        }
        if (type === 'descendant') {
            return !!rule.relationTemplateId && hasRelatedNode(candidate, 'down', rule.relationTemplateId, rule.relationRules ?? []);
        }
        return false;
    };

    const queryTargetIds = (definition: QueryDefinition): Set<string> => {
        const ids = new Set<string>();
        if (!definition.targetTemplateId || !templatesById.has(definition.targetTemplateId)) return ids;
        for (const candidate of flat) {
            if (
                candidate.templateId === definition.targetTemplateId &&
                (definition.rules ?? []).every(rule => ruleMatches(rule, candidate))
            ) {
                ids.add(candidate.id);
            }
        }
        return ids;
    };

    const compactFieldValue = (type: FieldType, stored: unknown): unknown => {
        if (type === 'query') return compactQueries(stored);
        if (type === 'spreadsheet') return Array.isArray(stored) ? spreadsheetGrid(stored) : stored;
        if (type === 'xy-chart') return compactXYChart(stored);
        return stored;
    };

    const llmNodes: LlmCompactNode[] = ordered.map(node => {
        const template = templatesById.get(node.templateId);
        const data = node.data ?? {};

        const fields: Record<string, LlmCompactField> = {};
        const outgoingNodeLinks = new Set<string>();
        const matchedIds = new Set<string>();
        for (const [key, field] of template ? fieldEntries(template) : []) {
            const stored = data[field.id] ?? null;
            const value = compactFieldValue(field.type, stored);
            if (!isEmptyValue(value)) fields[key] = { type: field.type, value };
            if (LINK_FIELD_TYPES.has(field.type) && typeof stored === 'string') {
                for (const match of stored.matchAll(LINK_PATTERN)) outgoingNodeLinks.add(match[1]);
            }
            if (field.type === 'query') {
                for (const definition of normalizeQueryFieldValue(stored).queries) {
                    for (const id of queryTargetIds(definition)) matchedIds.add(id);
                }
            }
        }

        const childIds = [...new Set(childrenOf(node.id).map(child => child.id))];
        const paths = breadcrumbs(node, new Set());
        const references = {
            ...(outgoingNodeLinks.size > 0 ? { outgoingNodeLinks: [...outgoingNodeLinks] } : {}),
            ...(matchedIds.size > 0
                ? { queryMatchedNodeIds: ordered.map(candidate => candidate.id).filter(id => matchedIds.has(id)) }
                : {}),
        };

        return {
            id: node.id,
            name: node.name,
            template: template?.name ?? null,
            ...(node.parentIds.length === 0 || rootSet.has(node.id) ? { isRoot: true as const } : {}),
            ...(paths.length > 1 ? { isClone: true as const } : {}),
            paths,
            ...(childIds.length > 0 ? { childrenIds: childIds } : {}),
            ...(Object.keys(fields).length > 0 ? { fields } : {}),
            ...(Object.keys(references).length > 0 ? { references } : {}),
        };
    });

    return {
        meta: {
            schemaVersion: '1.3.0',
            exportFormat: 'treelab-llm-compact',
            title,
            scope: flat.length < treeNodeCount ? ('subtree' as const) : ('full_tree' as const),
            conventions: {
                links: 'node://<id> in text, markdown and link fields refers to nodes[].id. references.outgoingNodeLinks lists the distinct targets.',
                clones: 'Each node appears once in nodes. paths lists every breadcrumb from a root to the node, with the node name last. isClone is true when there is more than one path.',
                omissions: 'isRoot and isClone appear only when true. Fields with null or empty values, and empty childrenIds, fields and references, are omitted.',
                labels: 'Field keys and chart rows use template field names. A name repeated within one template gets " (id)" appended.',
                formulas: 'Spreadsheet cells keep value. Formula cells, whose value starts with "=", also carry evaluatedValue. null means the formula is an error or cannot be evaluated.',
                charts: 'xy-chart series lists the y columns with their axis (y1 or y2). Each row maps series names to values, and null marks a missing value.',
            },
        },
        nodes: llmNodes,
    };
}
