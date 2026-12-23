import { describe, it, expect, vi } from 'vitest';
import { makeTree, describeTree, flatPlacements, assertInstancesConsistent, defaultTemplate } from './fixtures';
import { fakeDb } from './fake-db';
import { makeCtx } from './ctx';
import { fullCycle, executeOn, undoOn, redoOn, assertConsistencyInvariant, knownBug } from './harness';
import {
  changeNodeTemplateAction,
  changeMultipleNodesTemplateAction,
  mapDataToTemplate,
  moveNodesAction,
} from '@/lib/node-actions';
import { Template } from '@/lib/types';

describe('Change Template Actions', () => {
  const template1: Template = {
    id: 't-1',
    name: 'Template 1',
    fields: [
      { id: 'f-common', name: 'common', type: 'text' },
      { id: 'f-extra1', name: 'extra1', type: 'text' },
    ],
    conditionalRules: [],
  };

  const template2: Template = {
    id: 't-2',
    name: 'Template 2',
    fields: [
      { id: 'f-common2', name: 'common', type: 'text' }, // same-named field 'common'
      { id: 'f-extra2', name: 'extra2', type: 'text' },
    ],
    conditionalRules: [],
  };

  // Tree with clone C under A and B, where C has descendant D
  const getStartingTree = () =>
    makeTree(
      [
        {
          id: 'A',
          templateId: 't-1',
          data: { 'f-common': 'Val A', 'f-extra1': 'Extra A' },
          children: [
            {
              id: 'C',
              templateId: 't-1',
              parentIds: ['A', 'B'],
              order: [0, 0],
              data: { 'f-common': 'Val C', 'f-extra1': 'Extra C' },
              children: [
                {
                  id: 'D',
                  templateId: 't-1',
                  parentIds: ['C'],
                  order: [0],
                  data: { 'f-common': 'Val D', 'f-extra1': 'Extra D' },
                },
              ],
            },
          ],
        },
        {
          id: 'B',
          templateId: 't-1',
          data: { 'f-common': 'Val B' },
          children: [
            {
              id: 'C',
              templateId: 't-1',
              parentIds: ['A', 'B'],
              order: [0, 0],
              data: { 'f-common': 'Val C', 'f-extra1': 'Extra C' },
              children: [
                {
                  id: 'D',
                  templateId: 't-1',
                  parentIds: ['C'],
                  order: [0],
                  data: { 'f-common': 'Val D', 'f-extra1': 'Extra D' },
                },
              ],
            },
          ],
        },
      ],
      'tree-1',
      'user-1',
      'Test Tree',
      [template1, template2]
    );

  it('change template of single node: updates templateId and transfers same-named fields', async () => {
    const startTree = getStartingTree();
    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await changeNodeTemplateAction(ctx, 'A', 't-2');
    });

    const nodeA = memoryTree.tree.find((n) => n.id === 'A')!;
    expect(nodeA.templateId).toBe('t-2');
    expect(nodeA.data['f-common2']).toBe('Val A');

    assertConsistencyInvariant(memoryTree);

    // Undo
    const undoneTrees = await undoOn([memoryTree], command);
    const undoneTree = undoneTrees.find((t) => t.id === startTree.id)!;
    expect(undoneTree.tree.find((n) => n.id === 'A')!.templateId).toBe('t-1');

    // Redo
    const redoneTrees = await redoOn([undoneTree], command);
    const redoneTree = redoneTrees.find((t) => t.id === startTree.id)!;
    expect(redoneTree.tree.find((n) => n.id === 'A')!.templateId).toBe('t-2');
  });

  it('template change on several non-clone nodes: updates templateId and data on all selected nodes', async () => {
    const startTree = getStartingTree();
    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await changeMultipleNodesTemplateAction(ctx, ['A_root', 'B_root'], 't-2');
    });

    const nodeA = memoryTree.tree.find((n) => n.id === 'A')!;
    const nodeB = memoryTree.tree.find((n) => n.id === 'B')!;
    expect(nodeA.templateId).toBe('t-2');
    expect(nodeA.data['f-common2']).toBe('Val A');
    expect(nodeB.templateId).toBe('t-2');
    expect(nodeB.data['f-common2']).toBe('Val B');

    assertConsistencyInvariant(memoryTree);

    // Undo
    const undoneTrees = await undoOn([memoryTree], command);
    const undoneTree = undoneTrees.find((t) => t.id === startTree.id)!;
    expect(undoneTree.tree.find((n) => n.id === 'A')!.templateId).toBe('t-1');
    expect(undoneTree.tree.find((n) => n.id === 'B')!.templateId).toBe('t-1');
  });

  it(
    'template change on a descendant of a clone: asserts name and data preserved across all clone branches (findNodeAndParentInDraft only updates first instance)',
    async () => {
    const startTree = getStartingTree();
    // D is a child of clone C (so D appears under A->C and B->C)
    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await changeNodeTemplateAction(ctx, 'D', 't-2');
    });

    const instanceUnderA = memoryTree.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!.children.find((d) => d.id === 'D')!;
    const instanceUnderB = memoryTree.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!.children.find((d) => d.id === 'D')!;

    // Both instances in memory must reflect the change
    expect(instanceUnderA.templateId, 'templateId of the instance under A').toBe('t-2');
    expect(instanceUnderA.data['f-common2']).toBe('Val D');
    expect(instanceUnderB.templateId, 'templateId of the instance under B').toBe('t-2');
    expect(instanceUnderB.data['f-common2']).toBe('Val D');

    assertConsistencyInvariant(memoryTree);
    assertInstancesConsistent(memoryTree.tree);

    // Undo
    const undoneTrees = await undoOn([memoryTree], command);
    const undoneTree = undoneTrees.find((t) => t.id === startTree.id)!;
    const undoneUnderA = undoneTree.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!.children.find((d) => d.id === 'D')!;
    expect(undoneUnderA.templateId).toBe('t-1');
    expect(undoneUnderA.data['f-common']).toBe('Val D');
  });

  /**
   * KNOWN BUG 4a: after changeNodeTemplateAction on a clone C, all instances of C are consistent
   * (currently findNodeAndParentInDraft only updates the first instance found in draft).
   */
  it(
    '(a) after changeNodeTemplateAction on clone C, all instances of C are consistent (assertInstancesConsistent)',
    async () => {
      const startTree = getStartingTree();
      const { memoryTree } = await fullCycle(startTree, async (ctx) => {
        await changeNodeTemplateAction(ctx, 'C', 't-2');
      });

      assertInstancesConsistent(memoryTree.tree);
    }
  );

  /**
   * KNOWN BUG 4b: after changeNodeTemplateAction on clone C AND then moving an unrelated node,
   * the new templateId and data are present in every instance of C.
   */
  it(
    '(b) after template change on clone C and moving unrelated node, new templateId and data are present in every instance of C',
    async () => {
      const startTree = getStartingTree();
      const { memoryTree } = await fullCycle(startTree, async (ctx) => {
        await changeNodeTemplateAction(ctx, 'C', 't-2');
      });

      const { memoryTree: treeAfterMove } = await fullCycle(memoryTree, async (ctx) => {
        await moveNodesAction(ctx, [
          {
            nodeId: 'B',
            targetNodeId: 'start',
            position: 'sibling',
            sourceContextualParentId: null,
            targetContextualParentId: null,
          },
        ]);
      });

      const instanceUnderA = treeAfterMove.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!;
      const instanceUnderB = treeAfterMove.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!;
      const ids = [instanceUnderA.templateId, instanceUnderB.templateId];

      expect(ids, 'templateIds of all instances of C after move').toEqual(['t-2', 't-2']);
    }
  );

  it('changeNodeTemplateAction on clone C: writes templateId to fake DB on post', async () => {
    const startTree = getStartingTree();
    await fullCycle(startTree, async (ctx) => {
      await changeNodeTemplateAction(ctx, 'C', 't-2');
    });

    const record = fakeDb.records.get('C');
    expect(record, 'record C exists in fake db').toBeDefined();
    expect(record!.templateId, 'db templateId').toBe('t-2');
  });

  /**
   * KNOWN BUG 5: changeMultipleNodesTemplateAction on a clone:
   * old and new templates share a field name, with data in that field.
   * Fake DB must preserve the same-named field value, but currently writes data as {}.
   */
  it(
    'changeMultipleNodesTemplateAction on a clone: preserves same-named field data in fake DB',
    async () => {
      const startTree = getStartingTree();
      fakeDb.reset();
      fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);

      const reloadActiveTree = vi.fn(async () => {});
      const executeCommand = vi.fn(async () => {});
      const ctx = makeCtx(startTree, { reloadActiveTree, executeCommand });

      await changeMultipleNodesTemplateAction(ctx, ['C_A'], 't-2');

      expect(reloadActiveTree).toHaveBeenCalledTimes(1);
      expect(executeCommand).not.toHaveBeenCalled();
      const record = fakeDb.records.get('C');
      expect(record, 'record C exists in fake db').toBeDefined();
      expect(record!.templateId, 'templateId was written').toBe('t-2');
      expect(record!.data['f-common2'], 'same-named field data preserved').toBe('Val C');
    }
  );

  it('control case: changeMultipleNodesTemplateAction on a NON-clone node preserves same-named field data', async () => {
    const startTree = getStartingTree();
    // Using fullCycle which executes the command and posts it to fakeDb
    const { memoryTree } = await fullCycle(startTree, async (ctx) => {
      await changeMultipleNodesTemplateAction(ctx, ['A_root'], 't-2');
    });

    const record = fakeDb.records.get('A');
    expect(record, 'record A exists in fake db').toBeDefined();
    expect(record!.templateId, 'templateId was written').toBe('t-2');
    expect(record!.data['f-common2'], 'same-named field data preserved').toBe('Val A');
  });
  /**
   * KNOWN BUG 4c: after template change on clone C, moving a third unrelated root node D
   * also causes C to revert across all instances because reconstructTree flattens the tree
   * into an allNodesMap where the second stale instance overwrites the updated first instance.
   */
  it(
    '(c) after template change on clone C and moving unrelated node D, all instances of C have the new templateId',
    async () => {
      // Tree with roots A, B, and unrelated root D
      // C is a cloned child under A and B
      const treeWithUnrelatedRoot = makeTree(
        [
          {
            id: 'A',
            templateId: 't-1',
            data: { 'f-common': 'Val A', 'f-extra1': 'Extra A' },
            children: [
              {
                id: 'C',
                templateId: 't-1',
                parentIds: ['A', 'B'],
                order: [0, 0],
                data: { 'f-common': 'Val C', 'f-extra1': 'Extra C' },
              },
            ],
          },
          {
            id: 'B',
            templateId: 't-1',
            data: { 'f-common': 'Val B' },
            children: [
              {
                id: 'C',
                templateId: 't-1',
                parentIds: ['A', 'B'],
                order: [0, 0],
                data: { 'f-common': 'Val C', 'f-extra1': 'Extra C' },
              },
            ],
          },
          {
            id: 'D',
            templateId: 't-1',
            order: [2],
            data: { 'f-common': 'Val D' },
          },
        ],
        'tree-1',
        'user-1',
        'Test Tree',
        [template1, template2]
      );

      const { memoryTree } = await fullCycle(treeWithUnrelatedRoot, async (ctx) => {
        await changeNodeTemplateAction(ctx, 'C', 't-2');
      });

      // Move unrelated root D to start of root list
      const { memoryTree: treeAfterMove } = await fullCycle(memoryTree, async (ctx) => {
        await moveNodesAction(ctx, [
          {
            nodeId: 'D',
            targetNodeId: 'start',
            position: 'sibling',
            sourceContextualParentId: null,
            targetContextualParentId: null,
          },
        ]);
      });

      const instanceUnderA = treeAfterMove.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!;
      const instanceUnderB = treeAfterMove.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!;
      const ids = [instanceUnderA.templateId, instanceUnderB.templateId];

      expect(ids, 'templateIds of all instances of C after unrelated move').toEqual(['t-2', 't-2']);
    }
  );

  it('changeNodeTemplateAction on clone C: undo and redo update all instances and preserve memory == fake DB invariant', async () => {
    const startTree = getStartingTree();
    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await changeNodeTemplateAction(ctx, 'C', 't-2');
    });

    assertInstancesConsistent(memoryTree.tree);
    const cAfterExecA = memoryTree.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!;
    const cAfterExecB = memoryTree.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!;
    expect(cAfterExecA.templateId).toBe('t-2');
    expect(cAfterExecB.templateId).toBe('t-2');
    expect(cAfterExecA.data).toEqual({ 'f-common2': 'Val C' });
    expect(cAfterExecB.data).toEqual({ 'f-common2': 'Val C' });
    assertConsistencyInvariant(memoryTree);

    // Undo
    const undoneTrees = await undoOn([memoryTree], command);
    const undoneTree = undoneTrees.find((t) => t.id === startTree.id)!;
    assertInstancesConsistent(undoneTree.tree);
    const cAfterUndoA = undoneTree.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!;
    const cAfterUndoB = undoneTree.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!;
    expect(cAfterUndoA.templateId).toBe('t-1');
    expect(cAfterUndoB.templateId).toBe('t-1');
    expect(cAfterUndoA.data).toEqual({ 'f-common': 'Val C', 'f-extra1': 'Extra C' });
    expect(cAfterUndoB.data).toEqual({ 'f-common': 'Val C', 'f-extra1': 'Extra C' });
    assertConsistencyInvariant(undoneTree);

    // Redo
    const redoneTrees = await redoOn([undoneTree], command);
    const redoneTree = redoneTrees.find((t) => t.id === startTree.id)!;
    assertInstancesConsistent(redoneTree.tree);
    const cAfterRedoA = redoneTree.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!;
    const cAfterRedoB = redoneTree.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!;
    expect(cAfterRedoA.templateId).toBe('t-2');
    expect(cAfterRedoB.templateId).toBe('t-2');
    expect(cAfterRedoA.data).toEqual({ 'f-common2': 'Val C' });
    expect(cAfterRedoB.data).toEqual({ 'f-common2': 'Val C' });
    assertConsistencyInvariant(redoneTree);
  });

  it('changeNodeTemplateAction on three-instance clone C (middle instance changed): updates all three instances', async () => {
    const t1 = {
      id: 't-1',
      name: 'Template 1',
      fields: [{ id: 'f-common', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const t2 = {
      id: 't-2',
      name: 'Template 2',
      fields: [{ id: 'f-common2', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const threeCloneTree = makeTree(
      [
        {
          id: 'A',
          templateId: 't-1',
          children: [{ id: 'C', templateId: 't-1', parentIds: ['A', 'B', 'D'], order: [0, 0, 0], data: { 'f-common': 'Val C' } }],
        },
        {
          id: 'B',
          templateId: 't-1',
          children: [{ id: 'C', templateId: 't-1', parentIds: ['A', 'B', 'D'], order: [0, 0, 0], data: { 'f-common': 'Val C' } }],
        },
        {
          id: 'D',
          templateId: 't-1',
          children: [{ id: 'C', templateId: 't-1', parentIds: ['A', 'B', 'D'], order: [0, 0, 0], data: { 'f-common': 'Val C' } }],
        },
      ],
      'tree-1',
      'user-1',
      'Three Clone Tree',
      [t1, t2]
    );

    const { memoryTree } = await fullCycle(threeCloneTree, async (ctx) => {
      await changeNodeTemplateAction(ctx, 'C', 't-2');
    });

    assertInstancesConsistent(memoryTree.tree);
    for (const parentId of ['A', 'B', 'D']) {
      const inst = memoryTree.tree.find((n) => n.id === parentId)!.children.find((c) => c.id === 'C')!;
      expect(inst.templateId).toBe('t-2');
      expect(inst.data).toEqual({ 'f-common2': 'Val C' });
    }
  });

  it('changeMultipleNodesTemplateAction on mixed selection (one clone, one plain node) preserves same-named data in fake DB', async () => {
    const startTree = getStartingTree();
    fakeDb.reset();
    fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);

    const reloadActiveTree = vi.fn(async () => {});
    const ctx = makeCtx(startTree, { reloadActiveTree });

    await changeMultipleNodesTemplateAction(ctx, ['C_A', 'A_root'], 't-2');

    expect(reloadActiveTree).toHaveBeenCalledTimes(1);
    expect(fakeDb.records.get('C')!.templateId).toBe('t-2');
    expect(fakeDb.records.get('C')!.data['f-common2']).toBe('Val C');
    expect(fakeDb.records.get('A')!.templateId).toBe('t-2');
    expect(fakeDb.records.get('A')!.data['f-common2']).toBe('Val A');
  });

  it('changeNodeTemplateAction regenerates stored name from new template in memory (all clone instances) and fake DB, and restores on undo/redo', async () => {
    const tOld = {
      id: 't-old',
      name: 'Old',
      nameTemplate: 'Old: {Common}',
      fields: [{ id: 'f-old', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const tNew = {
      id: 't-new',
      name: 'New',
      nameTemplate: 'New: {Common}',
      fields: [{ id: 'f-new', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const startTree = makeTree(
      [
        {
          id: 'A',
          name: 'Old: Val A',
          templateId: 't-old',
          data: { 'f-old': 'Val A' },
          children: [
            {
              id: 'C',
              name: 'Old: Val C',
              templateId: 't-old',
              parentIds: ['A', 'B'],
              order: [0, 0],
              data: { 'f-old': 'Val C' },
            },
          ],
        },
        {
          id: 'B',
          name: 'Old: Val B',
          templateId: 't-old',
          data: { 'f-old': 'Val B' },
          children: [
            {
              id: 'C',
              name: 'Old: Val C',
              templateId: 't-old',
              parentIds: ['A', 'B'],
              order: [0, 0],
              data: { 'f-old': 'Val C' },
            },
          ],
        },
      ],
      'tree-1',
      'user-1',
      'Name Test Tree',
      [tOld, tNew]
    );

    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await changeNodeTemplateAction(ctx, 'C', 't-new');
    });
    expect(memoryTree.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!.name).toBe('New: Val C');
    expect(memoryTree.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!.name).toBe('New: Val C');
    expect(fakeDb.records.get('C')!.name).toBe('New: Val C');
    assertConsistencyInvariant(memoryTree);

    const undone = (await undoOn([memoryTree], command)).find((t) => t.id === startTree.id)!;
    expect(undone.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!.name).toBe('Old: Val C');
    expect(undone.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!.name).toBe('Old: Val C');
    expect(fakeDb.records.get('C')!.name).toBe('Old: Val C');
    assertConsistencyInvariant(undone);

    const redone = (await redoOn([undone], command)).find((t) => t.id === startTree.id)!;
    expect(redone.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!.name).toBe('New: Val C');
    expect(fakeDb.records.get('C')!.name).toBe('New: Val C');
    assertConsistencyInvariant(redone);
  });

  it('changeMultipleNodesTemplateAction normal multi-selection regenerates stored name in memory and fake DB, and restores on undo', async () => {
    const tOld = {
      id: 't-old',
      name: 'Old',
      nameTemplate: 'Old: {Common}',
      fields: [{ id: 'f-old', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const tNew = {
      id: 't-new',
      name: 'New',
      nameTemplate: 'New: {Common}',
      fields: [{ id: 'f-new', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const startTree = makeTree(
      [
        { id: 'A', name: 'Old: Val A', templateId: 't-old', data: { 'f-old': 'Val A' } },
        { id: 'D', name: 'Old: Val D', templateId: 't-old', data: { 'f-old': 'Val D' } },
      ],
      'tree-1',
      'user-1',
      'Name Test Tree',
      [tOld, tNew]
    );

    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await changeMultipleNodesTemplateAction(ctx, ['A_root', 'D_root'], 't-new');
    });
    expect(memoryTree.tree.find((n) => n.id === 'A')!.name).toBe('New: Val A');
    expect(memoryTree.tree.find((n) => n.id === 'D')!.name).toBe('New: Val D');
    expect(fakeDb.records.get('A')!.name).toBe('New: Val A');
    expect(fakeDb.records.get('D')!.name).toBe('New: Val D');
    assertConsistencyInvariant(memoryTree);

    const undone = (await undoOn([memoryTree], command)).find((t) => t.id === startTree.id)!;
    expect(undone.tree.find((n) => n.id === 'A')!.name).toBe('Old: Val A');
    expect(undone.tree.find((n) => n.id === 'D')!.name).toBe('Old: Val D');
    assertConsistencyInvariant(undone);
  });

  it('changeMultipleNodesTemplateAction clone branch regenerates stored name in fake DB payload', async () => {
    const tOld = {
      id: 't-old',
      name: 'Old',
      nameTemplate: 'Old: {Common}',
      fields: [{ id: 'f-old', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const tNew = {
      id: 't-new',
      name: 'New',
      nameTemplate: 'New: {Common}',
      fields: [{ id: 'f-new', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const startTree = makeTree(
      [
        {
          id: 'A',
          name: 'Old: Val A',
          templateId: 't-old',
          data: { 'f-old': 'Val A' },
          children: [
            { id: 'C', name: 'Old: Val C', templateId: 't-old', parentIds: ['A', 'B'], order: [0, 0], data: { 'f-old': 'Val C' } },
          ],
        },
        {
          id: 'B',
          name: 'Old: Val B',
          templateId: 't-old',
          data: { 'f-old': 'Val B' },
          children: [
            { id: 'C', name: 'Old: Val C', templateId: 't-old', parentIds: ['A', 'B'], order: [0, 0], data: { 'f-old': 'Val C' } },
          ],
        },
      ],
      'tree-1',
      'user-1',
      'Name Test Tree',
      [tOld, tNew]
    );
    fakeDb.reset();
    fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);
    const reloadActiveTree = vi.fn(async () => {});
    const ctx = makeCtx(startTree, { reloadActiveTree });

    await changeMultipleNodesTemplateAction(ctx, ['C_A'], 't-new');
    expect(fakeDb.records.get('C')!.name).toBe('New: Val C');
  });

  it('changeMultipleNodesTemplateAction anonymous branch regenerates stored name for plain node and all clone instances', async () => {
    const tOld = {
      id: 't-old',
      name: 'Old',
      nameTemplate: 'Old: {Common}',
      fields: [{ id: 'f-old', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const tNew = {
      id: 't-new',
      name: 'New',
      nameTemplate: 'New: {Common}',
      fields: [{ id: 'f-new', name: 'Common', type: 'text' as const }],
      conditionalRules: [],
    };
    const startTree = makeTree(
      [
        {
          id: 'A',
          name: 'Old: Val A',
          templateId: 't-old',
          data: { 'f-old': 'Val A' },
          children: [
            { id: 'C', name: 'Old: Val C', templateId: 't-old', parentIds: ['A', 'B'], order: [0, 0], data: { 'f-old': 'Val C' } },
          ],
        },
        {
          id: 'B',
          name: 'Old: Val B',
          templateId: 't-old',
          data: { 'f-old': 'Val B' },
          children: [
            { id: 'C', name: 'Old: Val C', templateId: 't-old', parentIds: ['A', 'B'], order: [0, 0], data: { 'f-old': 'Val C' } },
          ],
        },
      ],
      'tree-1',
      'user-1',
      'Name Test Tree',
      [tOld, tNew]
    );

    let capturedCmd: any;
    const ctx = makeCtx(startTree, {
      currentUser: null,
      reloadActiveTree: async () => {},
      executeCommand: vi.fn(async (cmd) => {
        capturedCmd = cmd;
      }),
    });
    await changeMultipleNodesTemplateAction(ctx, ['A_root', 'C_A'], 't-new');
    expect(capturedCmd).toBeDefined();
    const [memoryTree] = await executeOn([startTree], capturedCmd);

    expect(memoryTree.tree.find((n) => n.id === 'A')!.name).toBe('New: Val A');
    expect(memoryTree.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!.name).toBe('New: Val C');
    expect(memoryTree.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!.name).toBe('New: Val C');
  });

  it('changeMultipleNodesTemplateAction clone branch skips ids missing from the in-memory tree', async () => {
    const startTree = getStartingTree();
    fakeDb.reset();
    fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);
    // Seed a real DB record for 'MISSING' that is NOT in startTree.tree
    fakeDb.records.set('MISSING', {
      id: 'MISSING',
      name: 'Keep Me',
      templateId: 't-1',
      data: { 'f-common': 'Keep Data' },
      isStarred: false,
      userId: startTree.userId,
      treeId: startTree.id,
      parentIds: ['root'],
      order: [99],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const reloadActiveTree = vi.fn(async () => {});
    const ctx = makeCtx(startTree, { reloadActiveTree });

    await changeMultipleNodesTemplateAction(ctx, ['C_A', 'MISSING_root'], 't-2');

    expect.soft(fakeDb.records.get('MISSING')!.data).toEqual({ 'f-common': 'Keep Data' });
    expect.soft(fakeDb.records.get('MISSING')!.templateId).toBe('t-1');
    expect.soft(fakeDb.records.get('MISSING')!.name).toBe('Keep Me');
    const batchCalls = fakeDb.calls.filter((c) => c.method === 'batchUpdateNodes');
    expect(batchCalls).toHaveLength(1);
    const sentIds = (batchCalls[0].args[0] as Array<{ id: string }>).map((u) => u.id);
    expect.soft(sentIds).toEqual(['C']);
  });
});

describe('mapDataToTemplate', () => {
  const makeTpl = (id: string, fields: Array<{ id: string; name: string; type: any }>) => ({
    id,
    name: id,
    fields,
    conditionalRules: [],
  });

  it('copies same-named fields when types are equal or both text-like, drops incompatible types, and keeps same exotic type', () => {
    const oldTpl = makeTpl('old', [
      { id: 'o1', name: 'Title', type: 'text' },
      { id: 'o2', name: 'Notes', type: 'textarea' },
      { id: 'o3', name: 'Status', type: 'dropdown' },
      { id: 'o4', name: 'Board', type: 'kanban' },
      { id: 'o5', name: 'Schedule', type: 'calendar' },
    ]);
    const newTpl = makeTpl('new', [
      { id: 'n1', name: 'Title', type: 'textarea' }, // text -> textarea (text-like)
      { id: 'n2', name: 'Notes', type: 'dynamic-dropdown' }, // textarea -> dynamic-dropdown (text-like)
      { id: 'n3', name: 'Status', type: 'kanban' }, // dropdown -> kanban (incompatible!)
      { id: 'n4', name: 'Board', type: 'kanban' }, // kanban -> kanban (same exotic type)
      { id: 'n5', name: 'Schedule', type: 'text' }, // calendar -> text (incompatible!)
    ]);

    const mapped = mapDataToTemplate(oldTpl, newTpl, {
      o1: 'Hello',
      o2: 'Some notes',
      o3: 'Open',
      o4: { col: 'Todo' },
      o5: '2026-01-01',
    });

    expect(mapped).toEqual({
      n1: 'Hello',
      n2: 'Some notes',
      n4: { col: 'Todo' },
    });
  });
});
