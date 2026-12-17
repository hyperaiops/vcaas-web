"use client";

import Link from "next/link";
import type { WorkspaceSummary } from "@/app/lib/workspace/types";
import { formatBytes } from "@/app/lib/workspace/types";
import { useMessages } from "@/app/lib/i18n/context";
import { LoadingIcon, SettingsIcon, TrashIcon } from "./ActionIcons";
import IconTooltip from "./IconTooltip";

type Props = {
  workspace: WorkspaceSummary;
  onDelete: (id: string) => Promise<void>;
  onDeploymentSettings: (workspace: WorkspaceSummary) => void;
  deleting?: boolean;
};

export default function WorkspaceCard({ workspace, onDelete, onDeploymentSettings, deleting }: Props) {
  const m = useMessages();
  const C = m.workspaceCard;

  function formatDate(iso: string): string {
    try {
      return new Date(iso).toLocaleString(C.localeTag, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return iso;
    }
  }

  async function handleDelete() {
    if (deleting) return;
    const ok = window.confirm(C.confirmDelete({ name: workspace.name }));
    if (!ok) return;
    await onDelete(workspace.id);
  }

  return (
    <div className="group flex flex-col rounded-xl border border-[#d5d8ca] bg-white p-5 shadow-[4px_4px_0_#e6ebdb] transition-[border-color,box-shadow] hover:border-[#8c9877] hover:shadow-[5px_5px_0_#d4fa73] motion-reduce:transition-none">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <span className="mb-4 inline-grid h-10 w-10 place-items-center rounded-lg bg-[#eff5d9] text-lg text-[#526a36]" aria-hidden="true">✳</span>
          <h3 className="truncate text-lg font-bold tracking-tight text-[var(--brand-ink)]">{workspace.name}</h3>
          <p className="mt-1 truncate font-mono text-xs text-[#81877a]">{workspace.id}</p>
        </div>
        <span className="mt-1 flex shrink-0 items-center gap-1.5" title={C.cloudComputer}>
          <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={workspace.cloudComputer === "on" ? "text-[#799b39]" : "text-neutral-400"}>
            <rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4M7 8l2 2-2 2M11 12h3" />
          </svg>
          <span className={`h-2 w-2 rounded-full ${workspace.cloudComputer === "on" ? "bg-[#799b39]" : workspace.cloudComputer === "starting" || workspace.cloudComputer === "stopping" ? "animate-pulse bg-amber-500 motion-reduce:animate-none" : workspace.cloudComputer === "unknown" ? "bg-neutral-300" : "bg-neutral-400"}`} />
          <span className="text-[11px] text-[var(--brand-muted)]">{C.cloudName} · {{ on: C.cloudOn, off: C.cloudOff, starting: C.cloudStarting, stopping: C.cloudStopping, unknown: C.cloudUnknown }[workspace.cloudComputer]}</span>
        </span>
      </div>

      <dl className="mt-5 space-y-1.5 border-t border-[#ebede5] pt-4 text-[13px] text-[var(--brand-muted)]">
        <div className="flex justify-between gap-2">
          <dt className="text-neutral-400">{C.status}</dt>
          <dd className="truncate">{workspace.revision ? C.hasFiles : C.noFiles}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-neutral-400">{C.disk}</dt>
          <dd className="truncate">
            {workspace.usage?.usedBytes != null
              ? C.diskUsage({
                  used: formatBytes(workspace.usage.usedBytes),
                  capacity: workspace.usage.capacityBytes != null ? formatBytes(workspace.usage.capacityBytes) : C.diskUnknown,
                })
              : C.diskUnknown}
          </dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-neutral-400">{C.createdAt}</dt>
          <dd className="truncate">{formatDate(workspace.createdAt)}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-neutral-400">{C.updatedAt}</dt>
          <dd className="truncate">{formatDate(workspace.updatedAt)}</dd>
        </div>
      </dl>

      <button
        type="button"
        onClick={() => onDeploymentSettings(workspace)}
        aria-label={m.deployment.workspaceButtonFor({ name: workspace.name })}
        className="mt-5 inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-[#d5d8ca] px-3 py-2 text-[13px] font-medium hover:bg-[#eff5d9]"
      >
        <SettingsIcon />{m.deployment.workspaceButton}
      </button>
      <div className="mt-3 flex items-center gap-3">
        <Link
          href={`/workspaces/${encodeURIComponent(workspace.id)}`}
          className="brand-button min-h-10 flex-1 px-3 py-2 text-center text-[13px]"
        >
          {C.open} <span aria-hidden="true">↗</span>
        </Link>
        <IconTooltip label={deleting ? C.deleting : C.delete} placement="top">
          <button
            type="button"
            onClick={handleDelete}
            disabled={deleting}
            aria-label={deleting ? C.deleting : C.deleteFor({ name: workspace.name })}
            aria-busy={deleting}
            className="inline-flex h-11 w-11 items-center justify-center rounded-md border border-[#e8c9c5] text-[#a34a42] hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {deleting ? <LoadingIcon /> : <TrashIcon />}
          </button>
        </IconTooltip>
        {deleting && <span role="status" className="sr-only">{C.deleting}</span>}
      </div>
    </div>
  );
}
