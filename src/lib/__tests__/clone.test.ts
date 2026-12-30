import { describe, it, expect, vi } from 'vitest';
import { makeTree, describeTree, flatPlacements, assertInstancesConsistent, reachableIds } from './fixtures';
import { fakeDb } from './fake-db';
import { makeCtx } from './ctx';
import { fullCycle, executeOn, undoOn, redoOn, assertConsistencyInvariant, knownBug, performMaybe } from './harness';
import { pasteNodesAsClonesAction } from '@/lib/node-actions';

describe('Paste as Clone Actions', () => {
  // Tree with root A and root B
  const getStartingTree = () =>
    makeTree([
      {
        id: 'A',
        order: [0],
        children: [
          {
            id: 'A1',
            order: [0],
          },
        ],
      },
      {
        id: 'B',
        order: [1],
        children: [],
      },
    ]);

  it('paste-as-clone as child: adds node as clone under target', async () => {
    const startTree = getStartingTree();
    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'B', 'child', ['A1'], null);
    });

    const nodeB = memoryTree.tree.find((n) => n.id === 'B')!;
    expect(nodeB.children.map((c) => c.id)).toContain('A1');

    assertConsistencyInvariant(memoryTree);

    // Undo
    const undoneTrees = await undoOn([memoryTree], command);
    const undoneTree = undoneTrees.find((t) => t.id === startTree.id)!;
    expect(flatPlacements(undoneTree.tree)).toEqual(flatPlacements(startTree.tree));

    // Redo
    const redoneTrees = await redoOn([undoneTree], command);
    const redoneTree = redoneTrees.find((t) => t.id === startTree.id)!;
    expect(flatPlacements(redoneTree.tree)).toEqual(flatPlacements(memoryTree.tree));
  });

  it('paste-as-clone as sibling: adds node as clone next to target', async () => {
    // Tree: A -> A1. Target: A1, as: 'sibling', contextualParentId: 'A'
    const startTree = makeTree([
      {
        id: 'A',
        order: [0],
        children: [
          {
            id: 'A1',
            order: [0],
          },
        ],
      },
      {
        id: 'B',
        order: [1],
        children: [
          {
            id: 'B1',
            order: [0],
          },
        ],
      },
    ]);

    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'A1', 'sibling', ['B1'], 'A');
    });

    const nodeA = memoryTree.tree.find((n) => n.id === 'A')!;
    expect(nodeA.children.map((c) => c.id)).toEqual(['A1', 'B1']);
    assertConsistencyInvariant(memoryTree);

    // Undo
    const undoneTrees = await undoOn([memoryTree], command);
    const undoneTree = undoneTrees.find((t) => t.id === startTree.id)!;
    expect(flatPlacements(undoneTree.tree)).toEqual(flatPlacements(startTree.tree));

    // Redo
    const redoneTrees = await redoOn([undoneTree], command);
    const redoneTree = redoneTrees.find((t) => t.id === startTree.id)!;
    expect(flatPlacements(redoneTree.tree)).toEqual(flatPlacements(memoryTree.tree));
  });

  it('root-level paste-as-clone execute baseline: adds node as clone at root level successfully', async () => {
    const startTree = getStartingTree();
    // Paste A1 as sibling of B (at root level)
    const { memoryTree } = await fullCycle(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'B', 'sibling', ['A1'], null);
    });

    // In memory: A1 is at root level AND under A
    expect(memoryTree.tree.map((n) => n.id)).toContain('A1');
    const nodeA = memoryTree.tree.find((n) => n.id === 'A')!;
    expect(nodeA.children.map((c) => c.id)).toContain('A1');

    // DB and memory must agree on placement
    assertConsistencyInvariant(memoryTree);
    assertInstancesConsistent(memoryTree.tree);
  });

  /**
   * KNOWN BUG 2: paste-as-clone under the parent that already contains the node, then undo:
   * the original keeps its link to that parent in both memory and db.
   *
   * When pasting A1 as child of A (where A is already A1's parent):
   * During undo (pasteNodesAsClonesAction getUndoState / undo):
   * removeParentFromNode removes the parent link entirely!
   */
  it(
    'paste-as-clone under the parent that already contains the node, then undo: the original keeps its link to that parent in both memory and db',
    async () => {
      const startTree = getStartingTree();
      fakeDb.reset();
      fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);
      const ctx = makeCtx(startTree);

      // Paste A1 under A again (no-op)
      await pasteNodesAsClonesAction(ctx, 'A', 'child', ['A1'], null);

      expect(ctx.capturedCommands).toHaveLength(0);
      const a1Node = startTree.tree.find((n) => n.id === 'A')?.children.find((c) => c.id === 'A1');
      expect(a1Node?.parentIds, 'memory parentIds').toEqual(['A']);
      expect(fakeDb.records.get('A1')?.parentIds, 'db parentIds').toEqual(['A']);
      assertConsistencyInvariant(startTree);
    }
  );

  /**
   * KNOWN BUG 3: paste-as-clone at root level, then undo: must not throw
   * (currently the null parent reaches removeParentFromNode and fails validation)
   */
  it(
    'paste-as-clone at root level, then undo: must not throw (null parent reaches removeParentFromNode and fails validation)',
    async () => {
      const startTree = getStartingTree();
      // Paste A1 as sibling of B (at root level)
      const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
        await pasteNodesAsClonesAction(ctx, 'B', 'sibling', ['A1'], null);
      });

      // On undo, command.undo calls removeParentFromNode(u.nodeId, u.newParentId)
      await undoOn([memoryTree], command);
    }
  );

  it('paste-as-clone at root level, then undo: memory and fake DB equal original (root link removed, other parent stays, root siblings resequenced)', async () => {
    const startTree = getStartingTree();
    const originalDescribed = describeTree(startTree.tree);

    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'B', 'sibling', ['A1'], null);
    });

    const undoneTrees = await undoOn([memoryTree], command);
    const undoneTree = undoneTrees.find((t) => t.id === startTree.id)!;

    expect(describeTree(undoneTree.tree)).toEqual(originalDescribed);
    expect(fakeDb.records.get('A1')!.parentIds).toEqual(['A']);
    expect(fakeDb.records.get('A')!.order).toEqual([0]);
    expect(fakeDb.records.get('B')!.order).toEqual([1]);
    assertConsistencyInvariant(undoneTree);
  });

  /**
   * KNOWN BUG 8 (paste-as-clone version): paste-as-clone into its own descendant:
   * no node may disappear (reachableIds must still cover every node).
   */
  it(
    'paste-as-clone into its own descendant: refused with destructive toast, no command or DB call, all nodes reachable',
    async () => {
      const startTree = makeTree([
        {
          id: 'Parent',
          order: [0],
          children: [
            {
              id: 'Child',
              order: [0],
            },
          ],
        },
      ]);
      fakeDb.reset();
      fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);
      const beforeDescribe = describeTree(startTree.tree);
      const beforeDb = fakeDb.dbPlacements();
      const toast = vi.fn();

      const { command } = await performMaybe(startTree, async (ctx) => {
        await pasteNodesAsClonesAction(ctx, 'Child', 'child', ['Parent'], 'Parent');
      }, { toast });

      expect(command).toBeUndefined();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
      expect(describeTree(startTree.tree)).toEqual(beforeDescribe);
      expect(fakeDb.dbPlacements()).toEqual(beforeDb);
      expect(fakeDb.calls).toHaveLength(0);
      const reachable = reachableIds(startTree.tree);
      expect(reachable.has('Parent')).toBe(true);
      expect(reachable.has('Child')).toBe(true);
    }
  );

  it('pasting a node as clone into its own descendant leaves no half-applied state', async () => {
    const startTree = makeTree([
      {
        id: 'Parent',
        order: [0],
        children: [
          {
            id: 'Child',
            order: [0],
          },
        ],
      },
    ]);

    fakeDb.reset();
    fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);

    const beforeTreeSnapshot = JSON.parse(JSON.stringify(startTree.tree));
    const beforeDescribe = describeTree(beforeTreeSnapshot);
    const beforeFlat = flatPlacements(beforeTreeSnapshot);
    const beforeDbPlacements = fakeDb.dbPlacements();

    const { command } = await performMaybe(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'Child', 'child', ['Parent'], 'Parent');
    });
    expect(command).toBeUndefined();
    const memoryTree = startTree;

    expect(describeTree(memoryTree.tree), 'in-memory tree unchanged').toEqual(beforeDescribe);
    expect(flatPlacements(memoryTree.tree), 'in-memory tree unchanged').toEqual(beforeFlat);
    expect(fakeDb.dbPlacements(), 'fake db unchanged').toEqual(beforeDbPlacements);
    const reachable = reachableIds(memoryTree.tree);
    expect(reachable.has('Parent'), 'all nodes still reachable').toBe(true);
    expect(reachable.has('Child'), 'all nodes still reachable').toBe(true);
  });

  it('positive control: valid paste-as-clone on the same tree changes flatPlacements and dbPlacements', async () => {
    const startTree = makeTree([
      {
        id: 'Parent',
        order: [0],
        children: [
          {
            id: 'Child',
            order: [0],
          },
        ],
      },
    ]);

    fakeDb.reset();
    fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);

    const beforeTreeSnapshot = JSON.parse(JSON.stringify(startTree.tree));
    const beforeDescribe = describeTree(beforeTreeSnapshot);
    const beforeFlat = flatPlacements(beforeTreeSnapshot);
    const beforeDbPlacements = fakeDb.dbPlacements();

    // Valid clone: paste Child as sibling at root level
    const { memoryTree } = await fullCycle(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'Parent', 'sibling', ['Child'], null);
    });

    expect(describeTree(memoryTree.tree)).not.toEqual(beforeDescribe);
    expect(flatPlacements(memoryTree.tree)).not.toEqual(beforeFlat);
    expect(fakeDb.dbPlacements()).not.toEqual(beforeDbPlacements);
  });


  /**
   * KNOWN BUG 6b: paste-as-clone under the parent that already contains the node (execute + post, NO undo):
   * memory parentIds should equal db parentIds for A1.
   *
   * Observed values:
   * memory parentIds after paste: ['A', 'A']
   * db parentIds after paste: ['A']
   */
  it(
    'paste clone under own parent without undo: memory parentIds equals db parentIds',
    async () => {
      const startTree = getStartingTree();
      fakeDb.reset();
      fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);
      const ctx = makeCtx(startTree);

      await pasteNodesAsClonesAction(ctx, 'A', 'child', ['A1'], null);

      const a1InMemory = startTree.tree.find((n) => n.id === 'A')?.children.find((c) => c.id === 'A1');
      const a1InDb = fakeDb.records.get('A1');

      expect(a1InMemory?.parentIds, 'memory parentIds after paste').toEqual(a1InDb?.parentIds);
      expect(a1InMemory?.parentIds).toEqual(['A']);
    }
  );

  it('paste-as-clone as sibling when node is already a child of that parent (and root analogue): no-op preserves memory and DB', async () => {
    const startTree = getStartingTree();
    fakeDb.reset();
    fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);
    const ctx = makeCtx(startTree);

    // A1 is already under A; pasting A1 as sibling of A1 under A is a no-op
    await pasteNodesAsClonesAction(ctx, 'A1', 'sibling', ['A1'], 'A');
    expect(ctx.capturedCommands).toHaveLength(0);
    expect(fakeDb.records.get('A1')!.parentIds).toEqual(['A']);

    // Root-level analogue: A is already at root; pasting A as sibling of B at root is a no-op
    await pasteNodesAsClonesAction(ctx, 'B', 'sibling', ['A'], null);
    expect(ctx.capturedCommands).toHaveLength(0);
    expect(fakeDb.records.get('A')!.parentIds).toEqual(['root']);
    assertConsistencyInvariant(startTree);
  });

  it('sibling paste where following siblings must shift: contiguous orders after post, undo, and redo', async () => {
    const startTree = getStartingTree();
    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      // Paste A1 as sibling of A (at root, order 1; B must shift from 1 to 2)
      await pasteNodesAsClonesAction(ctx, 'A', 'sibling', ['A1'], null);
    });

    assertInstancesConsistent(memoryTree.tree);
    expect(memoryTree.tree.map((n) => n.id)).toEqual(['A', 'A1', 'B']);
    expect(memoryTree.tree.map((n) => n.order[n.parentIds.indexOf('root')])).toEqual([0, 1, 2]);
    assertConsistencyInvariant(memoryTree);

    const undoneTree = (await undoOn([memoryTree], command)).find((t) => t.id === startTree.id)!;
    assertInstancesConsistent(undoneTree.tree);
    expect(undoneTree.tree.map((n) => n.id)).toEqual(['A', 'B']);
    expect(undoneTree.tree.map((n) => n.order[0])).toEqual([0, 1]);
    assertConsistencyInvariant(undoneTree);

    const redoneTree = (await redoOn([undoneTree], command)).find((t) => t.id === startTree.id)!;
    assertInstancesConsistent(redoneTree.tree);
    expect(redoneTree.tree.map((n) => n.id)).toEqual(['A', 'A1', 'B']);
    assertConsistencyInvariant(redoneTree);
  });

  it('several nodes pasted as siblings at once: selection order preserved, no duplicate parent entries', async () => {
    const startTree = makeTree([
      { id: 'A', order: [0], children: [{ id: 'A1', order: [0] }, { id: 'A2', order: [1] }] },
      { id: 'B', order: [1] },
    ]);

    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      // Paste A2 then A1 (selection order) as siblings of B (at the end)
      await pasteNodesAsClonesAction(ctx, 'B', 'sibling', ['A2', 'A1'], null);
    });

    assertInstancesConsistent(memoryTree.tree);
    expect(memoryTree.tree.map((n) => n.id)).toEqual(['A', 'B', 'A2', 'A1']);
    expect(fakeDb.records.get('A2')!.parentIds).toEqual(['A', 'root']);
    expect(fakeDb.records.get('A1')!.parentIds).toEqual(['A', 'root']);
    assertConsistencyInvariant(memoryTree);

    const undoneTree = (await undoOn([memoryTree], command)).find((t) => t.id === startTree.id)!;
    assertInstancesConsistent(undoneTree.tree);
    expect(undoneTree.tree.map((n) => n.id)).toEqual(['A', 'B']);
    assertConsistencyInvariant(undoneTree);
  });

  it('clone of a node that already has two instances: all instances get the new parent in memory', async () => {
    const startTree = makeTree([
      {
        id: 'A',
        order: [0],
        children: [{ id: 'C', parentIds: ['A', 'B'], order: [0, 0] }],
      },
      {
        id: 'B',
        order: [1],
        children: [{ id: 'C', parentIds: ['A', 'B'], order: [0, 0] }],
      },
      { id: 'D', order: [2] },
    ]);

    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'D', 'child', ['C'], null);
    });

    assertInstancesConsistent(memoryTree.tree);
    const cUnderA = memoryTree.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!;
    const cUnderB = memoryTree.tree.find((n) => n.id === 'B')!.children.find((c) => c.id === 'C')!;
    const cUnderD = memoryTree.tree.find((n) => n.id === 'D')!.children.find((c) => c.id === 'C')!;
    expect(cUnderA.parentIds).toEqual(['A', 'B', 'D']);
    expect(cUnderB.parentIds).toEqual(['A', 'B', 'D']);
    expect(cUnderD.parentIds).toEqual(['A', 'B', 'D']);
    assertConsistencyInvariant(memoryTree);

    const undoneTree = (await undoOn([memoryTree], command)).find((t) => t.id === startTree.id)!;
    assertInstancesConsistent(undoneTree.tree);
    expect(undoneTree.tree.find((n) => n.id === 'A')!.children.find((c) => c.id === 'C')!.parentIds).toEqual(['A', 'B']);
    assertConsistencyInvariant(undoneTree);
  });

  it("child paste (as 'child') still appends at the end and undoes cleanly", async () => {
    const startTree = makeTree([
      { id: 'A', order: [0], children: [{ id: 'A1', order: [0] }] },
      { id: 'B', order: [1], children: [{ id: 'B1', order: [0] }] },
    ]);

    const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'B', 'child', ['A1'], null);
    });

    assertInstancesConsistent(memoryTree.tree);
    const bChildren = memoryTree.tree.find((n) => n.id === 'B')!.children;
    expect(bChildren.map((c) => c.id)).toEqual(['B1', 'A1']);
    assertConsistencyInvariant(memoryTree);

    const undoneTree = (await undoOn([memoryTree], command)).find((t) => t.id === startTree.id)!;
    assertInstancesConsistent(undoneTree.tree);
    expect(undoneTree.tree.find((n) => n.id === 'B')!.children.map((c) => c.id)).toEqual(['B1']);
    assertConsistencyInvariant(undoneTree);
  });

  it(
    'pasteNodesAsClonesAction with 3 nodes as sibling of a node with 2 following siblings shifts following siblings by 3 in memory and DB, and undo/redo round-trips',
    async () => {
      const startTree = makeTree([
        {
          id: 'Src',
          order: [0],
          children: [
            { id: 'S1', order: [0] },
            { id: 'S2', order: [1] },
            { id: 'S3', order: [2] },
          ],
        },
        { id: 'T', order: [1] },
        { id: 'F1', order: [2] },
        { id: 'F2', order: [3] },
      ]);

      const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
        await pasteNodesAsClonesAction(ctx, 'T', 'sibling', ['S1', 'S2', 'S3'], null);
      });

      expect(flatPlacements(memoryTree.tree)).toEqual(fakeDb.dbPlacements());
      assertConsistencyInvariant(memoryTree);

      const undoneTree = (await undoOn([memoryTree], command)).find((t) => t.id === startTree.id)!;
      expect(flatPlacements(undoneTree.tree)).toEqual(flatPlacements(startTree.tree));
      assertConsistencyInvariant(undoneTree);

      const redoneTree = (await redoOn([undoneTree], command)).find((t) => t.id === startTree.id)!;
      expect(flatPlacements(redoneTree.tree)).toEqual(flatPlacements(memoryTree.tree));
      assertConsistencyInvariant(redoneTree);
    }
  );

  it('mixed selection (one already under target parent, one not) as sibling and child: only new node cloned, undo/redo round-trips', async () => {
    const startTree = makeTree([
      { id: 'A', order: [0], children: [{ id: 'A1', order: [0] }] },
      { id: 'B', order: [1], children: [{ id: 'B1', order: [0] }] },
    ]);

    // Paste ['A1', 'B1'] as sibling of A1 under A (A1 is already under A, B1 is not)
    const { memoryTree: mSib, command: cmdSib } = await fullCycle(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'A1', 'sibling', ['A1', 'B1'], 'A');
    });
    expect(mSib.tree.find((n) => n.id === 'A')!.children.map((c) => c.id)).toEqual(['A1', 'B1']);
    expect(fakeDb.records.get('A1')!.parentIds).toEqual(['A']);
    expect(fakeDb.records.get('B1')!.parentIds).toEqual(['B', 'A']);
    assertConsistencyInvariant(mSib);

    const undoneSib = (await undoOn([mSib], cmdSib)).find((t) => t.id === startTree.id)!;
    expect(flatPlacements(undoneSib.tree)).toEqual(flatPlacements(startTree.tree));
    assertConsistencyInvariant(undoneSib);

    const redoneSib = (await redoOn([undoneSib], cmdSib)).find((t) => t.id === startTree.id)!;
    expect(flatPlacements(redoneSib.tree)).toEqual(flatPlacements(mSib.tree));
    assertConsistencyInvariant(redoneSib);

    // Paste ['A1', 'B1'] as child of A
    const { memoryTree: mChild, command: cmdChild } = await fullCycle(startTree, async (ctx) => {
      await pasteNodesAsClonesAction(ctx, 'A', 'child', ['A1', 'B1'], null);
    });
    expect(mChild.tree.find((n) => n.id === 'A')!.children.map((c) => c.id)).toEqual(['A1', 'B1']);
    expect(fakeDb.records.get('A1')!.parentIds).toEqual(['A']);
    expect(fakeDb.records.get('B1')!.parentIds).toEqual(['B', 'A']);
    assertConsistencyInvariant(mChild);

    const undoneChild = (await undoOn([mChild], cmdChild)).find((t) => t.id === startTree.id)!;
    expect(flatPlacements(undoneChild.tree)).toEqual(flatPlacements(startTree.tree));
    assertConsistencyInvariant(undoneChild);

    const redoneChild = (await redoOn([undoneChild], cmdChild)).find((t) => t.id === startTree.id)!;
    expect(flatPlacements(redoneChild.tree)).toEqual(flatPlacements(mChild.tree));
    assertConsistencyInvariant(redoneChild);
  });

  it.each([
    { label: 'child alone', as: 'child' as const, ids: ['C', 'C'], expectedAfterOrder: [3] },
    { label: 'child with another node', as: 'child' as const, ids: ['C', 'C', 'B1'], expectedAfterOrder: [3] },
    { label: 'sibling alone', as: 'sibling' as const, ids: ['C', 'C'], expectedAfterOrder: [4] },
    { label: 'sibling with another node', as: 'sibling' as const, ids: ['C', 'C', 'B1'], expectedAfterOrder: [5] },
  ])(
    'duplicate ids in nodeIdsToClone ($label): dedupes parent entry, DB call, and contiguous orders',
    async ({ as, ids, expectedAfterOrder }) => {
      const startTree = makeTree([
        { id: 'A', order: [0], children: [{ id: 'C', parentIds: ['A', 'B'], order: [0, 0] }] },
        { id: 'B', order: [1], children: [{ id: 'C', parentIds: ['A', 'B'], order: [0, 0] }, { id: 'B1', order: [1] }] },
        { id: 'Target', order: [2], children: [{ id: 'T1', order: [0] }] },
        { id: 'After', order: [3] },
      ]);

      const { memoryTree, command } = await fullCycle(startTree, async (ctx) => {
        await pasteNodesAsClonesAction(ctx, 'Target', as, ids, null);
      });

      const targetParent = as === 'child' ? 'Target' : 'root';
      const cInstance =
        as === 'child'
          ? memoryTree.tree.find((n) => n.id === 'Target')!.children.find((c) => c.id === 'C')!
          : memoryTree.tree.find((n) => n.id === 'C')!;
      expect.soft(cInstance.parentIds).toEqual(['A', 'B', targetParent]);

      const addParentCalls = fakeDb.calls.filter((c) => c.method === 'addParentToNode' && c.args[0] === 'C');
      expect.soft(addParentCalls).toHaveLength(1);
      expect.soft(fakeDb.records.get('After')!.order).toEqual(expectedAfterOrder);
      expect.soft(flatPlacements(memoryTree.tree)).toEqual(fakeDb.dbPlacements());

      const undone = (await undoOn([memoryTree], command)).find((t) => t.id === startTree.id)!;
      expect.soft(flatPlacements(undone.tree)).toEqual(flatPlacements(startTree.tree));

      const redone = (await redoOn([undone], command)).find((t) => t.id === startTree.id)!;
      expect.soft(flatPlacements(redone.tree)).toEqual(flatPlacements(memoryTree.tree));
    }
  );

  it('pasteNodesAsClonesAction when all selected nodes are already under target parent shows "Nothing to paste" toast with no command or DB call', async () => {
    const startTree = getStartingTree();
    fakeDb.reset();
    fakeDb.seedFromNodes(startTree.tree, startTree.id, startTree.userId);
    const toast = vi.fn();
    const ctx = makeCtx(startTree, { toast });

    await pasteNodesAsClonesAction(ctx, 'A', 'child', ['A1'], null);

    expect(ctx.capturedCommands).toHaveLength(0);
    expect(fakeDb.calls).toHaveLength(0);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'Nothing to paste: already under this parent' })
    );
  });
});

