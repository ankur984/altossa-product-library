"use client";

import { useEffect } from "react";

export default function BrandImportError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    console.error("Brand Import page failed to render.", error);
  }, [error]);

  return (
    <main className="flex min-h-full items-center justify-center p-6">
      <section role="alert" className="w-full max-w-lg rounded-lg border border-border bg-surface p-6 text-center">
        <h1 className="font-semibold text-xl text-foreground">Brand Import couldn&apos;t load</h1>
        <p className="mt-2 text-sm text-muted">
          The saved catalogue is still intact. Retry this page; if the issue continues, check the server logs.
        </p>
        {error.digest && <p className="mt-2 text-xs text-muted">Error reference: {error.digest}</p>}
        <button
          type="button"
          onClick={retry}
          className="mt-5 rounded-md bg-accent px-5 py-2 text-sm font-medium text-accent-foreground hover:bg-accent-hover"
        >
          Retry Brand Import
        </button>
      </section>
    </main>
  );
}
