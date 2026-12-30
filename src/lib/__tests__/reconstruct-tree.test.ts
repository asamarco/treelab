import { describe, it, expect } from "vitest";
import { produce } from "immer";
import { flattenTree, forEachInstance, reconstructTree, validateMoveTargets, findCloneParentConflict, getMoveTargetErrorMessage } from "@/lib/tree-draft-utils";
import { describeTree, makeNode } from "./fixtures";

describe("reconstructTree", () => {
  it("reconstructs and sorts a multi-level tree with clones and unsorted contextual orders", () => {
    // Deliberately unsorted input array and unsorted contextual order values
    const nodes = [
      // Root B (order 1) and Root A (order 0)
      makeNode({ id: "rootB", name: "Root B", parentIds: ["root"], order: [1] }),
      makeNode({ id: "rootA", name: "Root A", parentIds: ["root"], order: [0] }),

      // Children of rootA: a2 (order 1), a1 (order 0)
      makeNode({ id: "a2", name: "A2", parentIds: ["rootA"], order: [1] }),
      makeNode({ id: "a1", name: "A1", parentIds: ["rootA"], order: [0] }),

      // Grandchildren of a1: g2 (order 1), g1 (order 0)
      makeNode({ id: "g2", name: "G2", parentIds: ["a1"], order: [1] }),
      makeNode({ id: "g1", name: "G1", parentIds: ["a1"], order: [0] }),

      // Clone C under rootA (order 2), rootB (order 0), and a2 (order 0)
      // Notice: C has different contextual orders under each parent
      makeNode({
        id: "cloneC",
        name: "Clone C",
        parentIds: ["rootA", "rootB", "a2"],
        order: [2, 0, 0],
      }),

      // Child of cloneC: cChild2 (order 1), cChild1 (order 0)
      makeNode({ id: "cChild2", name: "C Child 2", parentIds: ["cloneC"], order: [1] }),
      makeNode({ id: "cChild1", name: "C Child 1", parentIds: ["cloneC"], order: [0] }),

      // Another child of rootB: b1 (order 1)
      makeNode({ id: "b1", name: "B1", parentIds: ["rootB"], order: [1] }),
    ];

    const reconstructed = reconstructTree(nodes);
    const described = describeTree(reconstructed as any);

    expect(described).toEqual([
      {
        id: "rootA",
        name: "Root A",
        order: 0,
        children: [
          {
            id: "a1",
            name: "A1",
            order: 0,
            children: [
              { id: "g1", name: "G1", order: 0, children: [] },
              { id: "g2", name: "G2", order: 1, children: [] },
            ],
          },
          {
            id: "a2",
            name: "A2",
            order: 1,
            children: [
              {
                id: "cloneC",
                name: "Clone C",
                order: 0,
                children: [
                  { id: "cChild1", name: "C Child 1", order: 0, children: [] },
                  { id: "cChild2", name: "C Child 2", order: 1, children: [] },
                ],
              },
            ],
          },
          {
            id: "cloneC",
            name: "Clone C",
            order: 2,
            children: [
              { id: "cChild1", name: "C Child 1", order: 0, children: [] },
              { id: "cChild2", name: "C Child 2", order: 1, children: [] },
            ],
          },
        ],
      },
      {
        id: "rootB",
        name: "Root B",
        order: 1,
        children: [
          {
            id: "cloneC",
            name: "Clone C",
            order: 0,
            children: [
              { id: "cChild1", name: "C Child 1", order: 0, children: [] },
              { id: "cChild2", name: "C Child 2", order: 1, children: [] },
            ],
          },
          { id: "b1", name: "B1", order: 1, children: [] },
        ],
      },
    ]);
  });

  it("throws 'Tree structure contains a cycle' on cyclic input", () => {
    const nodes = [
      makeNode({ id: "A", name: "A", parentIds: ["B"], order: [0] }),
      makeNode({ id: "B", name: "B", parentIds: ["A"], order: [0] }),
    ];
    expect(() => reconstructTree(nodes)).toThrow("Tree structure contains a cycle");
  });

  it("throws 'Tree structure contains a cycle' on self-parent", () => {
    const nodes = [makeNode({ id: "A", name: "A", parentIds: ["A"], order: [0] })];
    expect(() => reconstructTree(nodes)).toThrow("Tree structure contains a cycle");
  });

  it("does not throw on orphan node with missing parentId and returns reachable tree", () => {
    const nodes = [
      makeNode({ id: "rootA", name: "Root A", parentIds: ["root"], order: [0] }),
      makeNode({ id: "orphan", name: "Orphan", parentIds: ["missing-parent"], order: [0] }),
    ];
    const tree = reconstructTree(nodes) as any;
    expect(tree.map((n: any) => n.id)).toEqual(["rootA"]);
  });
});

