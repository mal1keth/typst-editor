import { useState } from "react";
import { Link } from "react-router";
import type { TemplateSummary } from "@/lib/api";
import { cx } from "@/components/ui/cx";

const thumbBox =
  "relative aspect-[210/297] overflow-hidden rounded-control border border-hairline bg-well";

/** One gallery entry: a single link to the template page. */
export function TemplateCard({ template }: { template: TemplateSummary }) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const [landscape, setLandscape] = useState(false);

  return (
    <Link
      to={`/templates/${template.slug}`}
      className="group flex flex-col gap-3 rounded-card"
    >
      <div
        className={`${thumbBox} transition-transform duration-150 ease-ui group-hover:-translate-y-0.5`}
      >
        {thumbFailed ? (
          <div
            aria-hidden="true"
            className="absolute inset-0 flex items-center justify-center p-6 text-center font-serif text-lg leading-snug text-muted"
          >
            {template.name}
          </div>
        ) : (
          <img
            src={template.thumbnailUrl}
            alt=""
            width={210}
            height={297}
            loading="lazy"
            decoding="async"
            onError={() => setThumbFailed(true)}
            onLoad={(e) =>
              setLandscape(e.currentTarget.naturalWidth > e.currentTarget.naturalHeight)
            }
            className={cx(
              landscape
                ? "absolute inset-x-3 top-1/2 h-auto w-[calc(100%-1.5rem)] -translate-y-1/2 bg-white shadow-[0_0_0_1px_var(--hairline)]"
                : "absolute inset-0 size-full bg-white object-cover object-top",
            )}
          />
        )}
      </div>
      <div>
        <h2 className="text-base leading-6 font-medium text-ink group-hover:underline group-hover:underline-offset-4">
          {template.name}
        </h2>
        <p className="mt-1 text-[15px] leading-6 text-muted">{template.description}</p>
        {template.category === "legal" && (
          <p className="mt-1 text-[13px] leading-5 text-subtle">Not reviewed by a lawyer</p>
        )}
      </div>
    </Link>
  );
}

/** Placeholder in the card's shape while the list loads. */
export function TemplateCardSkeleton() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-3">
      <div className={thumbBox} />
      <div>
        <div className="h-6 py-1">
          <div className="h-4 w-2/3 rounded-control bg-ink/[.07]" />
        </div>
        <div className="mt-1 h-6 py-1.5">
          <div className="h-3 w-full rounded-control bg-ink/[.05]" />
        </div>
        <div className="h-6 py-1.5">
          <div className="h-3 w-4/5 rounded-control bg-ink/[.05]" />
        </div>
      </div>
    </div>
  );
}
