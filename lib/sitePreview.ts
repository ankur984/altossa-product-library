// Web page screenshots come from WordPress.com's free mShots service, so the
// address of each previewed link is sent to it.
export const SHOT_WIDTH = 800;
export const SHOT_HEIGHT = 500;

const PRIVATE_HOST = /^(?:localhost|.*\.local|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[)/i;

export function screenshotUrl(url: string | null | undefined, attempt = 0): string | null {
  if (!url) return null;
  try {
    const target = new URL(url);
    if (!/^https?:$/.test(target.protocol) || target.username || target.password) return null;
    if (!target.hostname.includes(".") || PRIVATE_HOST.test(target.hostname)) return null;
    target.hash = "";
    const retry = attempt ? `&retry=${attempt}` : "";
    return `https://s0.wp.com/mshots/v1/${encodeURIComponent(target.toString())}?w=${SHOT_WIDTH}&h=${SHOT_HEIGHT}${retry}`;
  } catch {
    return null;
  }
}

/** Pinterest and Instagram show a sign-in wall to screenshot services; their own picture is better. */
export function prefersOwnImage(url: string): boolean {
  return /\/\/([a-z0-9-]+\.)*(instagram\.com|pinterest\.[a-z.]+|pin\.it)\//i.test(url);
}