describe("flattenTree", () => {
  it("maps one entry per id in depth-first key order, last instance wins, and handles empty tree", () => {
    expect(flattenTree([])).toEqual(new Map());

    const nodes = [
      makeNode({ id: "rootA", name: "Root A", parentIds: ["root"], order: [0] }),
      makeNode({ id: "rootB", name: "Root B", parentIds: ["root"], order: [1] }),
      makeNode({ id: "a1", name: "A1", parentIds: ["rootA"], order: [0] }),
      makeNode({ id: "cloneC", name: "Clone C", parentIds: ["rootA", "rootB", "a1"], order: [1, 0, 0] }),
      makeNode({ id: "cChild", name: "C Child", parentIds: ["cloneC"], order: [0] }),
    ];

    const tree = reconstructTree(nodes) as any;
    const map = flattenTree(tree);

    expect(Array.from(map.keys())).toEqual(["rootA", "a1", "cloneC", "cChild", "rootB"]);

    // Verify last-wins semantics: the entry for cloneC is the instance under rootB (the last visited in DFS)
    const rootB = tree.find((n: any) => n.id === "rootB");
    const lastCloneC = rootB.children.find((n: any) => n.id === "cloneC");
    expect(map.get("cloneC")).toBe(lastCloneC);
  });
});

describe("forEachInstance", () => {
  it("visits every instance including nested clones, passes parentNode (null at root), and ignores unknown id", () => {
    const nodes = [
      makeNode({ id: "rootA", name: "Root A", parentIds: ["root"], order: [0] }),
      makeNode({ id: "rootB", name: "Root B", parentIds: ["root"], order: [1] }),
      makeNode({ id: "a1", name: "A1", parentIds: ["rootA"], order: [0] }),
      makeNode({ id: "cloneC", name: "Clone C", parentIds: ["rootA", "rootB", "a1"], order: [1, 0, 0] }),
      makeNode({ id: "cChild", name: "C Child", parentIds: ["cloneC"], order: [0] }),
    ];

    const tree = reconstructTree(nodes) as any;

    const cloneCVisits: Array<{ id: string; parentId: string | null }> = [];
    forEachInstance(tree, "cloneC", (inst, parent) => {
      cloneCVisits.push({ id: inst.id, parentId: parent ? parent.id : null });
    });
    expect(cloneCVisits).toEqual([
      { id: "cloneC", parentId: "a1" },
      { id: "cloneC", parentId: "rootA" },
      { id: "cloneC", parentId: "rootB" },
    ]);

    const cChildVisits: Array<{ id: string; parentId: string | null }> = [];
    forEachInstance(tree, "cChild", (inst, parent) => {
      cChildVisits.push({ id: inst.id, parentId: parent ? parent.id : null });
    });
    expect(cChildVisits).toHaveLength(3);
    expect(cChildVisits.every((v) => v.parentId === "cloneC")).toBe(true);

    const rootVisits: Array<{ id: string; parentId: string | null }> = [];
    forEachInstance(tree, "rootA", (inst, parent) => {
      rootVisits.push({ id: inst.id, parentId: parent ? parent.id : null });
    });
    expect(rootVisits).toEqual([{ id: "rootA", parentId: null }]);

    const unknownVisits: string[] = [];
    forEachInstance(tree, "nonexistent", (inst) => {
      unknownVisits.push(inst.id);
    });
    expect(unknownVisits).toEqual([]);
  });

  it("mutates every instance inside produce() and leaves other nodes untouched", () => {
    const nodes = [
      makeNode({ id: "rootA", name: "Root A", parentIds: ["root"], order: [0] }),
      makeNode({ id: "rootB", name: "Root B", parentIds: ["root"], order: [1] }),
      makeNode({ id: "a1", name: "A1", parentIds: ["rootA"], order: [0] }),
      makeNode({ id: "cloneC", name: "Clone C", parentIds: ["rootA", "rootB", "a1"], order: [1, 0, 0] }),
    ];

    const tree = reconstructTree(nodes) as any;
    const updated = produce<any[]>(tree, (draft) => {
      forEachInstance(draft, "cloneC", (inst) => {
        inst.name = "Renamed Clone C";
      });
    });

    const names: string[] = [];
    forEachInstance(updated, "cloneC", (inst) => {
      names.push(inst.name);
    });
    expect(names).toEqual(["Renamed Clone C", "Renamed Clone C", "Renamed Clone C"]);

    const rootA = updated.find((n: any) => n.id === "rootA");
    expect(rootA.name).toBe("Root A");
    expect(rootA.children.find((n: any) => n.id === "a1").name).toBe("A1");
  });
});

