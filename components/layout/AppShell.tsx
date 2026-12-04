"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChatProvider, useChat } from "@/components/chat/ChatContext";
import { ChatPanel } from "@/components/chat/ChatPanel";
import { ProductDetailModal } from "@/components/catalog/ProductDetailModal";
import { ProductCategoryControl } from "@/components/catalog/ProductCategoryControl";
import { useProject } from "@/components/project/ProjectContext";
import { ImportFromProjectDialog } from "@/components/project/ImportFromProjectDialog";
import { CatalogCacheProvider } from "@/components/project/CatalogCacheContext";
import { ProjectPresentationProvider, useProjectPresentation } from "@/components/project/ProjectPresentationContext";
import { BrandLogo } from "@/components/common/BrandLogo";
import { featureFlags } from "@/lib/featureFlags";

const MIN_WIDTH = 320;
const MAX_WIDTH = 640;
const DEFAULT_WIDTH = 360;
const COLLAPSED_WIDTH = 60;
const STORAGE_KEY = "altossa-chat-width";
const COLLAPSED_KEY = "altossa-chat-collapsed";

const getViewportMaxWidth = () =>
  Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.floor(window.innerWidth * 0.4)));

function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { projectId, project } = useProject();
  const { selectedProduct, closeProduct, bumpCatalog } = useChat();
  const {
    selectedItems,
    addSelectedToPresentation,
    addingToPresentation,
    selectionMessage,
    clearSelection,
    selectionModeActive,
  } = useProjectPresentation();
  const [mobileView, setMobileView] = useState<"catalogue" | "chat">("catalogue");
  const [chatWidth, setChatWidth] = useState(DEFAULT_WIDTH);
  const [collapsed, setCollapsed] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const dragging = useRef(false);

  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect -- one-time hydration from a browser-only API (localStorage), not available during SSR */
    const storedWidth = Number(localStorage.getItem(STORAGE_KEY));
    if (storedWidth >= MIN_WIDTH && storedWidth <= MAX_WIDTH) {
      setChatWidth(Math.min(storedWidth, getViewportMaxWidth()));
    } else {
      setChatWidth(Math.min(DEFAULT_WIDTH, getViewportMaxWidth()));
    }
    setCollapsed(localStorage.getItem(COLLAPSED_KEY) === "1");
    setHydrated(true);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    localStorage.setItem(STORAGE_KEY, String(chatWidth));
  }, [chatWidth, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
  }, [collapsed, hydrated]);

  const onDragStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      if (collapsed) return;
      dragging.current = true;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      const onMove = (ev: MouseEvent) => {
        if (!dragging.current) return;
        const next = Math.min(getViewportMaxWidth(), Math.max(MIN_WIDTH, ev.clientX));
        setChatWidth(next);
      };
      const onUp = () => {
        dragging.current = false;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [collapsed]
  );

  const navLink = (href: string, label: string) => (
    <Link
      href={href}
      // These section routes are dynamic (they live under /p/[projectId]),
      // so Next's default "auto" prefetch - which only prefetches a static
      // shell - prefetches nothing for them. Force a full prefetch instead:
      // the 4 tabs are always visible in the header, so this warms the
      // router cache for all of them right away and makes switching
      // between Catalogue/Brands/Manufacturers/Inspiration instant instead
      // of waiting on a cold RSC fetch on the first click to each tab.
      prefetch={true}
      aria-current={pathname === href.split("?")[0] ? "page" : undefined}
      className="project-header-nav-link"
    >
      {label}
    </Link>
  );

  const collapsedOnDesktop = collapsed && mobileView !== "chat";

  return (
    <div className="app-canvas flex h-screen flex-col">
      <header className="app-bar flex flex-shrink-0 items-center justify-between border-b border-border bg-header px-6 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-5">
          <div className="flex shrink-0 items-center gap-3">
            <Link href={`/p/${projectId}`} aria-label="Altossa Product Library home" className="shrink-0">
              <BrandLogo />
            </Link>
            {project && (
              <>
                <span className="text-muted">/</span>
                <span className="text-sm text-foreground">{project.name}</span>
                <span aria-hidden="true" className="hidden h-5 w-px bg-border sm:block" />
              </>
            )}
          </div>
          <nav className="project-header-nav hidden min-w-0 flex-1 items-center gap-1 overflow-x-auto sm:flex">
                {navLink(`/p/${projectId}`, "Catalogue")}
                {navLink(`/p/${projectId}/brands`, "Brands")}
                {navLink(`/p/${projectId}/inspiration`, "Inspiration")}
                {navLink(`/p/${projectId}/manufacturers`, "Manufacturers")}
                {navLink(`/p/${projectId}/brand-import`, "Brand Import")}
                {featureFlags.batchIntake && navLink(`/p/${projectId}/batch-intake`, "Batch Intake")}
                {navLink(`/p/${projectId}/presentation`, "PPT / Presentation")}
                <span aria-hidden="true" className="mx-1.5 h-5 shrink-0 border-l border-border" />
                <span className="shrink-0 pl-1">
                  {navLink(`/library?fromProjectId=${encodeURIComponent(projectId)}`, "Library")}
                </span>
          </nav>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => window.location.reload()}
            className="hidden h-8 w-8 items-center justify-center rounded-full border border-border text-muted transition-colors hover:border-accent/50 hover:text-foreground sm:flex"
            title="Refresh"
          >
            ↻
          </button>
          <button
            onClick={() => setShowImport(true)}
            className="hidden h-8 w-8 items-center justify-center rounded-md border border-border text-muted transition-colors hover:border-accent/50 hover:text-foreground sm:flex 2xl:h-auto 2xl:w-auto 2xl:gap-1.5 2xl:px-3 2xl:py-1.5 2xl:text-xs"
            aria-label="Import from project"
            title="Import brands, products, or inspiration from another project"
          >
            <svg className="h-4 w-4 2xl:hidden" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M12 3v11m0 0 3-3m-3 3-3-3M5 16v4h14v-4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="hidden 2xl:inline">Import from project</span>
          </button>
          <Link
            href="/"
            className="hidden h-8 w-8 items-center justify-center rounded-md border border-border text-muted transition-colors hover:border-accent/50 hover:text-foreground sm:flex 2xl:h-auto 2xl:w-auto 2xl:gap-1.5 2xl:px-3 2xl:py-1.5 2xl:text-xs"
            aria-label="Switch project"
            title="Switch project"
          >
            <svg className="h-4 w-4 2xl:hidden" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M4 7h15m0 0-3-3m3 3-3 3M20 17H5m0 0 3-3m-3 3 3 3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="hidden 2xl:inline">Switch project</span>
          </Link>
          <div className="flex gap-2 sm:hidden">
            <button
              onClick={() => setMobileView("catalogue")}
              className={`rounded-full px-3 py-1 text-xs transition-colors ${
                mobileView === "catalogue" ? "bg-accent text-accent-foreground" : "text-muted"
              }`}
            >
              Catalogue
            </button>
            <button
              onClick={() => setMobileView("chat")}
              className={`rounded-full px-3 py-1 text-xs transition-colors ${
                mobileView === "chat" ? "bg-accent text-accent-foreground" : "text-muted"
              }`}
            >
              Chat
            </button>
          </div>
        </div>
      </header>

      {(selectedItems.length > 0 || selectionModeActive) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-6 py-2">
          <span className="mr-auto text-xs text-foreground" aria-live="polite">
            {selectedItems.length} item{selectedItems.length === 1 ? "" : "s"} selected
            {selectionMessage && <span className="ml-2 text-muted">{selectionMessage}</span>}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {selectedItems.some((item) => item.type === "product") && (
              <ProductCategoryControl
                productIds={selectedItems.filter((item) => item.type === "product").map((item) => item.id)}
                placeholder="Change category of selected"
              />
            )}
            <button
              type="button"
              onClick={() => void addSelectedToPresentation()}
              disabled={addingToPresentation || selectedItems.length === 0}
              className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-foreground hover:bg-accent-hover disabled:opacity-50"
            >
              {addingToPresentation ? "Adding…" : "Add selection to PPT"}
            </button>
            <button
              type="button"
              onClick={clearSelection}
              disabled={selectedItems.length === 0}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
            >
              Clear selection
            </button>
          </div>
        </div>
      )}
      {selectionMessage && selectedItems.length === 0 && !selectionModeActive && (
        <p className="border-b border-border bg-surface px-6 py-2 text-xs text-muted" role="status">{selectionMessage}</p>
      )}

      <div className="flex min-h-0 flex-1">
        <aside
          style={{
            width: collapsedOnDesktop ? COLLAPSED_WIDTH : chatWidth,
            maxWidth: mobileView === "chat" ? undefined : "min(640px, max(320px, 40vw))",
            willChange: "width",
          }}
          className={`min-w-0 flex-shrink-0 flex-col overflow-hidden border-r border-border bg-chat-panel transition-[width] duration-150 ease-out ${
            mobileView === "chat" ? "!w-full flex" : "hidden sm:flex"
          }`}
        >
          {collapsedOnDesktop ? (
            <div className="flex h-full w-full flex-col items-center gap-4 py-4">
              <button
                type="button"
                onClick={() => setCollapsed(false)}
                aria-label="Expand chat sidebar"
                title="Expand chat sidebar"
                className="flex h-9 w-9 items-center justify-center rounded-lg border border-border text-muted transition-colors hover:border-accent/50 hover:text-foreground"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M9 18l6-6-6-6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <div className="h-px w-7 bg-border" />
              <button
                type="button"
                onClick={() => setCollapsed(false)}
                aria-label="Open chat panel"
                title="Open chat panel"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-muted transition-colors hover:bg-background hover:text-foreground"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l1.8-3.1A7.5 7.5 0 1 1 20 11.5Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
                  <path d="M8.5 11.5h7M8.5 14.5h4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          ) : (
            <div className="flex min-h-0 min-w-0 w-full flex-1">
              <ChatPanel onCollapse={() => setCollapsed(true)} />
            </div>
          )}
        </aside>

        {!collapsedOnDesktop && (
          <div
            onMouseDown={onDragStart}
            className="hidden w-1.5 flex-shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-accent/30 sm:block"
            title="Drag to resize"
          />
        )}

        <main
          data-sidebar-collapsed={collapsedOnDesktop}
          className={`app-canvas min-h-0 min-w-0 flex-1 overflow-y-auto ${
            mobileView === "catalogue" ? "block" : "hidden sm:block"
          }`}
        >
          {children}
        </main>
      </div>

      {selectedProduct && <ProductDetailModal product={selectedProduct} onClose={closeProduct} />}
      {showImport && (
        <ImportFromProjectDialog
          projectId={projectId}
          onClose={() => setShowImport(false)}
          onImported={bumpCatalog}
        />
      )}
    </div>
  );
}

export function AppShell({ projectId, children }: { projectId: string; children: React.ReactNode }) {
  return (
    <ChatProvider projectId={projectId}>
      <ProjectPresentationProvider projectId={projectId}>
        <CatalogCacheProvider>
          <Shell>{children}</Shell>
        </CatalogCacheProvider>
      </ProjectPresentationProvider>
    </ChatProvider>
  );
}
