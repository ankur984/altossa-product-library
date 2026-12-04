/** A short, stable name for a card: the end of its signed token. */
export function cardKey(token: string): string {
  return token.slice(-24);
}