describe("validateMoveTargets", () => {
  const buildFixture = () => {
    const nodes = [
      makeNode({ id: "rootA", name: "Root A", parentIds: ["root"], order: [0] }),
      makeNode({ id: "rootB", name: "Root B", parentIds: ["root"], order: [1] }),
      makeNode({ id: "a1", name: "A1", parentIds: ["rootA"], order: [0] }),
      makeNode({ id: "cloneC", name: "Clone C", parentIds: ["rootA", "rootB"], order: [1, 0] }),
      makeNode({ id: "cChild", name: "C Child", parentIds: ["cloneC"], order: [0] }),
      makeNode({ id: "cGrand", name: "C Grand", parentIds: ["cChild"], order: [0] }),
    ];
    return reconstructTree(nodes) as any;
  };

  it.each([
    {
      label: "self",
      moves: [{ nodeId: "rootA", targetNodeId: "rootA", position: "child" as const, targetContextualParentId: "rootA" }],
      checkTargetInSelection: true,
      expected: { ok: false, code: "target-in-descendants" },
    },
    {
      label: "direct child",
      moves: [{ nodeId: "rootA", targetNodeId: "a1", position: "child" as const, targetContextualParentId: "a1" }],
      checkTargetInSelection: true,
      expected: { ok: false, code: "target-in-descendants" },
    },
    {
      label: "deep descendant",
      moves: [{ nodeId: "rootA", targetNodeId: "cGrand", position: "child" as const, targetContextualParentId: "cGrand" }],
      checkTargetInSelection: true,
      expected: { ok: false, code: "target-in-descendants" },
    },
    {
      label: "descendant through a clone instance",
      moves: [{ nodeId: "rootB", targetNodeId: "cGrand", position: "child" as const, targetContextualParentId: "cGrand" }],
      checkTargetInSelection: true,
      expected: { ok: false, code: "target-in-descendants" },
    },
    {
      label: "root target",
      moves: [{ nodeId: "a1", targetNodeId: "rootB", position: "sibling" as const, targetContextualParentId: null }],
      checkTargetInSelection: true,
      expected: { ok: true },
    },
    {
      label: "sibling next to a selected node",
      moves: [{ nodeId: "a1", targetNodeId: "a1", position: "sibling" as const, targetContextualParentId: "rootA" }],
      checkTargetInSelection: true,
      expected: { ok: false, code: "target-in-selection" },
    },
    {
      label: "sibling next to an unselected node",
      moves: [{ nodeId: "a1", targetNodeId: "cloneC", position: "sibling" as const, targetContextualParentId: "rootA" }],
      checkTargetInSelection: true,
      expected: { ok: true },
    },
  ])("$label", ({ moves, checkTargetInSelection, expected }) => {
    const tree = buildFixture();
    expect(validateMoveTargets(moves, tree, { checkTargetInSelection })).toEqual(expected);
  });

  it("findCloneParentConflict returns conflicting node when already under target parent, else undefined", () => {
    const tree = buildFixture();
    expect(findCloneParentConflict(["a1", "cloneC"], "rootA", tree)?.id).toBe("a1");
    expect(findCloneParentConflict(["a1"], "rootB", tree)).toBeUndefined();
  });

  it("getMoveTargetErrorMessage returns distinct messages per code", () => {
    expect(getMoveTargetErrorMessage("target-in-descendants")).toContain("own descendants");
    expect(getMoveTargetErrorMessage("target-in-selection")).toContain("part of the selection");
  });
});
