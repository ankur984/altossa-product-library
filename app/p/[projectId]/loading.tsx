export default function ProjectSectionLoading() {
  return (
    <div className="space-y-5 px-6 py-6" aria-label="Loading project section">
      <div className="h-8 w-48 animate-pulse rounded-lg bg-surface" />
      <div className="h-10 w-full max-w-xl animate-pulse rounded-lg bg-surface" />
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
        {Array.from({ length: 8 }, (_, index) => (
          <div key={index} className="aspect-[4/5] animate-pulse rounded-lg bg-surface" />
        ))}
      </div>
    </div>
  );
}
