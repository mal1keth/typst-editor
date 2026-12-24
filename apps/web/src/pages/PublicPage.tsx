import type { ReactNode } from "react";
import { PublicNav, SkipLink } from "@/components/Templates/PublicNav";

/** The gallery's page shell: the public nav above a centred column. */
export function PublicPage({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-ground text-ink">
      <SkipLink />
      <PublicNav />
      <main id="main" tabIndex={-1} className="mx-auto max-w-[1120px] px-4 pt-12 pb-16 outline-none sm:px-6 sm:pt-16">
        {children}
      </main>
    </div>
  );
}

/** PublicPage for when a template or a document cannot be shown: a title and what to do. */
export function UnavailablePage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <PublicPage>
      <div className="flex max-w-md flex-col items-start gap-4">
        <h1 className="font-serif text-[34px] leading-tight font-semibold">{title}</h1>
        {children}
      </div>
    </PublicPage>
  );
}
