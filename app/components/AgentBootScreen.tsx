"use client";

import { useMessages } from "@/app/lib/i18n/context";

type Stage = "provisioning" | "connecting" | "resuming" | "ready";

/** Quiet startup feedback for a business IDE: a line icon and actual lifecycle
 * steps, not a mascot or a simulated percentage. */
export default function AgentBootScreen({ stage }: { stage: Stage }) {
  const { bootTitle, bootSubtitle, bootStepProvision, bootStepConnect, bootStepResume, bootStepReady } = useMessages().agentPanel;
  const current = stage === "provisioning" ? 0 : stage === "connecting" ? 1 : stage === "resuming" ? 2 : 3;
  const steps = [bootStepProvision, bootStepConnect, bootStepResume, bootStepReady];
  return (
    <div role="status" aria-live="polite" className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-[#fafbf7] px-4 py-4 text-center sm:px-6 sm:py-8">
      <div className="mx-auto my-auto flex w-full max-w-[280px] shrink-0 flex-col items-center">
        <div className="relative mb-4 grid h-16 w-16 place-items-center rounded-2xl border border-[#dce3d3] bg-white text-[#62734a] shadow-[3px_3px_0_#e6ebdb] sm:mb-6">
          <span aria-hidden="true" className="absolute inset-[-6px] rounded-[22px] border border-[#dce8c8] motion-safe:animate-ping motion-reduce:animate-none" style={{ animationDuration: "2.4s" }} />
          <svg width="36" height="36" viewBox="0 0 36 36" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="relative motion-safe:animate-pulse motion-reduce:animate-none" style={{ animationDuration: "2s" }}>
            <rect x="6" y="6" width="24" height="17" rx="3" />
            <path d="M12 29h12M18 23v6M11 12l3 3-3 3M18 18h5" />
            <path d="M27 2v4M29 4h-4M31 27v4M33 29h-4" opacity=".6" />
          </svg>
        </div>
        <h2 className="text-base font-semibold text-[var(--brand-ink)]">{bootTitle}</h2>
        <p className="mt-1 flex items-center gap-1.5 text-xs text-[var(--brand-muted)]">
          {bootSubtitle}
          {[0, 1, 2].map((n) => <span key={n} className="h-1 w-1 rounded-full bg-[#799b39] motion-safe:animate-bounce motion-reduce:animate-none" style={{ animationDelay: `${n * 220}ms`, animationDuration: "1.4s" }} />)}
        </p>
        <div className="mt-4 w-full sm:mt-7">
          <div className="relative h-1.5 overflow-hidden rounded-full bg-[#e5eada]">
            <div className="h-full rounded-full bg-[#799b39] transition-[width] duration-700 ease-out motion-reduce:transition-none" style={{ width: `${(current + 1) * 25}%` }} />
            <span aria-hidden="true" className="absolute inset-y-0 w-1/3 bg-gradient-to-r from-transparent via-white/70 to-transparent motion-safe:animate-pulse motion-reduce:animate-none" />
          </div>
          <ol className="mt-4 flex justify-between gap-1 text-[11px] text-[var(--brand-muted)]">
            {steps.map((label, index) => (
              <li key={label} className={index <= current ? "font-medium text-[#62734a]" : "text-[#b0b6a6]"}>
                <span className={`mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle ${index === current ? "bg-[#799b39] motion-safe:animate-pulse motion-reduce:animate-none" : "bg-current"}`} />{label}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
}
