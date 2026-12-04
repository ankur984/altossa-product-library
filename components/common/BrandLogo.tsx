export function BrandLogo({ size = "compact" }: { size?: "compact" | "large" }) {
  const large = size === "large";
  return (
    <span className="inline-flex shrink-0 items-center gap-2.5">
      <span
        aria-hidden="true"
        className={`flex items-center justify-center rounded-md bg-accent font-semibold text-accent-foreground ${large ? "h-10 w-10 text-lg" : "h-7 w-7 text-sm"}`}
      >
        A
      </span>
      <span className={`whitespace-nowrap font-semibold tracking-tight text-foreground ${large ? "text-lg" : "text-sm"}`}>
        Altossa <span className="font-normal text-muted">Product Library</span>
      </span>
    </span>
  );
}
