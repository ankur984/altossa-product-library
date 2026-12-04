/** "Lina, sedia in legno, design Federica Biasi": the designer is not part of the product name. */
export function splitDesignerCredit(title: string): { name: string; designer: string | null } {
  const match = title.match(/^(.+?,.+?)[,\s]+[Dd]esign(?:ed by)?\s+(\p{Lu}[\p{L}.'\u2019-]*(?:\s+(?:(?:e|and|&|de|di|van|von)\s+)?\p{Lu}[\p{L}.'\u2019-]*)+)$/u);
  return match ? { name: match[1].replace(/[,\s]+$/, ""), designer: match[2] } : { name: title, designer: null };
}
