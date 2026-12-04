import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { Notice } from "@/components/ui/Notice";
import { PublicNav, SkipLink } from "@/components/Templates/PublicNav";

type Mode = "login" | "register";
type FieldName = "displayName" | "email" | "password";
type Errors = Partial<Record<FieldName, string>>;

const MIN_PASSWORD = 8;
const FIELD_ORDER: readonly FieldName[] = ["displayName", "email", "password"];

const textLink = "rounded-control font-medium text-accent underline-offset-4 hover:underline";

function GitHubMark() {
  return (
    <svg aria-hidden="true" className="size-5" fill="currentColor" viewBox="0 0 24 24">
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z" />
    </svg>
  );
}

function validate(mode: Mode, displayName: string, email: string, password: string): Errors {
  const errors: Errors = {};
  if (mode === "register" && !displayName.trim()) errors.displayName = "Enter your name.";
  if (!email.trim()) errors.email = "Enter your email address.";
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    errors.email = "Enter an email address like name@example.com.";
  }
  if (!password) errors.password = "Enter your password.";
  else if (mode === "register" && password.length < MIN_PASSWORD) {
    errors.password = `Use at least ${MIN_PASSWORD} characters.`;
  }
  return errors;
}

/**
 * `/login`: sign in, or create an account with `?mode=register`. A guest's
 * documents move into the account; once the new session is loaded LoginRoute
 * leaves for `/` or the page the visitor came from.
 */
export function LoginPage() {
  const [searchParams] = useSearchParams();
  const mode: Mode = searchParams.get("mode") === "register" ? "register" : "login";
  const location = useLocation();
  const isGuest = useAuthStore((s) => !!s.user?.isGuest);
  const setUser = useAuthStore((s) => s.setUser);
  const recheckAuth = useAuthStore((s) => s.recheckAuth);

  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [showReset, setShowReset] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const displayNameRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const refs = { displayName: displayNameRef, email: emailRef, password: passwordRef };

  // Messages belong to the mode they were shown in.
  useEffect(() => {
    setErrors({});
    setFormError(null);
    setShowReset(false);
  }, [mode]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const found = validate(mode, displayName, email, password);
    setErrors(found);
    const firstInvalid = FIELD_ORDER.find((name) => found[name]);
    if (firstInvalid) {
      refs[firstInvalid].current?.focus();
      return;
    }

    setSubmitting(true);
    try {
      if (mode === "register") {
        await api.auth.register(email.trim(), password, displayName.trim());
      } else {
        await api.auth.login(email.trim(), password);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not sign in. Try again.");
      setSubmitting(false);
      return;
    }
    // Signed in: load the new session. LoginRoute then navigates away, and the
    // document list loads afresh, with any claimed guest documents.
    try {
      setUser(await api.auth.me());
    } catch {
      void recheckAuth();
    }
  };

  // Switching modes keeps `from`, the page to return to after signing in.
  const modeLink = (next: Mode) => ({
    to: next === "register" ? "/login?mode=register" : "/login",
    state: location.state,
    replace: true,
  });

  return (
    <div className="min-h-screen bg-ground text-ink">
      <SkipLink />
      <PublicNav current="login" />
      <main
        id="main"
        tabIndex={-1}
        className="mx-auto w-full max-w-[400px] px-4 pt-12 pb-16 outline-none sm:pt-16"
      >
        <h1 className="font-serif text-[34px] leading-[1.15] font-semibold tracking-[-0.015em]">
          {mode === "register" ? "Create an account" : "Sign in"}
        </h1>

        {isGuest && (
          <Notice className="mt-6">Your documents in this browser will be added to your account.</Notice>
        )}

        <ButtonLink href="/api/auth/github" variant="secondary" size="lg" className="mt-8 w-full">
          <GitHubMark />
          Continue with GitHub
        </ButtonLink>

        <div className="my-6 flex items-center gap-3" aria-hidden="true">
          <div className="h-px flex-1 bg-hairline" />
          <span className="text-[13px] text-subtle">or with email</span>
          <div className="h-px flex-1 bg-hairline" />
        </div>

        <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-5">
          {mode === "register" && (
            <Field
              ref={displayNameRef}
              label="Your name"
              name="name"
              autoComplete="name"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              error={errors.displayName}
            />
          )}
          <Field
            ref={emailRef}
            label="Email"
            type="email"
            name="email"
            autoComplete="email"
            spellCheck={false}
            autoCapitalize="none"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            error={errors.email}
          />
          <Field
            ref={passwordRef}
            label="Password"
            type={showPassword ? "text" : "password"}
            name="password"
            autoComplete={mode === "register" ? "new-password" : "current-password"}
            spellCheck={false}
            autoCapitalize="none"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            error={errors.password}
            hint={
              mode === "register" && !errors.password ? `At least ${MIN_PASSWORD} characters.` : undefined
            }
            className="pr-20"
            trailing={
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="inline-flex h-10 items-center rounded-[calc(var(--radius-control)-2px)] px-3 text-[13px] font-medium text-muted hover:bg-ink/[.06] hover:text-ink"
              >
                {showPassword ? "Hide" : "Show"}
              </button>
            }
          />

          {mode === "login" && (
            <div className="-mt-2">
              <button
                type="button"
                onClick={() => setShowReset(true)}
                className="-mx-1 rounded-control px-1 py-1 text-[13px] text-muted underline-offset-4 hover:text-ink hover:underline"
              >
                Forgot password?
              </button>
              {showReset && (
                <Notice className="mt-2">Ask the administrator to reset your password.</Notice>
              )}
            </div>
          )}

          {formError && <Notice tone="danger">{formError}</Notice>}

          <Button type="submit" variant="primary" size="lg" loading={submitting} className="w-full">
            {mode === "register" ? "Create account" : "Sign in"}
          </Button>
        </form>

        <p className="mt-6 text-[15px] text-muted">
          {mode === "login" ? (
            <Link {...modeLink("register")} className={textLink}>
              Create an account
            </Link>
          ) : (
            <>
              Already have an account?{" "}
              <Link {...modeLink("login")} className={textLink}>
                Sign in
              </Link>
            </>
          )}
        </p>

        <p className="mt-3 text-[15px]">
          <Link to="/templates" className={textLink}>
            Browse templates
          </Link>
        </p>

        {import.meta.env.DEV && (
          <p className="mt-8 text-[13px]">
            <a href="/api/auth/dev-login" className="rounded-control text-subtle hover:text-ink hover:underline">
              Dev login (no OAuth)
            </a>
          </p>
        )}
      </main>
    </div>
  );
}
