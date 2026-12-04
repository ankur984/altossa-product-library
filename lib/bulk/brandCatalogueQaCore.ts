export type BrandCatalogueQaIssueType = "category" | "image" | "brand" | "duplicate";
export type BrandCatalogueQaIssueStatus = "pending" | "approved" | "dismissed";

export interface BrandCatalogueQaIssue {
  id: string;
  type: BrandCatalogueQaIssueType;
  productId: string | null;
  productName: string;
  existingValue: string | null;
  suggestedValue: string | null;
  evidence: string;
  evidenceUrl: string | null;
  confidence: number;
  status: BrandCatalogueQaIssueStatus;
  relatedProductId?: string | null;
  relatedProductName?: string | null;
}

export interface BrandCatalogueQaReport {
  checkedProductIds: string[];
  issues: BrandCatalogueQaIssue[];
  brandIdentityChecked?: boolean;
  updatedAt?: string;
  error?: string;
}

export function mergeBrandCatalogueQaReports(
  current: BrandCatalogueQaReport | null | undefined,
  incoming: BrandCatalogueQaReport,
): BrandCatalogueQaReport {
  const issuesById = new Map<string, BrandCatalogueQaIssue>();
  for (const issue of current?.issues ?? []) issuesById.set(issue.id, issue);
  for (const issue of incoming.issues) {
    const previous = issuesById.get(issue.id);
    issuesById.set(issue.id, previous && previous.status !== "pending"
      ? { ...issue, status: previous.status }
      : issue);
  }
  return {
    ...current,
    ...incoming,
    checkedProductIds: [...new Set([...(current?.checkedProductIds ?? []), ...incoming.checkedProductIds])],
    issues: [...issuesById.values()],
    updatedAt: incoming.updatedAt ?? new Date().toISOString(),
    brandIdentityChecked: Boolean(current?.brandIdentityChecked || incoming.brandIdentityChecked),
  };
}

export function validateBrandQaSuggestion(
  type: BrandCatalogueQaIssueType,
  suggestion: string,
  allowedValues: string[],
): boolean {
  if (!suggestion.trim()) return false;
  if (type === "duplicate") return allowedValues.includes(suggestion);
  return allowedValues.some((value) => value === suggestion);
}
