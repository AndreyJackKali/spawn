import { useEffect, useRef, useState } from "react";
import { requestSession, type Action, type Session } from "./session";

type Command = Action | "resume" | "finish";
type View = {
  session?: Session;
  busy?: Exclude<Command, "finish">;
  canControl?: boolean;
  playing?: boolean;
  controlUntil?: number;
  error?: string;
};

const pending: View = { busy: "status" };
const unavailable =
  "Could not confirm this visit. Check its status before continuing.";
const otherTab =
  "This visit is open in another tab. Close that tab and check again.";
const requestLimit = 10_000;
const safetyMargin = 500;
const stop = () => {};

export function useVisit(visit: string, navigate: (url: string) => void) {
  const [view, setView] = useState<View>(pending);
  const [attempt, retry] = useState(0);
  const command = useRef<(action: Command) => void>(stop);

  useEffect(() => {
    let release: (() => void) | undefined;
    let sequence = 0;
    let session: Session | undefined;

    function suspend() {
      sequence++;
      release?.();
      release = undefined;
      command.current = stop;
    }

    // Only one visible tab may drive this browser's guest. Losing the lock,
    // navigating back or hiding the document always requires a fresh read.
    function check() {
      suspend();
      setView(pending);
      if (document.hidden) return;
      const token = sequence;
      const current = () => token === sequence && !document.hidden;

      function failed(error = unavailable) {
        if (!current()) return;
        suspend();
        setView({ error });
      }

      function begin(releaseLock?: () => void) {
        const canControl = !!releaseLock;
        let request: AbortController | undefined;
        let timeout: number;
        let poll: number;
        let expiry: number;
        let validUntil = Infinity;
        let mutating = false;

        function stopRequest() {
          clearTimeout(timeout);
          clearTimeout(poll);
          request?.abort();
          request = undefined;
        }
        release = () => {
          stopRequest();
          clearTimeout(expiry);
          releaseLock?.();
        };

        async function run(action: Command) {
          if (!current() || mutating) return;
          if (!canControl && (action === "activate" || action === "resume"))
            return;
          const started = performance.now();
          // Timers can run late after a sleep or a blocked event loop.
          if (started >= validUntil) return check();
          if (action === "finish") {
            if (session?.phase === "returning") navigate(session.returnUrl!);
            if (session?.phase === "returned" || session?.phase === "aborted")
              navigate(session.origin + "/xwib/resume");
            return;
          }
          stopRequest();
          const controller = (request = new AbortController());
          const fresh = () => current() && request === controller;
          const prior = session;
          mutating = action !== "status";
          if (mutating) setView({ session, canControl, busy: action });
          // Keep the old expiry armed throughout the request and body decoding.
          timeout = window.setTimeout(() => {
            if (fresh()) failed();
          }, requestLimit);
          try {
            const result = await requestSession(
              action === "resume" ? "status" : action,
              visit,
              prior,
              controller.signal,
            );
            if (!fresh()) return;
            const now = performance.now();
            if (now >= validUntil || now - started >= requestLimit)
              return failed();
            stopRequest();
            mutating = false;
            clearTimeout(expiry);
            const done =
              result.phase === "returned" || result.phase === "aborted";
            if (!done) {
              // The broker owns the clock. Charge the whole round trip against
              // its budget and never extend the same grant on a later read.
              const until = started + result.remainingMs - safetyMargin;
              validUntil =
                result.generation === prior?.generation
                  ? Math.min(validUntil, until)
                  : until;
              if (!(validUntil > now)) {
                // The last moments of a lease. Give up control now and ask
                // again once the broker has ended it, without an alarm.
                if (action !== "status") return failed();
                suspend();
                setView(pending);
                const last = window.setTimeout(
                  check,
                  Math.min(result.remainingMs, requestLimit) + safetyMargin,
                );
                release = () => clearTimeout(last);
                return;
              }
              expiry = window.setTimeout(check, validUntil - now);
              poll = window.setTimeout(() => void run("status"), 15_000);
            } else {
              validUntil = Infinity;
            }
            session = result;
            const controlUntil = validUntil;
            setView((prev) => ({
              session: result,
              canControl,
              controlUntil,
              playing:
                canControl &&
                result.phase === "active" &&
                (action === "activate" ||
                  (result.generation === prior?.generation &&
                    (action === "resume" ||
                      (action === "status" && prev.playing)))),
            }));
            // Only a direct response to this tab's explicit action may navigate.
            if (action === "leave" && result.phase === "returning")
              navigate(result.returnUrl!);
            if (action === "cancel" && result.phase === "aborted")
              navigate(result.origin + "/xwib/resume");
          } catch {
            if (fresh()) failed();
          }
        }
        command.current = run;
        void run("status");
      }

      // BFCache restore can fire both pageshow and visibilitychange before
      // the browser has finished dropping the old lock. Allow that release to
      // settle without waiting indefinitely for a second foreground tab.
      const waiting = new AbortController();
      const deadline = window.setTimeout(() => waiting.abort(), 1_500);
      release = () => {
        clearTimeout(deadline);
        waiting.abort();
      };
      async function acquire() {
        let granted = false;
        try {
          if (!navigator.locks) {
            clearTimeout(deadline);
            return begin();
          }
          await navigator.locks.request(
            "xwib:" + visit,
            { signal: waiting.signal },
            (lock) => {
              clearTimeout(deadline);
              if (!current()) return;
              if (!lock) return failed(otherTab);
              granted = true;
              return new Promise<void>(begin);
            },
          );
        } catch {
          if (!current()) return;
          clearTimeout(deadline);
          if (waiting.signal.aborted) return failed(otherTab);
          if (granted) return failed();
          // A browser denying Web Locks can still verify and end a visit.
          begin();
        }
      }
      void acquire();
    }

    const hide = () => {
      suspend();
      setView(pending);
    };
    const show = (event: PageTransitionEvent) => {
      if (event.persisted) check();
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    check();
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      suspend();
    };
  }, [visit, attempt, navigate]);

  return {
    ...view,
    run: (action: Command) => command.current(action),
    check: () => retry((v) => v + 1),
  };
}
