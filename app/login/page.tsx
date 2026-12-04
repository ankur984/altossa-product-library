import { BrandLogo } from "@/components/common/BrandLogo";

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const { error } = await searchParams;
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 px-4">
      <BrandLogo size="large" />
      <form method="post" action="/api/login" className="flex w-full max-w-sm flex-col gap-3 rounded-lg border border-border bg-surface p-6">
        <label htmlFor="password" className="text-sm font-semibold">Password</label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          autoFocus
          className="rounded-md border border-border-strong bg-surface px-3 py-2 text-sm outline-none focus:border-accent"
        />
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error === "limit" ? "Too many attempts. Try again in a few minutes." : "Wrong password."}
          </p>
        )}
        <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-hover">
          Sign in
        </button>
      </form>
    </main>
  );
}
