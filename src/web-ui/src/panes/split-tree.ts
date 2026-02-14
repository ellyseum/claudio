import type { TreeNode, LeafNode, SplitNode, SerializedLayout } from "../types.js";

/** Find a leaf node by pane ID. */
export function findNodeByPaneId(node: TreeNode | null, paneId: number): LeafNode | null {
  if (!node) return null;
  if (node.type === "terminal" || node.type === "claudio") {
    return node.paneId === paneId ? node : null;
  }
  return findNodeByPaneId(node.children[0], paneId) || findNodeByPaneId(node.children[1], paneId);
}

/** Find the parent split node containing a target node. */
export function findParentNode(
  root: TreeNode | null,
  target: TreeNode,
): { parent: SplitNode; index: 0 | 1 } | null {
  if (!root || root.type !== "split") return null;
  if (root.children[0] === target) return { parent: root, index: 0 };
  if (root.children[1] === target) return { parent: root, index: 1 };
  return findParentNode(root.children[0], target) || findParentNode(root.children[1], target);
}

/** Count all leaf nodes in the tree. */
export function countLeaves(node: TreeNode | null): number {
  if (!node) return 0;
  if (node.type === "terminal" || node.type === "claudio") return 1;
  return countLeaves(node.children[0]) + countLeaves(node.children[1]);
}

/** Get all pane IDs from the tree. */
export function getAllPaneIds(node: TreeNode | null): number[] {
  if (!node) return [];
  if (node.type === "terminal" || node.type === "claudio") return [node.paneId];
  return [...getAllPaneIds(node.children[0]), ...getAllPaneIds(node.children[1])];
}

/** Validate that a serialized layout is structurally sound. */
export function isValidLayout(layout: SerializedLayout | null): boolean {
  if (!layout) return false;
  if (layout.type === "terminal" || layout.type === "claudio") return true;
  if (layout.type !== "split") return false;
  if (!layout.direction || !layout.children || layout.children.length !== 2) return false;
  return isValidLayout(layout.children[0]) && isValidLayout(layout.children[1]);
}
