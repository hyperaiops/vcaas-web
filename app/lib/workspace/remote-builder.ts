// Remote workspace tree builder (PiWorker bridge file source).
//
// The web IDE holds no workspace volume of its own: the single source of truth
// is the agent pod's Longhorn PVC, served by the PiWorker bridge. This module
// builds the same BuiltTree shape as builder.ts from the bridge's metadata
// tree (/v1/tree) plus on-demand content fetches (/v1/files).
//
// Revision: identical framing to the on-disk builder — dirs feed
// "D\0{path}\0", files feed "F\0{path}\0{len}\0{contents}" — except the bridge
// only exposes each file's sha256 hash, not its bytes, at metadata time, so
// the file record feeds the hex digest in place of raw contents. The result is
// still a stable, content-derived revision that changes iff any path, size or
// content changes.

import "server-only";
import crypto from "node:crypto";
import type { AgentHandle, TreeEntry } from "@/app/lib/bridge/k8s";
import { fetchFileContents } from "@/app/lib/bridge/k8s";
import type { TreeNode, WorkspaceLimits } from "./types";
import { getWorkspaceLimits } from "./limits";
import { WorkspaceTreeError, type BuiltTree } from "./builder";

// The bridge caps the paths query parameter; keep batches well under it.
const CONTENT_BATCH_SIZE = 100;

export async function buildRemoteTree(
  handle: AgentHandle,
  entries: TreeEntry[],
  limits: WorkspaceLimits = getWorkspaceLimits(),
): Promise<BuiltTree> {
  // Revision pass over metadata only: directories and files must be fed in a
  // deterministic order. The bridge already applies the same ignore rules as
  // paths.ts, so every entry is kept.
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = crypto.createHash("sha256");
  let files = 0;
  let total = 0;
  const filePaths: string[] = [];

  for (const entry of sorted) {
    if (!entry.path || entry.path.includes("\0") || entry.path.split("/").some((s) => !s || s === "." || s === "..")) {
      throw new WorkspaceTreeError("WORKSPACE_INVALID", "工作区包含不安全的文件或目录名称。", { messageKey: "tree.unsafeName" });
    }
    const depth = entry.path.split("/").length;
    if (depth > limits.maxDepth) {
      throw new WorkspaceTreeError("WORKSPACE_INVALID", `工作区目录层级超过 ${limits.maxDepth} 层的上限。`, {
        messageKey: "tree.depthLimit",
        args: { maxDepth: limits.maxDepth },
      });
    }
    if (entry.dir) {
      hash.update(`D\x00${entry.path}\x00`);
      continue;
    }
    if (entry.size > limits.maxFileBytes) {
      throw new WorkspaceTreeError("WORKSPACE_INVALID", `文件“${entry.path}”超过单个文件的大小上限。`, {
        messageKey: "tree.fileTooLarge",
        args: { path: entry.path },
      });
    }
    files += 1;
    if (files > limits.maxFiles) {
      throw new WorkspaceTreeError("WORKSPACE_INVALID", "工作区文件数量超过上限。", { messageKey: "tree.fileCountLimit" });
    }
    total += entry.size;
    if (total > limits.maxTotalBytes) {
      throw new WorkspaceTreeError("WORKSPACE_INVALID", "工作区总大小超过上限。", { messageKey: "tree.totalSizeLimit" });
    }
    hash.update(`F\x00${entry.path}\x00${entry.size}\x00${entry.hash}`);
    filePaths.push(entry.path);
  }

  // Content pass: fetch file contents in batches and assemble the nested
  // TreeNode root. Directory nodes always serialise children ({} when empty).
  const contentsByPath = new Map<string, { encoding: "utf-8" | "base64"; contents: string }>();
  for (let i = 0; i < filePaths.length; i += CONTENT_BATCH_SIZE) {
    const batch = await fetchFileContents(handle, filePaths.slice(i, i + CONTENT_BATCH_SIZE));
    for (const file of batch) {
      if (file.encoding !== "utf-8" && file.encoding !== "base64") {
        throw new WorkspaceTreeError("WORKSPACE_INVALID", "文件树包含不支持的文件编码。", { messageKey: "tree.unsupportedEncoding" });
      }
      contentsByPath.set(file.path, { encoding: file.encoding, contents: file.contents });
    }
  }

  const root: TreeNode = { kind: "directory", children: {} };
  for (const entry of sorted) {
    const segments = entry.path.split("/");
    let dir = root as Extract<TreeNode, { kind: "directory" }>;
    // Every ancestor of a listed entry is itself listed by the bridge (dirs
    // are explicit TreeEntry rows), but guard against surprises anyway.
    for (let i = 0; i < segments.length - 1; i++) {
      const next = dir.children[segments[i]];
      if (!next || next.kind !== "directory") {
        throw new WorkspaceTreeError("WORKSPACE_INVALID", "无法读取工作区目录。", { messageKey: "tree.dirUnreadable" });
      }
      dir = next;
    }
    const name = segments[segments.length - 1];
    if (entry.dir) {
      if (!dir.children[name]) dir.children[name] = { kind: "directory", children: {} };
      continue;
    }
    const content = contentsByPath.get(entry.path);
    if (!content) {
      throw new WorkspaceTreeError("WORKSPACE_INVALID", "无法读取工作区文件。", { messageKey: "tree.fileUnreadable" });
    }
    dir.children[name] = { kind: "file", encoding: content.encoding, contents: content.contents };
  }

  return { root, revision: hash.digest("hex"), fileCount: files, sizeBytes: total };
}
