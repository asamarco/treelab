import { describe, it, expect } from 'vitest';
import { buildLlmCompactExport } from '@/lib/llm-export';
import type { Field, Template, TreeNode } from '@/lib/types';

const makeNode = (props: Pick<TreeNode, 'id' | 'name' | 'templateId' | 'parentIds' | 'order'> & Partial<TreeNode>): TreeNode => ({
  data: {},
  children: [],
  userId: 'user',
  treeId: 'tree',
  ...props,
});

const makeTemplate = (id: string, name: string, fields: Field[]): Template => ({
  id,
  name,
  fields,
  conditionalRules: [],
});

const countNodes = (nodes: TreeNode[]): number => {
  const seen = new Set<string>();
  const walk = (list: TreeNode[]) => {
    for (const n of list) {
      seen.add(n.id);
      walk(n.children);
    }
  };
  walk(nodes);
  return seen.size;
};

const build = (nodes: TreeNode[], templates: Template[]) =>
  buildLlmCompactExport({
    title: 'My Tree',
    nodes,
    templates,
    treeNodeCount: countNodes(nodes),
  });

const find = (nodes: ReturnType<typeof build>['nodes'], id: string) => nodes.find(n => n.id === id);

const basicTemplate = makeTemplate('task', 'Task', [{ id: 'title', name: 'Title', type: 'text' }]);

