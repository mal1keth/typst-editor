/**
 * DEV ONLY. Preview of the Paper UI primitives at /__ui, rendered by main.tsx
 * only when import.meta.env.DEV; not part of production builds.
 */
import { useState } from "react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { Notice } from "@/components/ui/Notice";
import { ThemeSwitch } from "@/components/ui/ThemeSwitch";
import { Wordmark } from "@/components/ui/Wordmark";

/** A submit button that loads for 2 s; counts submits that get through. */
function LoadingDemo() {
  const [loading, setLoading] = useState(false);
  const [submits, setSubmits] = useState(0);
  return (
    <form
      className="flex items-center gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        setSubmits((n) => n + 1);
        setLoading(true);
        setTimeout(() => setLoading(false), 2000);
      }}
    >
      <Button type="submit" variant="primary" loading={loading} data-demo="loading">
        Save
      </Button>
      <span className="nums text-[13px] text-subtle" data-demo="submits">
        Submits: {submits}
      </span>
    </form>
  );
}

function Primitives() {
  return (
    <div className="flex flex-col gap-6">
      <Wordmark />
      <h2 className="font-serif text-2xl text-ink">Start from a template</h2>
      <p className="text-muted">
        Muted text. <span className="text-subtle">Subtle meta, 4 Dec.</span>{" "}
        <a href="#" className="text-accent underline">
          A link
        </a>{" "}
        <span className="nums">₹1,23,456</span>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary">Download PDF</Button>
        <Button>Compile</Button>
        <Button variant="ghost">Cancel</Button>
        <Button variant="danger">Delete</Button>
        <Button loading>Saving…</Button>
        <Button disabled>Disabled</Button>
      </div>
      <LoadingDemo />
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size="lg">
          Use this template
        </Button>
        <ButtonLink href="#" size="lg">
          Start blank
        </ButtonLink>
      </div>
      <div className="grid max-w-sm gap-4">
        <Field label="Email" type="email" placeholder="you@example.com" />
        <Field
          label="Project name"
          size="sm"
          hint="Shown in your documents list."
          error="A project with this name already exists."
          defaultValue="Invoice"
        />
      </div>
      <div className="grid max-w-md gap-2">
        <Notice>Your changes are saved.</Notice>
        <Notice tone="success">Copied to your documents.</Notice>
        <Notice tone="warning">Read only. Make a copy to edit.</Notice>
        <Notice tone="danger">Could not compile main.typ.</Notice>
      </div>
      <div className="rounded-card border border-raised-edge bg-raised p-4 shadow-raised">
        Raised surface
      </div>
      <div className="rounded-card bg-well p-4">
        <div className="border-t border-hairline pt-2 font-mono text-[13px]">
          <span style={{ color: "var(--syntax-keyword)" }}>#let</span>{" "}
          <span style={{ color: "var(--syntax-fn)" }}>title</span> ={" "}
          <span style={{ color: "var(--syntax-string)" }}>"Paper"</span>{" "}
          <span style={{ color: "var(--syntax-comment)" }}>// comment</span>
        </div>
      </div>
    </div>
  );
}

export default function UiPreview() {
  return (
    <div className="min-h-screen p-8">
      <div className="mb-6 flex items-center gap-4">
        <span className="text-[13px] text-muted">Page theme</span>
        <ThemeSwitch />
      </div>
      <div className="grid gap-px md:grid-cols-2">
        <section data-theme="light" className="bg-ground p-6 text-ink">
          <Primitives />
        </section>
        <section data-theme="dark" className="bg-ground p-6 text-ink">
          <Primitives />
        </section>
      </div>
    </div>
  );
}
