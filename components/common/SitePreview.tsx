"use client";

import { useEffect, useRef, useState } from "react";
import { SHOT_HEIGHT, SHOT_WIDTH, screenshotUrl } from "@/lib/sitePreview";

// A new screenshot takes a little while; the service sends a small placeholder until then.
const RETRY_DELAYS_MS = [3_000, 5_000, 8_000, 12_000, 20_000, 30_000];

interface Props {
  url: string | null | undefined;
  fallbackSrc?: string | null;
  alt: string;
}

export function SitePreview(props: Props) {
  return <Preview key={props.url ?? ""} {...props} />;
}

function Preview({ url, fallbackSrc, alt }: Props) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [fallbackBroken, setFallbackBroken] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shot = screenshotUrl(url, attempt);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const retry = () => {
    if (attempt >= RETRY_DELAYS_MS.length) {
      setState("failed");
      return;
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setAttempt(attempt + 1), RETRY_DELAYS_MS[attempt]);
  };

  const showFallback = Boolean(fallbackSrc) && !fallbackBroken && state !== "ready";
  const waiting = Boolean(shot) && state === "loading";

  return (
    <div className="relative aspect-[16/10] w-full overflow-hidden bg-background">
      {showFallback ? (
        // eslint-disable-next-line @next/next/no-img-element -- remote picture, shown as is
        <img src={fallbackSrc!} alt={alt} loading="lazy" referrerPolicy="no-referrer" onError={() => setFallbackBroken(true)} className="absolute inset-0 h-full w-full object-contain p-2" />
      ) : state !== "ready" ? (
        <span className={`absolute inset-0 flex items-center justify-center text-xs text-muted ${waiting ? "animate-pulse" : ""}`}>
          {waiting ? "Loading preview…" : "No preview"}
        </span>
      ) : null}
      {shot && state !== "failed" && (
        // eslint-disable-next-line @next/next/no-img-element -- third-party screenshot, size checked on load
        <img
          src={shot}
          alt={`Preview of ${alt}`}
          loading="lazy"
          referrerPolicy="no-referrer"
          onLoad={(event) => {
            if (event.currentTarget.naturalWidth >= SHOT_WIDTH * 0.75) setState("ready");
            else retry();
          }}
          onError={retry}
          width={SHOT_WIDTH}
          height={SHOT_HEIGHT}
          className={`absolute inset-0 h-full w-full object-cover object-top ${state === "ready" ? "opacity-100" : "opacity-0"}`}
        />
      )}
    </div>
  );
}
