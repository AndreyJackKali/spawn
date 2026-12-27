const id = /^[A-Za-z0-9_-]{43}$/;
const phases = [
  "prepared",
  "active",
  "returning",
  "returned",
  "aborted",
] as const;
export type Session = {
  world: string;
  label: string;
  origin: string;
  phase: (typeof phases)[number];
  generation: number;
  expiresAt: number;
  remainingMs: number;
  returnUrl?: string;
};
export type Action = "status" | "activate" | "cancel" | "leave";

export function readVisit(search: string) {
  if (search === "?mode=preview") return "preview";
  const params = new URLSearchParams(search);
  const visit = params.get("visit");
  return visit && params.size === 1 && id.test(visit) ? visit : null;
}

function localDev(url: URL) {
  return (
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1"].includes(url.hostname)
  );
}

// Only follow the exact partner endpoint confirmed by the broker. Never read a
// partner origin, return address, room or data-sharing scope from the deep link.
export function parseSession(
  value: unknown,
  visit: string,
  prior?: Session,
): Session {
  const s = value as Session;
  if (
    !s ||
    typeof s.world !== "string" ||
    !s.world ||
    typeof s.label !== "string" ||
    !s.label.trim() ||
    typeof s.origin !== "string" ||
    !phases.includes(s.phase) ||
    !Number.isSafeInteger(s.generation) ||
    s.generation < 0 ||
    !Number.isSafeInteger(s.expiresAt) ||
    !Number.isSafeInteger(s.remainingMs) ||
    s.remainingMs < 0 ||
    s.remainingMs > 30 * 60_000 ||
    (prior &&
      (s.world !== prior.world ||
        s.origin !== prior.origin ||
        s.label !== prior.label ||
        s.generation < prior.generation))
  )
    throw new Error("Invalid visit");

  const world = new URL(s.origin);
  if (
    s.origin !== world.origin ||
    s.origin === location.origin ||
    (world.protocol !== "https:" &&
      !(localDev(world) && localDev(new URL(location.href))))
  ) {
    throw new Error("Invalid world");
  }
  if (s.phase === "returning") {
    if (typeof s.returnUrl !== "string") throw new Error("Missing return");
    const url = new URL(s.returnUrl);
    const code = url.searchParams.get("code");
    if (
      !s.returnUrl.startsWith(s.origin + "/xwib/return?") ||
      url.origin !== s.origin ||
      url.pathname !== "/xwib/return" ||
      url.hash ||
      url.searchParams.size !== 2 ||
      url.searchParams.get("visit") !== visit ||
      !code ||
      !id.test(code)
    )
      throw new Error("Invalid return");
  } else if (s.returnUrl !== undefined) {
    throw new Error("Unexpected return");
  }
  return s;
}

export async function requestSession(
  action: Action,
  visit: string,
  prior: Session | undefined,
  signal: AbortSignal,
) {
  const response = await fetch("/xwib/v1/session", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      visit,
      action,
      generation: action === "status" ? undefined : prior?.generation,
    }),
    signal,
  });
  if (!response.ok) throw new Error("Visit unavailable");
  return parseSession(await response.json(), visit, prior);
}
