import { TopNav } from "@/components/TopNav";

export default function TickerLoading() {
  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="ticker" />
      <main className="mx-auto max-w-6xl px-4 pb-16 pt-4 sm:px-6 sm:pt-5">
        <div className="animate-pulse space-y-4">
          <div className="h-4 w-48 rounded bg-[var(--surface-subtle)]" />
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div className="h-9 w-64 rounded-lg bg-[var(--surface-subtle)]" />
            <div className="h-9 w-40 rounded-lg bg-[var(--surface-subtle)]" />
          </div>
          <div className="grid gap-px overflow-hidden rounded-[0.625rem] bg-[var(--border)] shadow-[0_0_0_1px_var(--border)] lg:grid-cols-12">
            <div className="grid grid-cols-2 gap-px bg-[var(--border)] lg:col-span-6">
              <div className="h-32 bg-[var(--surface)]" />
              <div className="h-32 bg-[var(--surface)]" />
            </div>
            <div className="grid grid-cols-2 gap-px bg-[var(--border)] lg:col-span-6">
              <div className="h-16 bg-[var(--surface)]" />
              <div className="h-16 bg-[var(--surface)]" />
              <div className="h-16 bg-[var(--surface)]" />
              <div className="h-16 bg-[var(--surface)]" />
            </div>
          </div>
          <div className="mt-6 h-10 w-full border-b border-[var(--border)]" />
          <div className="h-64 rounded-[0.625rem] bg-[var(--surface)] shadow-[0_0_0_1px_var(--border)]" />
        </div>
      </main>
    </div>
  );
}