describe('buildLlmCompactExport', () => {
  it('returns only meta and nodes with no raw, tree or user identifiers', () => {
    const child = makeNode({ id: 'c', name: 'Child', templateId: 'task', parentIds: ['a'], order: [0] });
    const root = makeNode({ id: 'a', name: 'Root', templateId: 'task', parentIds: ['root'], order: [0], children: [child], isStarred: true });

    const result = build([root], [basicTemplate]);

    expect(Object.keys(result).sort()).toEqual(['meta', 'nodes']);
    expect(result.meta).toMatchObject({
      schemaVersion: '1.3.0',
      exportFormat: 'treelab-llm-compact',
      title: 'My Tree',
      scope: 'full_tree',
    });
    expect(Object.keys(result.meta.conventions).sort()).toEqual(['charts', 'clones', 'formulas', 'labels', 'links', 'omissions']);
    const serialized = JSON.stringify(result);
    for (const key of ['raw', 'treeId', 'userId', 'isStarred', 'createdAt', 'updatedAt', 'parentIds', 'order', 'templateId', 'parentPlacements', 'siblingIndex', 'treeId']) {
      expect(serialized).not.toContain(`"${key}"`);
    }
  });

  it('lists nodes depth-first with the template name and breadcrumb paths', () => {
    const second = makeNode({ id: 'b', name: 'Second', templateId: 'task', parentIds: ['a'], order: [1] });
    const first = makeNode({ id: 'c', name: 'First', templateId: 'task', parentIds: ['a'], order: [0] });
    const root = makeNode({ id: 'a', name: 'Root', templateId: 'task', parentIds: ['root'], order: [0], children: [second, first] });

    const { nodes } = build([root], [basicTemplate]);

    expect(nodes.map(n => n.id)).toEqual(['a', 'c', 'b']);
    expect(nodes[0]).toEqual({
      id: 'a',
      name: 'Root',
      template: 'Task',
      isRoot: true,
      paths: [['Root']],
      childrenIds: ['c', 'b'],
    });
    expect(nodes[1]).toEqual({ id: 'c', name: 'First', template: 'Task', paths: [['Root', 'First']] });
    expect(nodes[1]).not.toHaveProperty('isRoot');
    expect(nodes[1]).not.toHaveProperty('isClone');
  });

  it('lists a clone once with one breadcrumb per placement', () => {
    const clone = makeNode({ id: 'x', name: 'Clone', templateId: 'task', parentIds: ['p1', 'p2'], order: [2, 0] });
    const sibling = makeNode({ id: 'z', name: 'Sibling', templateId: 'task', parentIds: ['p1'], order: [0] });
    const p1 = makeNode({ id: 'p1', name: 'Parent One', templateId: 'task', parentIds: ['root'], order: [0], children: [clone, sibling] });
    const p2 = makeNode({ id: 'p2', name: 'Parent Two', templateId: 'task', parentIds: ['root'], order: [1], children: [clone] });

    const { nodes } = build([p1, p2], [basicTemplate]);

    expect(nodes.filter(n => n.id === 'x')).toHaveLength(1);
    expect(find(nodes, 'x')).toMatchObject({
      isClone: true,
      paths: [
        ['Parent One', 'Clone'],
        ['Parent Two', 'Clone'],
      ],
    });
    expect(find(nodes, 'x')).not.toHaveProperty('isRoot');
    expect(find(nodes, 'p1')?.childrenIds).toEqual(['z', 'x']);
    expect(find(nodes, 'p2')?.childrenIds).toEqual(['x']);
  });

  it('keys fields by resolved name, drops null and empty values and dropdown options', () => {
    const template = makeTemplate('task', 'Task', [
      { id: 'f1', name: 'Title', type: 'text' },
      { id: 'f2', name: 'Title', type: 'textarea' },
      { id: 'status', name: 'Status', type: 'dropdown', options: ['Todo', 'Done'] },
      { id: 'empty', name: 'Empty', type: 'text' },
      { id: 'missing', name: 'Missing', type: 'text' },
    ]);
    const node = makeNode({
      id: 'n',
      name: 'Node',
      templateId: 'task',
      parentIds: ['root'],
      order: [0],
      data: { f1: 'first value', f2: 'second value', status: 'Todo', empty: '' },
    });

    const { nodes } = build([node], [template]);
    const fields = find(nodes, 'n')?.fields;

    expect(Object.keys(fields ?? {}).sort()).toEqual(['Status', 'Title (f1)', 'Title (f2)']);
    expect(fields?.['Title (f1)']).toEqual({ type: 'text', value: 'first value' });
    expect(fields?.['Title (f2)']).toEqual({ type: 'textarea', value: 'second value' });
    expect(fields?.['Status']).toEqual({ type: 'dropdown', value: 'Todo' });
  });

  it('omits fields, childrenIds and references when they carry no content', () => {
    const template = makeTemplate('task', 'Task', [{ id: 'title', name: 'Title', type: 'text' }]);
    const node = makeNode({ id: 'n', name: 'Node', templateId: 'task', parentIds: ['root'], order: [0] });

    const { nodes } = build([node], [template]);

    expect(nodes[0]).toEqual({ id: 'n', name: 'Node', template: 'Task', isRoot: true, paths: [['Node']] });
  });

  it('extracts deduplicated node:// links from text-like fields only', () => {
    const template = makeTemplate('note', 'Note', [
      { id: 'notes', name: 'Notes', type: 'text' },
      { id: 'body', name: 'Body', type: 'markdown' },
      { id: 'count', name: 'Count', type: 'number' },
    ]);
    const note = makeNode({
      id: 'n1',
      name: 'Note',
      templateId: 'note',
      parentIds: ['root'],
      order: [0],
      data: {
        notes: 'see node://n2 and node://n3, again node://n2',
        body: '# Title [link](node://n3)',
        count: 'node://n9',
      },
    });
    const target2 = makeNode({ id: 'n2', name: 'Target 2', templateId: 'note', parentIds: ['n1'], order: [0] });
    const target3 = makeNode({ id: 'n3', name: 'Target 3', templateId: 'note', parentIds: ['n1'], order: [1] });
    note.children = [target2, target3];

    const { nodes } = build([note], [template]);

    expect(find(nodes, 'n1')?.references).toEqual({ outgoingNodeLinks: ['n2', 'n3'] });
    expect(find(nodes, 'n2')).not.toHaveProperty('references');
  });

  it('resolves query matches against the exported node set, including ancestor rules', () => {
    const projectTemplate = makeTemplate('project', 'Project', [{ id: 'pn', name: 'Project Name', type: 'text' }]);
    const taskTemplate = makeTemplate('task', 'Task', [{ id: 'st', name: 'Status', type: 'dropdown', options: ['Todo', 'Done'] }]);
    const boardTemplate = makeTemplate('board', 'Board', [{ id: 'q', name: 'Cards', type: 'query' }]);

    const board = makeNode({
      id: 'board',
      name: 'Board',
      templateId: 'board',
      parentIds: ['root'],
      order: [0],
      data: {
        q: {
          queries: [
            {
              id: 'q1',
              targetTemplateId: 'task',
              rules: [{ id: 'r1', type: 'field', fieldId: 'st', operator: 'equals', value: 'Todo' }],
            },
            {
              id: 'q2',
              targetTemplateId: 'task',
              rules: [{
                id: 'r2',
                type: 'ancestor',
                relationTemplateId: 'project',
                relationRules: [{ id: 'rr', fieldId: 'pn', operator: 'equals', value: 'Alpha' }],
              }],
            },
          ],
          displayColumns: {},
          sortConfig: {},
        },
      },
    });
    const t1 = makeNode({ id: 't1', name: 'T1', templateId: 'task', parentIds: ['p1'], order: [0], data: { st: 'Todo' } });
    const t2 = makeNode({ id: 't2', name: 'T2', templateId: 'task', parentIds: ['p1'], order: [1], data: { st: 'Done' } });
    const t3 = makeNode({ id: 't3', name: 'T3', templateId: 'task', parentIds: ['p2'], order: [0], data: { st: 'Todo' } });
    const p1 = makeNode({ id: 'p1', name: 'P1', templateId: 'project', parentIds: ['root'], order: [1], data: { pn: 'Alpha' }, children: [t1, t2] });
    const p2 = makeNode({ id: 'p2', name: 'P2', templateId: 'project', parentIds: ['root'], order: [2], data: { pn: 'Beta' }, children: [t3] });
    const templates = [projectTemplate, taskTemplate, boardTemplate];

    const full = build([board, p1, p2], templates);
    expect(find(full.nodes, 'board')?.references?.queryMatchedNodeIds).toEqual(['t1', 't2', 't3']);

    const partial = build([board, p2], templates);
    expect(find(partial.nodes, 'board')?.references?.queryMatchedNodeIds).toEqual(['t3']);
  });

  it('terminates on cyclic parent graphs and reports paths without looping', () => {
    const a = makeNode({ id: 'A', name: 'A', templateId: 'task', parentIds: ['B'], order: [0] });
    const b = makeNode({ id: 'B', name: 'B', templateId: 'task', parentIds: ['A'], order: [0] });

    const { nodes } = build([a, b], [basicTemplate]);

    expect(nodes.map(n => n.id)).toEqual(['A', 'B']);
    expect(nodes[0].paths).toEqual([['B', 'A']]);
    expect(nodes[1].paths).toEqual([['A', 'B']]);
  });

  it('appends orphaned nodes after the roots with their own name as the only path', () => {
    const orphan = makeNode({ id: 'O', name: 'Orphan', templateId: 'task', parentIds: ['gone'], order: [0] });
    const root = makeNode({ id: 'R', name: 'Root', templateId: 'task', parentIds: ['root'], order: [0], children: [orphan] });

    const { nodes } = build([root], [basicTemplate]);

    expect(nodes.map(n => n.id)).toEqual(['R', 'O']);
    expect(nodes[1]).toEqual({ id: 'O', name: 'Orphan', template: 'Task', paths: [['Orphan']] });
  });

  it('reports a subtree scope when fewer nodes are exported than the tree holds', () => {
    const node = makeNode({ id: 'n', name: 'Node', templateId: 'task', parentIds: ['root'], order: [0] });

    const result = buildLlmCompactExport({ title: 'Partial', nodes: [node], templates: [basicTemplate], treeNodeCount: 5 });

    expect(result.meta.scope).toBe('subtree');
  });

  it('keeps query conditions readable and strips rule, field and template identifiers', () => {
    const projectTemplate = makeTemplate('project', 'Project', [{ id: 'pn', name: 'Project Name', type: 'text' }]);
    const taskTemplate = makeTemplate('task', 'Task', [{ id: 'st', name: 'Status', type: 'dropdown', options: ['Todo'] }]);
    const boardTemplate = makeTemplate('board', 'Board', [{ id: 'q', name: 'Cards', type: 'query' }]);
    const board = makeNode({
      id: 'board',
      name: 'Board',
      templateId: 'board',
      parentIds: ['root'],
      order: [0],
      data: {
        q: {
          queries: [
            {
              id: 'q1',
              targetTemplateId: 'task',
              rules: [
                { id: 'r1', type: 'field', fieldId: 'st', operator: 'equals', value: 'Todo' },
                {
                  id: 'r2',
                  type: 'ancestor',
                  relationTemplateId: 'project',
                  relationRules: [{ id: 'rr', fieldId: 'pn', operator: 'equals', value: 'Alpha' }],
                },
              ],
            },
            { id: 'q2', targetTemplateId: 'gone', rules: [{ id: 'r3', type: 'field', fieldId: 'missing', operator: 'equals', value: 'x' }] },
          ],
          displayColumns: { task: ['st'] },
          sortConfig: { task: { columnId: 'st', direction: 'asc' } },
        },
      },
    });

    const { nodes } = build([board], [projectTemplate, taskTemplate, boardTemplate]);
    const value = find(nodes, 'board')?.fields?.['Cards'].value;

    expect(value).toEqual([
      {
        targetTemplateName: 'Task',
        rules: [
          { fieldName: 'Status', operator: 'equals', value: 'Todo' },
          {
            type: 'ancestor',
            relationTemplateName: 'Project',
            conditions: [{ fieldName: 'Project Name', operator: 'equals', value: 'Alpha' }],
          },
        ],
      },
      {
        targetTemplateName: null,
        rules: [{ fieldName: null, operator: 'equals', value: 'x' }],
      },
    ]);
    const serialized = JSON.stringify(value);
    for (const key of ['"id"', '"fieldId"', '"targetTemplateId"', 'displayColumns', 'sortConfig']) {
      expect(serialized).not.toContain(key);
    }
  });

  it('keeps spreadsheet grid cells with evaluated values only on formula cells', () => {
    const template = makeTemplate('sheet', 'Sheet', [{ id: 'grid', name: 'Grid', type: 'spreadsheet' }]);
    const node = makeNode({
      id: 'n',
      name: 'Sheet',
      templateId: 'sheet',
      parentIds: ['root'],
      order: [0],
      data: {
        grid: [
          [{ value: '2', color: 'red' }, { value: '3' }, { value: '=A1*B1' }],
          [{ value: '=A1/0' }, { value: '' }, { value: '=SUM(A1:C1)' }],
        ],
      },
    });

    const { nodes } = build([node], [template]);
    const grid = find(nodes, 'n')?.fields?.['Grid'].value as { value: string; evaluatedValue?: unknown }[][];

    expect(grid).toEqual([
      [{ value: '2' }, { value: '3' }, { value: '=A1*B1', evaluatedValue: 6 }],
      [{ value: '=A1/0', evaluatedValue: null }, { value: '' }, { value: '=SUM(A1:C1)', evaluatedValue: 11 }],
    ]);
    expect(grid[0][0]).not.toHaveProperty('evaluatedValue');
    expect(grid[0][0]).not.toHaveProperty('color');
  });

  it('keeps chart labels and series names and strips column ids and styling', () => {
    const template = makeTemplate('chart', 'Chart', [{ id: 'data', name: 'Data', type: 'xy-chart' }]);
    const node = makeNode({
      id: 'n',
      name: 'Chart',
      templateId: 'chart',
      parentIds: ['root'],
      order: [0],
      data: {
        data: {
          xAxisLabel: 'Time (s)',
          columns: [
            { id: 'c1', name: 'Time', role: 'x' },
            { id: 'c2', name: 'Temp', role: 'y1', color: '#f00', showAverage: true },
            { id: 'c3', name: 'Temp', role: 'y2' },
          ],
          rows: [{ c1: '1', c2: '20', c3: '5' }, { c1: '2', c2: '21' }],
        },
      },
    });

    const { nodes } = build([node], [template]);
    const value = find(nodes, 'n')?.fields?.['Data'].value;

    expect(value).toEqual({
      xAxisLabel: 'Time (s)',
      series: [
        { name: 'Temp (c2)', axis: 'y1' },
        { name: 'Temp (c3)', axis: 'y2' },
      ],
      rows: [
        { Time: '1', 'Temp (c2)': '20', 'Temp (c3)': '5' },
        { Time: '2', 'Temp (c2)': '21', 'Temp (c3)': null },
      ],
    });
    const serialized = JSON.stringify(value);
    for (const key of ['"columns"', '"c1"', '#f00', 'showAverage', 'resolvedRows']) {
      expect(serialized).not.toContain(key);
    }
  });

  it('round-trips through JSON serialization without losing any content', () => {
    const template = makeTemplate('sheet', 'Sheet', [{ id: 'grid', name: 'Grid', type: 'spreadsheet' }]);
    const node = makeNode({
      id: 'n',
      name: 'Sheet',
      templateId: 'sheet',
      parentIds: ['root'],
      order: [0],
      data: { grid: [[{ value: '=1/0' }]] },
    });

    const result = build([node], [template]);

    expect(JSON.parse(JSON.stringify(result, null, 2))).toEqual(result);
  });

  it('never mutates the input nodes', () => {
    const child = makeNode({ id: 'c', name: 'Child', templateId: 'task', parentIds: ['a'], order: [0] });
    const root = makeNode({ id: 'a', name: 'Root', templateId: 'task', parentIds: ['root'], order: [0], children: [child] });
    const snapshot = JSON.stringify([root]);

    build([root], [basicTemplate]);

    expect(JSON.stringify([root])).toBe(snapshot);
  });
});
