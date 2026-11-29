// Converts the tree API response into @webcontainer/api's FileSystemTree for
// wc.mount(). Client-safe (no Node imports — runs in the browser).
import type { FileSystemTree } from "@webcontainer/api";
import type { TreeNode } from "@/app/lib/workspace/types";

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function convert(node: TreeNode): FileSystemTree[string] {
  if (node.kind === "directory") {
    const directory: Record<string, FileSystemTree[string]> = {};
    for (const [name, child] of Object.entries(node.children)) {
      directory[name] = convert(child);
    }
    return { directory };
  }
  if (node.encoding === "base64") {
    return { file: { contents: base64ToUint8Array(node.contents) } };
  }
  return { file: { contents: node.contents } };
}

export function toFileSystemTree(root: TreeNode): FileSystemTree {
  if (root.kind !== "directory") {
    throw new Error("tree root must be a directory");
  }
  const tree: FileSystemTree = {};
  for (const [name, child] of Object.entries(root.children)) {
    tree[name] = convert(child);
  }
  return tree;
}
