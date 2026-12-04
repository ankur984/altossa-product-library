"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { deleteProject, fetchProjects, updateProject } from "@/lib/client/api";
import type { Project } from "@/lib/types";
import { CreateProjectDialog } from "@/components/project/CreateProjectDialog";
import { BrandLogo } from "@/components/common/BrandLogo";

function timeAgo(iso: string | null): string {
  if (!iso) return "No activity yet";
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function ProjectSelectionScreen() {
  const router = useRouter();
  const [projects, setProjects] = useState<Project[]>([]);
  const [status, setStatus] = useState<"active" | "archived">("active");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = async () => {
    setLoading(true);
    setError(null);
    try {
      const { projects } = await fetchProjects(status);
      setProjects(projects);
    } catch (err) {
      setProjects([]);
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch-on-change needs a loading flag
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  useEffect(() => {
    if (!menuOpenId) return;

    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      setMenuOpenId(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpenId(null);
    };

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuOpenId]);

  const openProject = (id: string) => router.push(`/p/${id}`);

  const commitRename = async (id: string) => {
    const name = renameValue.trim();
    setRenamingId(null);
    if (name) {
      await updateProject(id, { name });
      refresh();
    }
  };

  const archive = async (id: string) => {
    setMenuOpenId(null);
    setBusyId(id);
    try {
      await updateProject(id, { status: "archived" });
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const unarchive = async (id: string) => {
    setMenuOpenId(null);
    setBusyId(id);
    try {
      await updateProject(id, { status: "active" });
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (project: Project) => {
    setMenuOpenId(null);
    if (!confirm(`Permanently delete "${project.name}"? This can't be undone.`)) return;
    setError(null);
    setBusyId(project.id);
    try {
      await deleteProject(project.id);
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const filteredProjects = projects.filter((project) => {
    const query = search.trim().toLocaleLowerCase();
    return (
      !query ||
      [project.name, project.client_name, project.description]
        .some((value) => value?.toLocaleLowerCase().includes(query))
    );
  });
  const totals = projects.reduce(
    (result, project) => ({
      products: result.products + (project.stats?.product_count ?? 0),
      brands: result.brands + (project.stats?.brand_count ?? 0),
      inspiration: result.inspiration + (project.stats?.inspiration_count ?? 0),
    }),
    { products: 0, brands: 0, inspiration: 0 },
  );
  const summary = [
    { label: status === "active" ? "Active workspaces" : "Archived workspaces", value: projects.length, detail: "Client projects", tone: "text-accent" },
    { label: "Products", value: totals.products, detail: "Across these workspaces", tone: "text-foreground" },
    { label: "Brand references", value: totals.brands, detail: "Tracked by project", tone: "text-foreground" },
    { label: "Inspiration", value: totals.inspiration, detail: "Saved references", tone: "text-foreground" },
  ];

  return (
    <div className="app-canvas min-h-screen">
      <header className="app-bar border-b border-border/80 bg-header/80">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-5 px-6 py-4 sm:px-10">
          <div className="flex items-center gap-5">
            <BrandLogo size="large" />
          </div>
          <div className="flex items-center gap-2">
            <Link
              href="/library"
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface/70 px-4 py-2.5 text-sm text-muted transition-colors hover:border-accent/50 hover:text-foreground"
            >
              <span aria-hidden="true">▦</span>
              Global Library
            </Link>
            <button
              onClick={() => setShowCreate(true)}
              className="rounded-lg bg-accent px-4 py-2.5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover"
            >
              + New project
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] px-6 py-8 sm:px-10 sm:py-10">
        <section className="mb-8 flex flex-wrap items-end justify-between gap-5">
          <div>
            <h1 className="font-semibold text-3xl tracking-tight text-foreground sm:text-4xl">Project dashboard</h1>
            <p className="mt-2 max-w-xl text-sm text-muted">
              Manage client workspaces, product catalogues, and design references in one place.
            </p>
          </div>
        </section>

        <section aria-label="Portfolio metrics" className="mb-9 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {summary.map((item) => (
            <div key={item.label} className="relative overflow-hidden rounded-lg border border-border bg-surface p-4 sm:p-5">
              <div className="mb-4 flex items-center justify-between">
                <p className="text-[10px] font-semibold tracking-[0.15em] text-muted">{item.label}</p>
              </div>
              <p className={`font-semibold text-3xl tabular-nums ${item.tone}`}>{item.value.toLocaleString()}</p>
              <p className="mt-1 text-xs text-muted">{item.detail}</p>
            </div>
          ))}
        </section>

        <section>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="font-semibold text-xl text-foreground">Client workspaces</h2>
              <p className="mt-1 text-xs text-muted">
                {filteredProjects.length} {filteredProjects.length === 1 ? "workspace" : "workspaces"}
                {search.trim() ? " matching your search" : ` · ${status} portfolio`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2">
                <svg className="h-4 w-4 text-muted" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <circle cx="11" cy="11" r="6.5" stroke="currentColor" strokeWidth="1.6" />
                  <path d="m16 16 4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search projects or clients"
                  aria-label="Search projects or clients"
                  className="w-44 bg-transparent text-sm text-foreground outline-none placeholder:text-muted sm:w-56"
                />
              </label>
              <div className="flex rounded-lg border border-border bg-surface p-1" aria-label="Project status filter">
                {(["active", "archived"] as const).map((value) => (
                  <button
                    key={value}
                    onClick={() => setStatus(value)}
                    aria-pressed={status === value}
                    className={`rounded-md px-3 py-1.5 text-xs capitalize transition-colors ${
                      status === value ? "bg-accent/15 text-accent" : "text-muted hover:text-foreground"
                    }`}
                  >
                    {value}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {error && <p className="mb-4 rounded-lg border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger" role="alert">{error}</p>}

          {loading ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 3 }).map((_, index) => (
                <div key={index} className="h-64 animate-pulse rounded-lg border border-border bg-surface" />
              ))}
            </div>
          ) : filteredProjects.length === 0 ? (
            <div className="flex min-h-64 flex-col items-center justify-center rounded-lg border border-dashed border-border bg-surface/40 px-6 text-center">
              <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-lg border border-accent/20 bg-accent/10 text-xl text-accent">
                {search.trim() ? "⌕" : "＋"}
              </div>
              <p className="font-semibold text-lg text-foreground">
                {search.trim() ? "No matching workspaces" : status === "active" ? "Ready for your next client" : "No archived workspaces"}
              </p>
              <p className="mt-1 max-w-sm text-sm text-muted">
                {search.trim()
                  ? "Try another project or client name."
                  : status === "active"
                    ? "Create a workspace to organize products, brands, and inspiration for a client."
                    : "Archived workspaces will appear here."}
              </p>
              {search.trim() ? (
                <button onClick={() => setSearch("")} className="mt-4 text-sm text-accent hover:underline">Clear search</button>
              ) : status === "active" ? (
                <button onClick={() => setShowCreate(true)} className="mt-4 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-foreground hover:bg-accent-hover">
                  Create workspace
                </button>
              ) : null}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {filteredProjects.map((p) => (
                <article
                  key={p.id}
                  className={`group relative flex min-h-64 flex-col overflow-hidden rounded-lg border border-border bg-surface p-5 transition-all duration-200 hover:border-accent/45 ${
                    busyId === p.id ? "pointer-events-none opacity-50" : ""
                  }`}
                >
                  {busyId === p.id && (
                    <div className="absolute right-4 top-4 flex items-center gap-1.5 text-[11px] text-muted">
                      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted [animation-delay:-0.2s]" />
                      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted [animation-delay:-0.1s]" />
                      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted" />
                    </div>
                  )}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-accent/20 bg-accent/10 font-semibold text-sm uppercase text-accent">
                        {p.name.trim().slice(0, 2)}
                      </div>
                      <div className="min-w-0">
                        {renamingId === p.id ? (
                          <input
                            autoFocus
                            value={renameValue}
                            onChange={(event) => setRenameValue(event.target.value)}
                            onBlur={() => commitRename(p.id)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") commitRename(p.id);
                              if (event.key === "Escape") setRenamingId(null);
                            }}
                            className="min-w-0 w-full rounded border border-accent bg-background px-2 py-1 text-sm text-foreground outline-none"
                          />
                        ) : (
                          <button onClick={() => openProject(p.id)} className="block max-w-full truncate text-left font-semibold text-lg text-foreground hover:text-accent">
                            {p.name}
                          </button>
                        )}
                        <p className="mt-0.5 truncate text-xs text-muted">{p.client_name || "Client workspace"}</p>
                      </div>
                    </div>
                    <div ref={menuOpenId === p.id ? menuRef : null} className="relative shrink-0">
                      <button
                        onClick={() => setMenuOpenId(menuOpenId === p.id ? null : p.id)}
                        aria-label={`Actions for ${p.name}`}
                        className="flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-background hover:text-foreground sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
                      >
                        ⋯
                      </button>
                      {menuOpenId === p.id && (
                        <div className="absolute right-0 top-9 z-10 w-40 overflow-hidden rounded-lg border border-border bg-surface-raised py-1 text-sm">
                          <button
                            onClick={() => {
                              setMenuOpenId(null);
                              setRenamingId(p.id);
                              setRenameValue(p.name);
                            }}
                            className="block w-full px-3 py-1.5 text-left text-foreground hover:bg-background"
                          >
                            Rename
                          </button>
                          {p.status === "active" ? (
                            <button onClick={() => archive(p.id)} className="block w-full px-3 py-1.5 text-left text-foreground hover:bg-background">
                              Archive
                            </button>
                          ) : (
                            <button onClick={() => unarchive(p.id)} className="block w-full px-3 py-1.5 text-left text-foreground hover:bg-background">
                              Unarchive
                            </button>
                          )}
                          <button onClick={() => remove(p)} className="block w-full px-3 py-1.5 text-left text-danger hover:bg-danger/10">
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  <p className="mt-5 min-h-10 line-clamp-2 text-sm leading-relaxed text-muted">
                    {p.description || "A dedicated space for this client’s products, brands, and design inspiration."}
                  </p>

                  <div className="mt-4 grid grid-cols-3 divide-x divide-border rounded-lg border border-border/80 bg-background/60 py-3">
                    {[
                      ["Products", p.stats?.product_count ?? 0],
                      ["Brands", p.stats?.brand_count ?? 0],
                      ["Inspiration", p.stats?.inspiration_count ?? 0],
                    ].map(([label, count]) => (
                      <div key={label} className="px-3 text-center">
                        <p className="font-semibold text-lg tabular-nums text-foreground">{Number(count).toLocaleString()}</p>
                        <p className="mt-0.5 text-[10px] text-muted">{label}</p>
                      </div>
                    ))}
                  </div>

                  <div className="mt-auto flex items-center justify-between gap-3 pt-4">
                    <p className="text-[11px] text-muted">
                      <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-border-strong" />
                      {timeAgo(p.stats?.last_activity ?? null)}
                    </p>
                    <button
                      onClick={() => openProject(p.id)}
                      className="rounded-lg border border-accent/25 bg-accent/5 px-4 py-2 text-xs font-medium text-foreground transition-colors hover:border-accent/60 hover:bg-accent/15 hover:text-accent"
                    >
                      Open workspace <span aria-hidden="true">→</span>
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </main>

      {showCreate && (
        <CreateProjectDialog
          onClose={() => setShowCreate(false)}
          onCreated={(id) => {
            setShowCreate(false);
            router.push(`/p/${id}`);
          }}
        />
      )}
    </div>
  );
}
