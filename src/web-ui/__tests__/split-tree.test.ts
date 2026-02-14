import { describe, it, expect } from "vitest";
import { findNodeByPaneId, findParentNode, countLeaves, getAllPaneIds, isValidLayout } from "../src/panes/split-tree.js";
import type { TreeNode, LeafNode, SplitNode } from "../src/types.js";

function leaf(paneId: number, type: "terminal" | "claudio" = "terminal"): LeafNode {
  return { type, paneId, element: document.createElement("div") };
}

function split(direction: "horizontal" | "vertical", left: TreeNode, right: TreeNode): SplitNode {
  return { type: "split", direction, children: [left, right], element: document.createElement("div") };
}

describe("findNodeByPaneId", () => {
  it("returns null for null tree", () => {
    expect(findNodeByPaneId(null, 1)).toBeNull();
  });

  it("finds a leaf node", () => {
    const node = leaf(3);
    expect(findNodeByPaneId(node, 3)).toBe(node);
  });

  it("returns null for non-matching leaf", () => {
    expect(findNodeByPaneId(leaf(3), 5)).toBeNull();
  });

  it("finds a node in a split tree", () => {
    const target = leaf(2);
    const tree = split("horizontal", leaf(1), target);
    expect(findNodeByPaneId(tree, 2)).toBe(target);
  });

  it("finds a deeply nested node", () => {
    const target = leaf(4);
    const tree = split("horizontal", split("vertical", leaf(1), leaf(2)), split("vertical", leaf(3), target));
    expect(findNodeByPaneId(tree, 4)).toBe(target);
  });

  it("finds claudio pane type", () => {
    const claudio = leaf(5, "claudio");
    const tree = split("horizontal", leaf(1), claudio);
    expect(findNodeByPaneId(tree, 5)).toBe(claudio);
  });
});

describe("findParentNode", () => {
  it("returns null for null root", () => {
    expect(findParentNode(null, leaf(1))).toBeNull();
  });

  it("returns null for leaf root", () => {
    const node = leaf(1);
    expect(findParentNode(node, node)).toBeNull();
  });

  it("finds parent of left child", () => {
    const child = leaf(1);
    const root = split("horizontal", child, leaf(2));
    const result = findParentNode(root, child);
    expect(result?.parent).toBe(root);
    expect(result?.index).toBe(0);
  });

  it("finds parent of right child", () => {
    const child = leaf(2);
    const root = split("horizontal", leaf(1), child);
    const result = findParentNode(root, child);
    expect(result?.parent).toBe(root);
    expect(result?.index).toBe(1);
  });

  it("finds parent in nested tree", () => {
    const child = leaf(3);
    const inner = split("vertical", child, leaf(4));
    const root = split("horizontal", leaf(1), inner);
    const result = findParentNode(root, child);
    expect(result?.parent).toBe(inner);
    expect(result?.index).toBe(0);
  });
});

describe("countLeaves", () => {
  it("returns 0 for null", () => {
    expect(countLeaves(null)).toBe(0);
  });

  it("returns 1 for a leaf", () => {
    expect(countLeaves(leaf(1))).toBe(1);
  });

  it("counts leaves in a split", () => {
    expect(countLeaves(split("horizontal", leaf(1), leaf(2)))).toBe(2);
  });

  it("counts leaves in a deep tree", () => {
    const tree = split("horizontal", split("vertical", leaf(1), leaf(2)), split("vertical", leaf(3), leaf(4)));
    expect(countLeaves(tree)).toBe(4);
  });
});

describe("getAllPaneIds", () => {
  it("returns empty for null", () => {
    expect(getAllPaneIds(null)).toEqual([]);
  });

  it("returns single id for leaf", () => {
    expect(getAllPaneIds(leaf(42))).toEqual([42]);
  });

  it("returns all ids in order", () => {
    const tree = split("horizontal", leaf(1), split("vertical", leaf(2), leaf(3)));
    expect(getAllPaneIds(tree)).toEqual([1, 2, 3]);
  });
});

describe("isValidLayout", () => {
  it("rejects null", () => {
    expect(isValidLayout(null)).toBe(false);
  });

  it("accepts terminal leaf", () => {
    expect(isValidLayout({ type: "terminal" })).toBe(true);
  });

  it("accepts claudio leaf", () => {
    expect(isValidLayout({ type: "claudio" })).toBe(true);
  });

  it("accepts valid split", () => {
    expect(
      isValidLayout({
        type: "split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [{ type: "terminal" }, { type: "claudio" }],
      }),
    ).toBe(true);
  });

  it("rejects split with missing children", () => {
    expect(isValidLayout({ type: "split", direction: "horizontal", sizes: [50, 50], children: [] as any })).toBe(false);
  });
});
