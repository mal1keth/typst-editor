import { Link } from "react-router";
import { ApiError } from "@/lib/api";
import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";

interface Props {
  error: unknown;
  /** Shown for server and network errors (and for a 404 outside a template). */
  fallback: string;
  /** The action was on a template: a 404 means the template is gone. */
  template?: boolean;
}

/**
 * Why copying a template or starting a document failed, with the way out:
 * a gone template links back to the gallery; the guest limits offer sign-in.
 */
export function ActionErrorNotice({ error, fallback, template = false }: Props) {
  const api = error instanceof ApiError ? error : null;

  if (template && api?.status === 404) {
    return <TemplateGoneNotice />;
  }

  if (api && (api.status === 429 || api.code === "guest_limit")) {
    return (
      <Notice tone="warning">
        <p>{api.message}</p>
        <ButtonLink to="/login" variant="secondary" className="mt-2">
          Sign in
        </ButtonLink>
      </Notice>
    );
  }

  // Server errors, network failures and stray 404s get the caller's wording.
  const message = api && api.status < 500 && api.status !== 404 ? api.message : fallback;
  return <Notice tone="danger">{message}</Notice>;
}

/** The template was hidden or removed; points back to the gallery. */
export function TemplateGoneNotice() {
  return (
    <Notice tone="danger">
      This template is no longer available.{" "}
      <Link to="/templates" className="text-accent underline underline-offset-2">
        Browse templates
      </Link>
    </Notice>
  );
}
