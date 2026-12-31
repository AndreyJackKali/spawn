import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { readVisit } from "./session";
import { useVisit } from "./useVisit";

const navigate = (url: string) => location.replace(url);
const messages = {
  status: "Checking your visit…",
  activate: "Opening the room…",
  resume: "Checking room access…",
  leave: "Preparing your return…",
  cancel: "Cancelling your visit…",
};
const moves = {
  up: [0, -1, "↑"],
  left: [-1, 0, "←"],
  down: [0, 1, "↓"],
  right: [1, 0, "→"],
} as const;
type Direction = keyof typeof moves;
const directions = Object.keys(moves) as Direction[];
const start = { x: 0, y: 5 };

// Original, local artwork. The floor uses seven rows in one-point perspective.
function Hall({ guest }: { guest?: typeof start }) {
  const scale = guest ? 0.65 + guest.y * 0.08 : 1;
  return (
    <svg viewBox="0 0 640 400" aria-hidden="true" className="hall">
      <defs>
        <radialGradient id="light">
          <stop stopColor="#cdffd6" />
          <stop offset=".32" stopColor="#6bed9f" />
          <stop offset="1" stopColor="#307661" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="tiles" x2="0" y2="1">
          <stop stopColor="#274535" />
          <stop offset="1" stopColor="#0a1615" />
        </linearGradient>
        <linearGradient id="beam" x2="0" y2="1">
          <stop stopColor="#aafab3" stopOpacity=".55" />
          <stop offset="1" stopColor="#53ce9a" stopOpacity="0" />
        </linearGradient>
        <g id="wall">
          <path fill="#182a29" d="M0 0h68l136 64v153L0 323z" />
          {[0, 1, 2].map((n) => (
            <g
              key={n}
              transform={`translate(${205 - 320 * 0.77 ** n} ${153 - 159 * 0.77 ** n}) scale(${0.77 ** n})`}
            >
              <path fill="#0e1c1b" stroke="#34504b" d="M0 0l97 30v229L0 305z" />
              <path fill="#1b312f" d="M56 20l22 6v243l-22 11z" />
              <path stroke="#9ff3c5" strokeWidth="4" d="M56 51v92" />
              <path fill="#325349" d="M58 192l20-5v14l-20 6z" />
            </g>
          ))}
          <path fill="#223b35" stroke="#0a1b17" d="M0 260l204-58v15L0 323z" />
          <path fill="none" stroke="#7faf98" d="M0 261l204-58" />
          <path stroke="#9bebc4" strokeWidth="4" d="M74 0l154 64" />
        </g>
      </defs>
      <rect width="640" height="400" fill="#0b1717" />
      <path fill="#213832" d="M185 57h270v160H185z" />
      <path fill="url(#tiles)" d="M0 217h640v183H0z" />
      <g stroke="#678c79" opacity=".4">
        {[218, 232, 251, 278, 314, 362].map((y) => (
          <path key={y} d={`M0 ${y}h640`} />
        ))}
        {Array.from({ length: 17 }, (_, i) => (
          <path key={i} d={`M${320 + (i - 8) * 34} 217L${320 + (i - 8) * 133} 400`} />
        ))}
      </g>
      <use href="#wall" />
      <use href="#wall" transform="translate(640 0) scale(-1 1)" />
      <ellipse cx="320" cy="174" rx="246" ry="219" fill="url(#light)" opacity=".5" />
      <path fill="#142721" stroke="#71a48e" strokeWidth="2" d="M250 216v-75a70 70 0 0 1 140 0v75" />
      <path fill="url(#light)" stroke="#c9ffd4" strokeWidth="5" d="M265 216v-75a55 55 0 0 1 110 0v75" />
      <path fill="url(#beam)" d="M265 216h110l116 184H149z" />
      <path stroke="#cbffd4" strokeWidth="3" d="M265 216h110" />
      <g fill="#d8efde" textAnchor="middle" fontFamily="monospace" letterSpacing="4">
        <text x="322" y="48" fontSize="18">
          002
        </text>
      </g>
      {guest && (
        <g
          data-guest=""
          transform={`translate(${320 + guest.x * 39 * scale} ${226 + guest.y * 24}) scale(${scale})`}
        >
          <ellipse cy="1" rx="26" ry="6" fill="#031815" opacity=".7" />
          <g stroke="#0e2622" strokeWidth="3" fill="#e4f8d2">
            <path strokeWidth="9" d="M-9-16v15M9-16v15M-11-26l-8 12M11-26l8 12" />
            <rect x="-13" y="-32" width="26" height="23" rx="9" />
            <rect x="-20" y="-63" width="40" height="34" rx="13" />
            <rect x="-15" y="-55" width="30" height="18" rx="7" fill="#172c28" />
          </g>
          <path stroke="#abffbd" strokeWidth="4" d="M-6-49v6M6-49v6" />
        </g>
      )}
    </svg>
  );
}

