"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import dynamic from "next/dynamic";
import AgentPanel from "@/app/components/AgentPanel";
import UserMenu from "./UserMenu";
import { authenticatedFetch } from "@/app/lib/auth/client";
import { useMessages } from "@/app/lib/i18n/context";

// WebContainer only runs in the browser — never SSR it. This component now
// owns the Preview | Code tab toggle and renders the code editor itself.
function WebContainerLoading() {
  const m = useMessages();
  return (
    <div className="flex h-full items-center justify-center text-sm text-neutral-500">
      {m.editor.loadingContainer}
    </div>
  );
}

const WebContainerPreview = dynamic(
  () => import("@/app/components/WebContainerPreview"),
  {
    ssr: false,
    loading: () => <WebContainerLoading />,
  },
);

export default function WorkspaceEditor({ userName, canLogout = true }: { userName: string; canLogout?: boolean }) {
  const m = useMessages();
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const workspaceId = params?.id ?? null;

  const [isDesktop, setIsDesktop] = useState(false);
  const [status, setStatus] = useState<"loading" | "ready" | "missing">("loading");
  const [maxFileBytes, setMaxFileBytes] = useState<number | null>(null);

  useEffect(() => {
    const check = () => setIsDesktop(window.innerWidth >= 1024);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);

  // Fetch the manifest in the background for its limits only. The panels
  // render immediately — the server component already verified ownership, and
  // the manifest call may block on PiWorker startup for tens of seconds, which
  // must not hold the whole editor hostage.
  useEffect(() => {
    if (!workspaceId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await authenticatedFetch(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}`, { cache: "no-store" });
        if (cancelled) return;
        if (res.status === 404) {
          setStatus("missing");
          router.replace("/");
          return;
        }
        if (!res.ok) throw new Error(m.editor.requestFailed({ status: String(res.status) }));
        const manifest = await res.json();
        if (cancelled) return;
        const limit = manifest?.limits?.maxFileBytes;
        setMaxFileBytes(Number.isSafeInteger(limit) && limit > 0 ? limit : null);
        setStatus("ready");
      } catch {
        if (!cancelled) setStatus("ready"); // limits fall back to server-side enforcement
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId, router, m.editor]);

  if (!workspaceId || status === "missing") {
    return (
      <div className="flex h-dvh items-center justify-center bg-[var(--brand-paper)] text-sm text-[var(--brand-muted)]">
        {m.editor.workspaceNotFound} <Link href="/" className="ml-1 text-[var(--brand-purple)] underline">{m.editor.backToList}</Link>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[var(--brand-paper)] text-[var(--brand-ink)]">
      {/* Title bar */}
      <header className="flex min-h-16 shrink-0 items-center gap-2 border-b border-[var(--brand-line)] px-3 sm:gap-3 sm:px-5">
        <Link
          href="/"
          className="flex min-h-9 items-center gap-1 rounded-md border border-transparent px-2 text-[13px] font-medium text-[var(--brand-muted)] hover:border-[#d4d8ca] hover:bg-[#eceee3]"
          title={m.editor.backToList}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
            <path d="M7.5 2.5L4 6L7.5 9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {m.common.back}
        </Link>
        <div className="h-6 w-px bg-[var(--brand-line)]" />
        <span className="brand-mark" aria-hidden="true">{'</>'}</span>
        <span className="whitespace-nowrap text-base font-extrabold tracking-tight sm:text-lg">{m.common.brandName}<span className="text-[var(--brand-purple)]">.</span></span>
        <span className="hidden text-[13px] text-[var(--brand-muted)] md:inline">{m.editor.creativeSpace}</span>
        <span className="hidden text-[13px] text-[var(--brand-muted)] md:inline" title={workspaceId}>
          {workspaceId}
        </span>
        <UserMenu name={userName} canLogout={canLogout} />
      </header>

      {/* Desktop: 1/3 chat and 2/3 preview; mobile: equal stacked panels. */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <section
          className="min-h-0 min-w-0 flex-1 overflow-hidden lg:flex-none"
          style={isDesktop ? { width: "33.33%" } : undefined}
        >
          <AgentPanel workspaceId={workspaceId} maxFileBytes={maxFileBytes} />
        </section>

        {/* Visual divider — fixed, not draggable */}
        <div
          role="separator"
          aria-orientation="vertical"
          className="hidden w-1 shrink-0 bg-[#e1e7d4] lg:block"
        />

        <section className="min-h-0 min-w-0 flex-1 border-t border-[var(--brand-line)] lg:border-t-0">
          <WebContainerPreview workspaceId={workspaceId} />
        </section>
      </div>
    </div>
  );
}
