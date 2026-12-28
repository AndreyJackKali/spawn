// All authority changes for one pseudonymous visit pass through one transaction.
// No account, inventory, location, host session or bearer token belongs here.
export const PREPARE_MS = 120_000;
export const VISIT_MS = 30 * 60_000;
export const RETURN_MS = 90_000;
export const RETAIN_MS = 24 * 60 * 60_000;

function terminal(v, phase, now) {
  v.phase = phase;
  v.generation++;
  v.expiresAt = now;
  delete v.returnCode;
  delete v.deadline;
}

function advanceClock(v, now) {
  if (v.phase === "prepared" && v.expiresAt <= now) {
    terminal(v, "aborted", now);
  } else if (v.deadline <= now) {
    // The guest capability is a lease. Nobody can renew it from a delayed packet.
    terminal(v, "returned", now);
  } else if (v.phase === "returning" && v.expiresAt <= now) {
    // Only this serialized decision may roll back an unredeemed return.
    v.generation++;
    v.phase = "active";
    v.expiresAt = v.deadline;
    delete v.returnCode;
  }
}

const failure = (status, error) => ({ status, body: { error } });
const fields = [
  "world",
  "origin",
  "visit",
  "state",
  "challenge",
  "codeHash",
  "returnChallenge",
];

export function transition(previous, cmd, now) {
  let v = previous && { ...previous };
  const fail = (status, code) => ({ record: v, ...failure(status, code) });
  if (v) advanceClock(v, now);
  // A dropped prepare may still be in flight. Fence even an unseen visit
  // before the partner releases its guest. A delayed prepare must lose.
  // The worker first asks for an abort of a known visit, which creates nothing.
  if (!v && cmd.action === "abort" && !cmd.known) {
    v = {
      visit: cmd.visit,
      world: cmd.world,
      origin: cmd.origin,
      phase: "aborted",
      generation: 1,
      expiresAt: now,
      purgeAt: now + RETAIN_MS,
    };
  }
  if (!v && cmd.action !== "prepare") return fail(404, "unknown_visit");
  if (
    v &&
    (v.visit !== cmd.visit ||
      (cmd.world && (v.world !== cmd.world || v.origin !== cmd.origin)))
  ) {
    return fail(404, "unknown_visit");
  }
  if (cmd.browser && (!v.arrived || cmd.proof !== v.challenge))
    return fail(403, "wrong_session");

  switch (cmd.action) {
    case "prepare":
      if (v) {
        if (fields.some((k) => cmd[k] !== v[k]))
          return fail(409, "visit_conflict");
        break; // lost reply, never renew a deadline or mint another grant
      }
      if (!cmd.admit) return fail(403, "admission_closed");
      v = {
        ...Object.fromEntries(fields.map((k) => [k, cmd[k]])),
        generation: 0,
        phase: "prepared",
        arrived: false,
        expiresAt: now + PREPARE_MS,
        purgeAt: now + PREPARE_MS + VISIT_MS + RETAIN_MS,
      };
      break;
    case "arrive":
      // Redeliver the same grant on a lost redirect, without renewing it.
      if (v.phase !== "prepared") return fail(409, "code_unavailable");
      if (!cmd.admit) return fail(403, "admission_closed");
      if (
        cmd.proof !== v.challenge ||
        cmd.state !== v.state ||
        cmd.codeHash !== v.codeHash
      ) {
        return fail(403, "invalid_grant");
      }
      v.arrived = true;
      break;
    case "activate":
      if (cmd.generation !== v.generation || v.phase !== "prepared")
        return fail(409, "check_status");
      if (!cmd.admit || !v.arrived) return fail(403, "admission_closed");
      v.generation++;
      v.phase = "active";
      v.expiresAt = v.deadline = now + VISIT_MS;
      break;
    case "leave":
      if (cmd.generation !== v.generation || v.phase !== "active")
        return fail(409, "check_status");
      v.phase = "returning";
      v.returnCode = cmd.newCode;
      v.expiresAt = Math.min(now + RETURN_MS, v.deadline);
      break;
    case "redeem":
      if (cmd.proof !== v.returnChallenge) return fail(403, "wrong_session");
      if (v.phase === "returned" && cmd.codeHash === v.receipt) break;
      if (v.phase !== "returning" || v.returnCode !== cmd.code)
        return fail(409, "check_status");
      v.receipt = cmd.codeHash;
      terminal(v, "returned", now);
      break;
    case "cancel":
    case "abort":
      if (v.phase === "aborted") break;
      if (
        v.phase !== "prepared" ||
        (cmd.browser && cmd.generation !== v.generation)
      ) {
        return fail(409, "check_status");
      }
      terminal(v, "aborted", now);
      break;
    case "status":
      break;
    default:
      return fail(400, "unknown_action");
  }
  const { world, origin, phase, generation, expiresAt } = v;
  const body = { world, origin, phase, generation, expiresAt };
  if (cmd.browser) {
    body.remainingMs =
      phase === "aborted" || phase === "returned"
        ? 0
        : Math.max(0, expiresAt - now);
  }
  if (!cmd.browser && phase === "prepared") body.arrived = v.arrived;
  if (cmd.browser && phase === "returning") {
    const to = new URL("/xwib/return", origin);
    to.search = new URLSearchParams({ visit: v.visit, code: v.returnCode });
    body.returnUrl = to.href;
  }
  return { record: v, status: 200, body };
}
