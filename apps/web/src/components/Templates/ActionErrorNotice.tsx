import { Link } from "react-router";
import { ApiError } from "@/lib/api";
import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";

/**
 * Why copying a template or starting a document failed, with the way out:
 * a gone template links back to the gallery; the guest limits offer sign-in.
 */
export function ActionErrorNotice({ error, fallback }: { error: unknown; fallback: string }) {
  const api = error instanceof ApiError ? error : null;

  if (api?.status === 404) {
    return (
      <Notice tone="danger">
        This template is no longer available.{" "}
        <Link to="/templates" className="text-accent underline underline-offset-2">
          Browse templates
        </Link>
      </Notice>
    );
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

  // Server errors and network failures get the caller's wording.
  const message = api && api.status < 500 ? api.message : fallback;
  return <Notice tone="danger">{message}</Notice>;
}
