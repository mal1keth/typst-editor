import { Link } from "react-router";
import type { TemplateCategory } from "@/lib/api";
import { TEMPLATE_CATEGORIES } from "@/lib/templates";
import { cx } from "@/components/ui/cx";

const tabs: { to: string; label: string; category: TemplateCategory | null }[] = [
  { to: "/templates", label: "All", category: null },
  ...TEMPLATE_CATEGORIES.map((c) => ({
    to: `/templates/${c.key}`,
    label: c.label,
    category: c.key,
  })),
];

/** Category filter as real links; the current one carries aria-current. */
export function CategoryTabs({ selected }: { selected: TemplateCategory | null }) {
  return (
    <nav aria-label="Template categories">
      <ul className="flex flex-wrap gap-1">
        {tabs.map((tab) => {
          const current = tab.category === selected;
          return (
            <li key={tab.to}>
              <Link
                to={tab.to}
                aria-current={current ? "page" : undefined}
                className={cx(
                  "inline-flex h-11 items-center rounded-control px-4 text-[15px]",
                  "transition-colors duration-150 ease-ui",
                  current
                    ? "bg-ink/[.08] font-medium text-ink"
                    : "text-muted hover:bg-ink/[.04] hover:text-ink",
                )}
              >
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