type Live = ReturnType<typeof useVisit>;
function Portal({ live }: { live?: Live }) {
  const [preview, setPreview] = useState<"ready" | "playing" | "closed">("ready");
  const [confirm, setConfirm] = useState(false);
  const [position, setPosition] = useState(start);
  const heading = useRef<HTMLHeadingElement>(null);
  const local = !live;
  const session = live?.session;
  const phase = session?.phase ?? preview;
  const playing = live ? !!live.playing : preview === "playing";
  const prepared = phase === "prepared";
  const terminal = phase === "returning" || phase === "returned" || phase === "aborted";
  const canEnter = !live || live.canControl;
  const checking = live?.busy;
  const error = live?.error;
  const exploring = playing && !confirm && !checking && !error;

  useEffect(() => {
    if (!local) return;
    const pause = () => {
      setConfirm(false);
      setPreview((value) => (value === "playing" ? "ready" : value));
    };
    window.addEventListener("pagehide", pause);
    document.addEventListener("visibilitychange", pause);
    return () => {
      window.removeEventListener("pagehide", pause);
      document.removeEventListener("visibilitychange", pause);
    };
  }, [local]);

  useLayoutEffect(() => {
    if (!playing) setPosition(start);
    if (checking || error || terminal || phase === "closed") setConfirm(false);
    heading.current?.focus();
  }, [phase, checking, error, playing, confirm]);

  function exit() {
    setConfirm(true);
  }

  function move(direction: Direction) {
    if (!exploring || document.hidden || performance.now() >= (live?.controlUntil ?? Infinity)) return;
    const [dx, dy] = moves[direction];
    const x = Math.max(-4, Math.min(4, position.x + dx));
    const y = Math.max(0, Math.min(6, position.y + dy));
    if (y === 0 && Math.abs(x) <= 1) return exit();
    setPosition({ x, y });
  }

  useLayoutEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      if (event.key === "Escape" && !event.repeat && (exploring || confirm)) {
        event.preventDefault();
        setConfirm(!confirm);
      }
      if (!exploring) return;
      const direction = directions.find((name) => event.key.toLowerCase() === "arrow" + name);
      if (direction) {
        event.preventDefault();
        move(direction);
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  function leave() {
    if (live) live.run("leave");
    else {
      setPreview("closed");
      window.close();
    }
  }

  const title = confirm
    ? "Leave room 002?"
    : error
      ? "Visit paused"
      : phase === "closed" || terminal
        ? "Guest visit"
        : "Room 002";
  return (
    <>
      <header>
        <strong className="brand">SPAWN</strong>
        <span>{live ? "Guest portal" : "Local preview"}</span>
      </header>
      <main>
        <div className="scene">
          <Hall guest={playing ? position : undefined} />
          {exploring && (
            <button className="arch" aria-label="Exit arch" onClick={exit}>
              <span>Exit</span>
            </button>
          )}
        </div>
        <section>
          <h1 tabIndex={-1} ref={heading}>
            {title}
          </h1>
          {session && (
            <p className="destination">
              {confirm || terminal ? "Return to " : "Visiting from "}
              <strong dir="auto">{session.label}</strong>
              <bdi dir="ltr">{session.origin}</bdi>
            </p>
          )}
          {checking ? (
            <p role="status">{messages[checking]}</p>
          ) : error ? (
            <>
              <p role="alert">{error}</p>
              <button onClick={live?.check}>Check visit</button>
            </>
          ) : phase === "closed" ? (
            <p role="status">Preview ended. Close this tab and go back to your original world.</p>
          ) : terminal ? (
            <>
              <p role="status">
                {phase === "returning"
                  ? "Your return is ready."
                  : phase === "returned"
                    ? "Your visit has ended."
                    : "Your visit was cancelled or expired."}
              </p>
              <button onClick={() => live?.run("finish")}>Return to world</button>
            </>
          ) : confirm ? (
            <>
              <p>
                {live
                  ? "End your guest visit and return to this world."
                  : "Close this preview and switch back to your original tab."}
              </p>
              <div className="actions">
                <button onClick={leave}>{live ? "Return to world" : "Close tab"}</button>
                <button className="secondary" onClick={() => setConfirm(false)}>
                  Stay here
                </button>
              </div>
            </>
          ) : exploring ? (
            <>
              <p>
                Walk with the arrow keys or the controls below. Choose the glowing arch or press Escape
                to leave.
              </p>
              <div className="pad" role="group" aria-label="Walk">
                {directions.map((name) => (
                  <button
                    className={"secondary " + name}
                    key={name}
                    aria-label={"Move " + name}
                    onClick={() => move(name)}
                  >
                    {moves[name][2]}
                  </button>
                ))}
              </div>
              <button onClick={exit}>Return</button>
            </>
          ) : (
            <>
              <p>
                {!canEnter
                  ? "This browser cannot keep guest controls in one tab. You can still return to your world."
                  : !live
                    ? "Explore the room in this tab. Your original world stays open in its own tab. No account, wallet or inventory travels with you."
                    : "Both worlds track this guest visit so you can return. Your account, wallet and inventory stay private."}
              </p>
              <div className="actions">
                {canEnter && (
                  <button
                    onClick={() =>
                      live ? live.run(prepared ? "activate" : "resume") : setPreview("playing")
                    }
                  >
                    {!live || prepared ? "Enter room 002" : "Resume visit"}
                  </button>
                )}
                <button className="secondary" onClick={() => (prepared ? live?.run("cancel") : exit())}>
                  {prepared ? "Cancel visit" : "Return"}
                </button>
              </div>
            </>
          )}
        </section>
      </main>
    </>
  );
}

function Registered({ visit }: { visit: string }) {
  const live = useVisit(visit, navigate);
  return <Portal live={live} />;
}

const visit = window.top === window && !location.hash ? readVisit(location.search) : null;
createRoot(document.getElementById("root")!).render(
  !visit ? (
    <main>
      <section>
        <h1>Invalid guest link</h1>
        <p role="alert">Open the portal again from your original world.</p>
      </section>
    </main>
  ) : visit === "preview" ? (
    <Portal />
  ) : (
    <Registered visit={visit} />
  ),
);
