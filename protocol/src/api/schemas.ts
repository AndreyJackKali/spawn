import { z } from "zod";
import { hasVisibleLabel as hasVisibleText } from "./visibleText";
const str = z.string(),
  id = str.min(1),
  visibility = z.enum(["private", "public"]),
  nonneg = z.number().int().nonnegative(),
  decimal = str.regex(/^\d+(\.\d+)?$/),
  // Lamports are the indivisible Solana unit: a quote field naming them
  // cannot carry a fraction (or a non-canonical leading zero), unlike the
  // micro-USD decimals above. Same integer-string form runDiagnostics uses.
  lamports = str.regex(/^(0|[1-9][0-9]*)$/);
// Stable generated identifiers/timestamps use visibility validation. Retained
// prose stays under its original string grammar: native writers admit empty
// backstories and trim-only text, and unsuccessful route configuration keeps
// incomplete price metadata so the UI can explain why it is unavailable.
// Optionality belongs to the field; present text uses one validation rule.
const visibleText = (field: string, whenPresent = false) =>
  str.refine(hasVisibleText, {
    message: `${field} must contain visible text${whenPresent ? " when present" : ""}`,
  });
// Decimal strings name the same amount when their normalized spellings
// match ("100" and "100.0"); compare textually so long amounts keep
// full precision.
const sameDecimal = (a: string, b: string) => {
  const normalize = (value: string) => {
    const [whole, fraction = ""] = value.split(".");
    return `${whole.replace(/^0+(?=\d)/, "")}.${fraction.replace(/0+$/, "")}`;
  };
  return normalize(a) === normalize(b);
};
export const model = z.object({
  route_id: visibleText("model.route_id"),
  provider: str,
  model: str,
  purpose: z.enum(["generation", "decision"]),
  enabled: z.boolean(),
  authorized: z.boolean().optional(),
  input_token_limit: nonneg,
  output_token_limit: nonneg,
  pricing_version: str.nullable(),
  configured: z.boolean().optional(),
  available: z.boolean().optional(),
  unavailable_reason: str.nullable().optional(),
  input_micro_usd_per_token: decimal.nullable(),
  output_micro_usd_per_token: decimal.nullable(),
  supported_output_schema: visibleText("model.supported_output_schema").optional(),
}).refine(
  (value) =>
    value.available !== true ||
    value.unavailable_reason === undefined ||
    value.unavailable_reason === null,
  {
    path: ["unavailable_reason"],
    message: "Available model must not include an unavailable_reason",
  },
).refine(
  (value) =>
    value.available !== undefined ||
    value.unavailable_reason === undefined ||
    value.unavailable_reason === null,
  {
    path: ["unavailable_reason"],
    message: "unavailable_reason requires available to be specified",
  },
).refine(
  (value) =>
    value.available !== false ||
    hasVisibleText(value.unavailable_reason ?? ""),
  {
    path: ["unavailable_reason"],
    message: "Unavailable model must include an unavailable_reason",
  },
).refine(
  (value) => value.available !== true || (value.input_micro_usd_per_token === null) ===
    (value.output_micro_usd_per_token === null),
  { path: ["output_micro_usd_per_token"],
    message: "Available model input and output token prices must be present together" },
).superRefine((value, ctx) => {
  if (value.available !== true) return;
  for (const field of ["provider", "model", "pricing_version"] as const) {
    const text = value[field];
    if (text !== null && !hasVisibleText(text)) ctx.addIssue({ code: "custom", path: [field],
      message: `model.${field} must contain visible text` });
  }
});
export const agent = z.object({
  agent_id: visibleText("agent.agent_id"),
  project_id: visibleText("agent.project_id"),
  owner_id: visibleText("agent.owner_id", true).optional(),
  version: z.number().int().positive(),
  status: z.enum(["active", "disabled"]),
  name: id,
  model_route_id: visibleText("agent.model_route_id"),
  system_instructions: str,
  backstory: str,
  visibility,
  verified_mint_address: visibleText("agent.verified_mint_address", true).nullable().optional(),
});
// A run identifier that renders as nothing (empty, whitespace, zero-width,
// braille blank) is not an identifier: agent_id / model_route_id / attempt_id
// must be absent or carry visible text; required run_id and nested
// attempts[].attempt_id (which the transform copies to the outer field
// when it is omitted) must carry visible text too. A blank
// attempt_id otherwise survives the transform below when no complete attempt
// history is present to contradict it.
const requiredRunIdentifier = (
  field: string,
  message = `run.${field} must contain visible text`,
) =>
  str.refine(
    (value) => hasVisibleText(value),
    { message },
  );
// Separate helpers keep the required fields typed as string, not
// string | undefined.
const visibleRunIdentifier = (field: string) =>
  requiredRunIdentifier(
    field,
    `run.${field} must contain visible text when present`,
  ).optional();
export const run = z
  .object({
    run_id: requiredRunIdentifier("run_id"),
    revision: nonneg,
    state: z.enum([
      "queued",
      "running",
      "awaiting_input",
      "succeeded",
      "failed",
      "cancelled",
    ]),
    agent_id: visibleRunIdentifier("agent_id"),
    agent_version: nonneg.optional(),
    model_route_id: visibleRunIdentifier("model_route_id"),
    attempt_id: visibleRunIdentifier("attempt_id"),
    attempt_count: nonneg.optional(),
    attempts: z
      .array(
        z.object({
          attempt_id: requiredRunIdentifier("attempt_id"),
          number: nonneg,
          state: visibleText("run.attempts state"),
          // A non-null error_code names the failure; a blank-rendering
          // one would be derived into a blank top-level error below.
          error_code: requiredRunIdentifier(
            "error_code",
            "run.attempts error_code must contain visible text when present",
          ).nullable(),
        }).refine(
          // A succeeded attempt names no failure: the run-level rule
          // (succeeded run, no error) and the workflow-step rule both
          // reject success beside an error_code, and every fixture
          // succeeded attempt carries null.
          (attempt) =>
            attempt.state !== "succeeded" || attempt.error_code === null,
          {
            path: ["error_code"],
            message: "A succeeded attempt must not carry an error_code",
          },
        ),
      )
      .refine(
        (items) =>
          new Set(items.map((item) => item.attempt_id)).size === items.length,
        { message: "Duplicate attempt_id in run.attempts" },
      )
      .refine(
        (items) =>
          new Set(items.map((item) => item.number)).size === items.length,
        { message: "Duplicate attempt number in run.attempts" },
      )
      .optional(),
    calls_used: nonneg.optional(),
    steps_used: nonneg.optional(),
    helpers_used: nonneg.optional(),
    spent_micro_usd: decimal.optional(),
    held_micro_usd: decimal.optional(),
    // Native completion enforces trim-only nonblank text. Read the exact
    // stored result, including accepted zero-width/script-shaping content.
    output: str.refine((value) => value.trim().length > 0, {
      message: "run.output must contain nonblank text when present",
    })
      .nullable()
      .optional(),
    error: z
      .object({
        // An error whose code renders as nothing names no failure.
        code: requiredRunIdentifier(
          "error.code",
          "run.error.code must contain visible text",
        ),
        // A message that renders as nothing explains no failure, even
        // though its code must already carry visible text.
        message: requiredRunIdentifier(
          "error.message",
          "run.error.message must contain visible text",
        ),
      })
      .nullable()
      .optional(),
    clarification: z
      .object({
        clarification_id: visibleText("run.clarification.clarification_id"),
        question: str,
      })
      .nullable()
      .optional(),
    usage: z
      .object({
        spent_micro_usd: decimal.optional(),
        held_micro_usd: decimal.optional(),
      })
      .optional(),
  })
  .refine(
    (value) =>
      value.state !== "awaiting_input" ||
      (value.clarification !== undefined && value.clarification !== null),
    {
      path: ["clarification"],
      message: "run.clarification is required when run.state is awaiting_input",
    },
  )
  .refine(
    (value) =>
      value.attempt_count === undefined ||
      value.attempts === undefined ||
      value.attempt_count >= value.attempts.length,
    {
      path: ["attempt_count"],
      message: "run.attempt_count must be at least run.attempts.length",
    },
  )
  // Attempts are numbered from 1, so a listed attempt numbered 5 is the
  // fifth attempt: attempt_count below that number contradicts the
  // history it counts, even when the truncated list itself is shorter
  // than the count. A count above the highest listed number stays
  // valid: the history may omit later attempts.
  .refine(
    (value) =>
      value.attempt_count === undefined ||
      value.attempts === undefined ||
      value.attempts.every(
        (attempt) => value.attempt_count! >= attempt.number,
      ),
    {
      path: ["attempt_count"],
      message:
        "run.attempt_count must be at least the highest run.attempts number",
    },
  )
  // usage mirrors the top-level amounts (the transform below fills each
  // from the other), so a payload carrying both spellings of one amount
  // must not disagree about what was spent or held.
  .superRefine((value, ctx) => {
    for (const field of ["spent_micro_usd", "held_micro_usd"] as const) {
      const mirrored = value.usage?.[field];
      const topLevel = value[field];
      if (
        mirrored !== undefined &&
        topLevel !== undefined &&
        !sameDecimal(mirrored, topLevel)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["usage", field],
          message: `run.usage.${field} must match run.${field}`,
        });
      }
    }
  })
  .transform((value, ctx) => {
    const attempts = value.attempts;
    const completeAttempts = attempts !== undefined &&
      (value.attempt_count === undefined || value.attempt_count === attempts.length);
    const attempt = completeAttempts && attempts.length
      ? attempts.reduce((latest, item) =>
          item.number >= latest.number ? item : latest,
        )
      : undefined;

    // A truncated history may omit the actual latest attempt.
    if (completeAttempts) {
      if (value.attempt_id !== undefined && value.attempt_id !== attempt?.attempt_id) {
        ctx.addIssue({
          code: "custom",
          path: ["attempt_id"],
          message: "run.attempt_id must match the latest attempt",
        });
      }
      if (value.error && value.error.code !== attempt?.error_code) {
        ctx.addIssue({
          code: "custom",
          path: ["error", "code"],
          message: "run.error.code must match the latest attempt error_code",
        });
      }
      if (
        attempt &&
        (value.state === "succeeded" ||
          value.state === "failed" ||
          value.state === "cancelled") &&
        (attempt.state === "succeeded" ||
          attempt.state === "failed" ||
          attempt.state === "cancelled") &&
        attempt.state !== value.state
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["state"],
          message: "run.state must match the latest attempt state",
        });
      }
      // A terminal run claims the work is over, so with the complete
      // attempt history in hand its latest attempt cannot still be
      // queued, running or awaiting input: that attempt is outstanding
      // work the run state says no longer exists. A truncated history
      // (attempt_count above the listed attempts) may omit the finished
      // attempt, so it stays readable above.
      if (
        attempt &&
        (value.state === "succeeded" ||
          value.state === "failed" ||
          value.state === "cancelled") &&
        (attempt.state === "queued" ||
          attempt.state === "running" ||
          attempt.state === "awaiting_input")
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["state"],
          message:
            "run.state must not be terminal while the latest attempt is unfinished",
        });
      }
    }
    const error =
      value.error ??
      (attempt?.error_code
        ? {
            code: attempt.error_code,
            message: attempt.error_code.replaceAll("_", " ").toLowerCase(),
          }
        : null);
    if (value.state === "succeeded" && error !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["error"],
        message: "run.error must be null when run.state is succeeded",
      });
    }
    return {
      ...value,
      attempt_id: value.attempt_id ?? attempt?.attempt_id,
      attempt_count: value.attempt_count ?? value.attempts?.length,
      error,
      spent_micro_usd: value.spent_micro_usd ?? value.usage?.spent_micro_usd,
      held_micro_usd: value.held_micro_usd ?? value.usage?.held_micro_usd,
      usage: {
        spent_micro_usd: value.usage?.spent_micro_usd ?? value.spent_micro_usd,
        held_micro_usd: value.usage?.held_micro_usd ?? value.held_micro_usd,
      },
    };
  });
// Read-only projection of the existing protected, non-content diagnostic receipt.
export const runDiagnostics = z.object({
  calls: z
    .array(
      z.object({
        call_id: visibleText("runDiagnostics call_id").max(160),
        state: z.enum([
          "reserved",
          "dispatched",
          "settled",
          "outcome_unknown",
          "released",
        ]),
        held_micro_usd: str.regex(/^(0|[1-9][0-9]*)$/).max(30),
        spent_micro_usd: str.regex(/^(0|[1-9][0-9]*)$/).max(30).nullable(),
        diagnostic: z.object({
          version: z.literal(1),
          evidence_complete: z.boolean(),
          response_finish_reason: z
            .enum([
              "stop",
              "length",
              "content_filter",
              "tool_calls",
              "function_call",
              "error",
              "other",
            ])
            .nullable()
            .optional(),
          output_json_state: z.enum(["parsed", "invalid_json"]).optional(),
          action_schema_issues: z
            .array(
              z.object({
                code: z.enum([
                  "invalid_type",
                  "too_big",
                  "too_small",
                  "invalid_format",
                  "not_multiple_of",
                  "unrecognized_keys",
                  "invalid_union",
                  "invalid_key",
                  "invalid_element",
                  "invalid_value",
                  "custom",
                  "other",
                ]),
                path: z
                  .array(
                    z.union([
                      z.enum([
                        "type",
                        "text",
                        "memories",
                        "question",
                        "operation",
                        "left",
                        "right",
                        "helper_ids",
                        "summary",
                        "specialists",
                        "key",
                        "name",
                        "instructions",
                        "role",
                        "steps",
                        "step_id",
                        "brief",
                        "specialist_key",
                        "depends_on",
                        "decision",
                        "candidate_hash",
                        "evidence",
                        "field",
                        "item",
                      ]),
                      z.number().int().min(0).max(999),
                    ]),
                  )
                  .max(3),
              }),
            )
            .max(4)
            .optional(),
          structured_output_rejection: z.enum(["raw_json", "schema", "contract"]).optional(),
          settlement: z
            .object({
              output_tokens: nonneg.max(Number.MAX_SAFE_INTEGER),
              settled_micro_usd: str.regex(/^(0|[1-9][0-9]*)$/).max(30),
            })
            .optional(),
        }),
      }).refine(
        (call) =>
          call.spent_micro_usd === null ||
          call.diagnostic.settlement === undefined ||
          call.diagnostic.settlement.settled_micro_usd === call.spent_micro_usd,
        {
          path: ["diagnostic", "settlement", "settled_micro_usd"],
          message:
            "runDiagnostics call diagnostic.settlement.settled_micro_usd must match spent_micro_usd",
        },
      )
      // Settlement is the act of charging an amount against the hold:
      // a call that already reads settled while neither spent_micro_usd
      // nor the settlement projection names an amount states that funds
      // moved without naming how much (the same rule characterJob
      // applies to a settled reservation). Either spelling may carry
      // the amount, as before; an unsettled call may not know it yet.
      .refine(
        (call) =>
          call.state !== "settled" ||
          call.spent_micro_usd !== null ||
          call.diagnostic.settlement !== undefined,
        {
          path: ["spent_micro_usd"],
          message:
            "Settled runDiagnostics call must carry spent_micro_usd or a settlement",
        },
      )
      // The settlement projection is written after both settlement
      // commits, so it cannot ride beside a call that has not settled:
      // a reserved, dispatched, outcome-unknown or released call
      // carrying one reports a settlement that never happened.
      .refine(
        (call) =>
          call.state === "settled" ||
          call.diagnostic.settlement === undefined,
        {
          path: ["diagnostic", "settlement"],
          message:
            "Only a settled runDiagnostics call may carry a settlement",
        },
      )
      // spent_micro_usd is the other spelling of the settled amount, so
      // it cannot ride beside a call that has not spent either: a
      // reserved call has not been dispatched yet, and a released call
      // returned its hold without settling (the settlement projection
      // above is already refused in both states). A dispatched or
      // outcome-unknown call may already know what it spent, so those
      // states keep carrying the amount as before.
      .refine(
        (call) =>
          (call.state !== "reserved" && call.state !== "released") ||
          call.spent_micro_usd === null,
        {
          path: ["spent_micro_usd"],
          message:
            "Reserved or released runDiagnostics call must not carry spent_micro_usd",
        },
      ),
    )
    .max(8)
    .refine(
      (calls) => new Set(calls.map((call) => call.call_id)).size === calls.length,
      { message: "Duplicate call_id in runDiagnostics" },
    ),
});
export type RunDiagnostics = z.infer<typeof runDiagnostics>;
// A run identifier that renders as nothing (empty, whitespace, zero-width,
// braille blank) is not an identifier: message.run_id / chat.active_run_id
// must be absent, null, or carry visible text, like every other id here.
const blankRunId = (value: string | null | undefined) =>
  value !== undefined &&
  value !== null &&
  !hasVisibleText(value);
export const message = z.object({
  message_id: visibleText("message.message_id"),
  role: z.enum(["user", "assistant"]),
  text: str,
  created_at: visibleText("message.created_at", true).optional(),
  run_id: str.nullable().optional(),
  agent_version: nonneg.optional(),
}).refine((value) => !blankRunId(value.run_id), {
  path: ["run_id"],
  message: "message.run_id must contain visible text when present",
});
export const chat = z
  .object({
    chat_id: visibleText("chat.chat_id"),
    agent_id: visibleText("chat.agent_id"),
    messages: z.array(message),
    active_run: run.nullable().optional(),
    active_run_id: str.nullable().optional(),
    created_at: visibleText("chat.created_at", true).optional(),
  })
  .refine(
    (value) =>
      new Set(value.messages.map((entry) => entry.message_id)).size ===
      value.messages.length,
    {
      path: ["messages"],
      message: "Duplicate message_id in chat.messages",
    },
  )
  .refine(
    (value) =>
      !value.active_run ||
      value.active_run_id === undefined ||
      value.active_run_id === null ||
      value.active_run.run_id === value.active_run_id,
    {
      path: ["active_run_id"],
      message: "chat.active_run_id must match chat.active_run.run_id",
    },
  )
  .refine(
    (value) =>
      !value.active_run ||
      value.active_run.agent_id === undefined ||
      value.active_run.agent_id === value.agent_id,
    {
      path: ["active_run", "agent_id"],
      message: "chat.active_run.agent_id must match chat.agent_id",
    },
  )
  .refine((value) => !blankRunId(value.active_run_id), {
    path: ["active_run_id"],
    message: "chat.active_run_id must contain visible text when present",
  });
export const task = z.object({
  task_id: visibleText("task.task_id"),
  agent_id: visibleText("task.agent_id"),
  brief: str,
  visibility,
  run,
  title: str.optional(),
  output: str.nullable().optional(),
}).refine(
  (value) =>
    value.run.agent_id === undefined || value.run.agent_id === value.agent_id,
  {
    path: ["run", "agent_id"],
    message: "task.run.agent_id must match task.agent_id",
  },
).refine(
  // task.output mirrors the embedded run's output (the same one-result
  // rule run.usage follows against the top-level amounts): a payload
  // carrying both spellings must not publish two different results for
  // one task depending on which field a reader renders. A null or
  // omitted side is a not-yet-copied placeholder, not a second result,
  // so only two stated non-null outputs can disagree.
  (value) =>
    value.output == null ||
    value.run.output == null ||
    value.output === value.run.output,
  {
    path: ["output"],
    message: "task.output must match task.run.output",
  },
);
// An event identifier that renders as nothing (empty, whitespace, zero-width,
// braille blank) is not an identifier: actor_agent_id / run_id / attempt_id
// must be absent, null (actor only), or carry visible text, like event_id.
const blankEventId = (value: string | null | undefined) =>
  value !== undefined &&
  value !== null &&
  !hasVisibleText(value);
export const event = z
  .object({
    event_id: visibleText("event.event_id"),
    sequence: nonneg,
    type: visibleText("event.type"),
    actor_agent_id: str.nullable().optional(),
    data: z.record(str, z.unknown()),
    created_at: visibleText("event.created_at", true).optional(),
    run_id: str.optional(),
    attempt_id: str.optional(),
  })
  .superRefine((value, ctx) => {
    for (const field of ["actor_agent_id", "run_id", "attempt_id"] as const) {
      if (blankEventId(value[field])) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `event.${field} must contain visible text when present`,
        });
      }
    }
  })
  .transform((v) => ({
    ...v,
    kind: v.type,
    message: typeof v.data.message === "string" ? v.data.message : v.type,
  }));
export const memory = z.object({
  memory_id: visibleText("memory.memory_id"),
  agent_id: visibleText("memory.agent_id"),
  scope: visibleText("memory.scope"),
  visibility,
  text: str,
  trust: z.enum([
    "user_asserted",
    "tool_observed",
    "model_inferred",
    "seed_lore",
  ]),
  provenance: z.array(
    z
      .object({
        kind: visibleText("memory.provenance.kind"),
        id: str,
        run_id: str.optional(),
        attempt_id: str.optional(),
      })
      .refine((entry) => !blankRunId(entry.id), {
        path: ["id"],
        message: "memory.provenance.id must contain visible text",
      })
      .refine((entry) => !blankRunId(entry.run_id), {
        path: ["run_id"],
        message:
          "memory.provenance.run_id must contain visible text when present",
      })
      .refine((entry) => !blankRunId(entry.attempt_id), {
        path: ["attempt_id"],
        message:
          "memory.provenance.attempt_id must contain visible text when present",
      }),
  ).refine(
    (entries) =>
      new Set(
        entries.map((entry) =>
          JSON.stringify(
            [entry.kind, entry.id, entry.run_id, entry.attempt_id].map(
              (part) =>
                part === undefined
                  ? null
                  : part
                      // Padding alias only at the edges: interior
                      // characters (a tab, a ZWNJ in a Persian id)
                      // are part of the opaque identifier and stay.
                      .replace(
                        /^[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]+|[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]+$/gu,
                        "",
                      ),
            ),
          ),
        ),
      ).size === entries.length,
    { message: "Duplicate provenance entry in memory.provenance" },
  ),
});
// All public objects are deliberately allowlisted; unknown/private fields are stripped.
// A published agent whose id or name renders as nothing (empty, whitespace,
// zero-width, braille blank, control-only) identifies and names no one.
const visiblePublicAgentName = str.refine(
  (value) =>
    hasVisibleText(value),
  { message: "publicAgent.name must contain visible text" },
);
export const publicTask = z.object({
  task_id: visibleText("publicTask.task_id"),
  title: str,
  output: str,
  agent_id: visibleText("publicTask.agent_id"),
});
const publicAgentBase = z.object({
  // Like publicTask.agent_id / publicRoom.room_id: an id of only
  // private-use/noncharacter code points identifies no one.
  agent_id: visibleText("publicAgent.agent_id"),
  name: visiblePublicAgentName,
  backstory: str,
  version: nonneg.optional(),
  verified_mint_address: visibleText("publicAgent.verified_mint_address", true).nullable().optional(),
  published_at: visibleText("publicAgent.published_at", true).optional(),
  public_tasks: z.array(publicTask).optional(),
});
export const publicAgent = publicAgentBase.superRefine((value, ctx) => {
  const publicTasks = value.public_tasks ?? [];
  const taskIds = new Set<string>();
  for (let i = 0; i < publicTasks.length; i++) {
    const entry = publicTasks[i]!;
    if (taskIds.has(entry.task_id)) {
      ctx.addIssue({
        code: "custom",
        path: ["public_tasks", i, "task_id"],
        message: "Duplicate task_id in publicAgent public_tasks",
      });
    }
    taskIds.add(entry.task_id);
    if (entry.agent_id !== value.agent_id) {
      ctx.addIssue({
        code: "custom",
        path: ["public_tasks", i, "agent_id"],
        message:
          "publicAgent public_tasks.agent_id must match agent_id",
      });
    }
  }
});
export const publicRoom = z
  .object({
    room_id: visibleText("publicRoom.room_id"),
    name: str,
    // A published room whose description renders as nothing describes
    // the room with nothing (same rule public output/backstory follow).
    description: requiredRunIdentifier(
      "description",
      "publicRoom.description must contain visible text",
    ),
    agents: z.array(publicAgentBase),
    tasks: z.array(publicTask),
  })
  .superRefine((value, ctx) => {
    const agentIds = new Set<string>();
    for (let i = 0; i < value.agents.length; i++) {
      const agentId = value.agents[i]!.agent_id;
      if (agentIds.has(agentId)) {
        ctx.addIssue({
          code: "custom",
          path: ["agents", i, "agent_id"],
          message: "Duplicate agent_id in publicRoom agents",
        });
      }
      agentIds.add(agentId);
    }
    const taskIds = new Set<string>();
    for (let i = 0; i < value.tasks.length; i++) {
      const taskId = value.tasks[i]!.task_id;
      if (taskIds.has(taskId)) {
        ctx.addIssue({
          code: "custom",
          path: ["tasks", i, "task_id"],
          message: "Duplicate task_id in publicRoom tasks",
        });
      }
      taskIds.add(taskId);
      // A room-level task is published as that agent's work, so its
      // agent_id must name an agent listed in the room — otherwise the
      // projection attributes the task to an agent the room does not
      // contain (the same identity rule public_tasks entries already
      // follow against their containing agent).
      if (!agentIds.has(value.tasks[i]!.agent_id)) {
        ctx.addIssue({
          code: "custom",
          path: ["tasks", i, "agent_id"],
          message:
            "publicRoom tasks.agent_id must reference an agent in the room",
        });
      }
    }
    // A published task id is room-global, so the same id must not appear
    // twice across agents' public_tasks either — whether listed twice by
    // one agent or once by two different agents. (A public_tasks entry
    // that mirrors a room-level task is the same task, not a duplicate.)
    const publicTaskIds = new Set<string>();
    const roomTasks = new Map(value.tasks.map((task) => [task.task_id, task]));
    for (let i = 0; i < value.agents.length; i++) {
      const publicTasks = value.agents[i]!.public_tasks ?? [];
      for (let j = 0; j < publicTasks.length; j++) {
        const publicTask = publicTasks[j]!;
        const taskId = publicTask.task_id;
        if (publicTaskIds.has(taskId)) {
          ctx.addIssue({
            code: "custom",
            path: ["agents", i, "public_tasks", j, "task_id"],
            message: "Duplicate task_id in publicRoom public_tasks",
          });
        }
        publicTaskIds.add(taskId);
        // A public_tasks entry is published under its containing agent, so
        // its own agent_id must name that agent — otherwise the projection
        // attributes one agent's task to another agent's listing.
        if (publicTask.agent_id !== value.agents[i]!.agent_id) {
          ctx.addIssue({
            code: "custom",
            path: ["agents", i, "public_tasks", j, "agent_id"],
            message:
              "publicRoom public_tasks.agent_id must match the containing agent.agent_id",
          });
        }
        // A public_tasks entry that mirrors a room-level task is the same
        // task (see above), so it must carry the same title, output and
        // agent — otherwise one task_id publishes two different tasks
        // depending on which listing a reader renders.
        const roomTask = roomTasks.get(taskId);
        if (
          roomTask &&
          (roomTask.title !== publicTask.title ||
            roomTask.output !== publicTask.output ||
            roomTask.agent_id !== publicTask.agent_id)
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["agents", i, "public_tasks", j, "task_id"],
            message:
              "publicRoom public_tasks entry must match the room task it mirrors",
          });
        }
      }
    }
  });
// Response projection of retained launch metadata. Fresh token writes have
// their own metadata validator; old prepared launches must remain readable
// under the writer's original text/URL rules (including zero-width names).
export const launchParameters = z.object({
  name: str,
  symbol: str,
  description: str,
  metadata_uri: str,
  mode: z.literal("creation_only"),
  mint_public_key: visibleText("launch.parameters.mint_public_key", true).optional(),
});
export const launch = z.object({
  // A malformed quote-aware response must never fall back to the legacy DTO.
  kind: z.never().optional(),
  intent_id: id,
  agent_id: id,
  agent_version: nonneg,
  state: z.enum([
    "prepared",
    "awaiting_wallet",
    "submitted",
    "confirming",
    "finalized",
    "linked",
    "aborted",
    "expired",
    "rejected",
    "failed_onchain",
    "unknown",
  ]),
  expected_wallet_public_key: id,
  network: visibleText("launch.verified_receipt.network"),
  parameters_hash: id,
  prepared_launch: z.unknown().optional(),
  parameters: launchParameters.optional(),
  mint_public_key: visibleText("launch.mint_public_key", true).optional(),
  signing: z
    .object({
      unsigned_message_base64: id,
      required_signer_public_keys: z
        .array(id)
        .min(1)
        .refine((keys) => new Set(keys).size === keys.length, {
          message: "Duplicate required_signer_public_keys in launch signing",
        }),
      expires_at: visibleText("launch.signing.expires_at"),
    })
    .nullable()
    .optional(),
  quote: z
    .object({
      max_user_spend_lamports: lamports,
      estimated_fees_lamports: lamports,
      account_rent_lamports: lamports.optional(),
      platform_fee_lamports: lamports.optional(),
      estimated_total_lamports: lamports.optional(),
      wallet_balance_lamports: lamports.optional(),
      // Omission spells "no quote time"; a present quoted_at that
      // renders as nothing names no moment the quote was priced.
      quoted_at: requiredRunIdentifier(
        "quote.quoted_at",
        "launch.quote.quoted_at must contain visible text when present",
      ).optional(),
    })
    .nullable()
    .optional(),
  transaction_signature: visibleText("launch.transaction_signature", true).nullable(),
  verified_mint_address: visibleText("launch.verified_mint_address", true).nullable(),
  unavailable_reason: str.nullable().optional(),
  verified_receipt: z
    .object({
      slot: nonneg,
      network: visibleText("launch.verified_receipt.network"),
      creator_public_key: visibleText("launch.verified_receipt.creator_public_key"),
      mint_address: visibleText("launch.verified_receipt.mint_address"),
      wallet_public_key: visibleText("launch.verified_receipt.wallet_public_key"),
      status: z.literal("finalized"),
    })
    .nullable()
    .optional(),
  history: z
    .array(
      z.object({
        state: visibleText("launch.history.state"),
        message: str.optional(),
        created_at: visibleText("launch.history.created_at", true).optional(),
      }),
    )
    .optional(),
}).superRefine((value, ctx) => {
  if (value.quote?.estimated_total_lamports !== undefined &&
    /^(0|[1-9][0-9]*)$/.test(value.quote.estimated_total_lamports) &&
    /^(0|[1-9][0-9]*)$/.test(value.quote.max_user_spend_lamports) &&
    BigInt(value.quote.estimated_total_lamports) > BigInt(value.quote.max_user_spend_lamports)) {
    ctx.addIssue({ code: "custom", path: ["quote", "estimated_total_lamports"],
      message: "launch.quote.estimated_total_lamports must not exceed max_user_spend_lamports" });
  }
  if (
    value.verified_receipt &&
    value.verified_mint_address !== null &&
    value.verified_receipt.mint_address !== value.verified_mint_address
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["verified_receipt", "mint_address"],
      message:
        "launch.verified_receipt.mint_address must match launch.verified_mint_address",
    });
  }
  if (
    value.verified_receipt &&
    value.verified_receipt.wallet_public_key !==
      value.expected_wallet_public_key
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["verified_receipt", "wallet_public_key"],
      message:
        "launch.verified_receipt.wallet_public_key must match launch.expected_wallet_public_key",
    });
  }
  // History is the launch's chronological log: an entry stamped before
  // the previous dated entry rewrites that order. Only dated entries
  // are judged, so omitted or retained non-date stamps stay valid.
  let lastHistoryMs: number | undefined;
  value.history?.forEach((entry, i) => {
    if (entry.created_at === undefined) return;
    const ms = Date.parse(entry.created_at);
    if (!Number.isFinite(ms)) return;
    if (lastHistoryMs !== undefined && ms < lastHistoryMs) {
      ctx.addIssue({ code: "custom", path: ["history", i, "created_at"],
        message: "launch.history created_at must not go backwards" });
    } else {
      lastHistoryMs = ms;
    }
  });
  if (
    value.verified_receipt &&
    value.verified_receipt.network !== value.network
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["verified_receipt", "network"],
      message: "launch.verified_receipt.network must match launch.network",
    });
  }
  if (
    value.verified_receipt &&
    value.verified_receipt.creator_public_key !==
      value.expected_wallet_public_key
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["verified_receipt", "creator_public_key"],
      message:
        "launch.verified_receipt.creator_public_key must match launch.expected_wallet_public_key",
    });
  }
  // The fee, rent and platform amounts are components of the quoted
  // total spend, so together they cannot add up to more than that
  // total: a quote whose components sum past its estimated total
  // understates what the user would actually spend, even when each
  // component is below the total on its own.
  if (
    value.quote?.estimated_total_lamports !== undefined &&
    /^(0|[1-9][0-9]*)$/.test(value.quote.estimated_total_lamports)
  ) {
    let components = 0n;
    let canonical = true;
    for (const field of [
      "estimated_fees_lamports",
      "account_rent_lamports",
      "platform_fee_lamports",
    ] as const) {
      const component = value.quote[field];
      if (component === undefined) continue;
      if (!/^(0|[1-9][0-9]*)$/.test(component)) {
        canonical = false;
        break;
      }
      components += BigInt(component);
    }
    if (
      canonical &&
      components > BigInt(value.quote.estimated_total_lamports)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["quote", "estimated_total_lamports"],
        message:
          "launch.quote fee, rent and platform components must not sum above estimated_total_lamports",
      });
    }
  }
  if (
    value.signing &&
    !value.signing.required_signer_public_keys.includes(
      value.expected_wallet_public_key,
    )
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["signing", "required_signer_public_keys"],
      message:
        "launch.signing.required_signer_public_keys must include launch.expected_wallet_public_key",
    });
  }
  // The prepared signing message always carries two required signers,
  // the wallet and the mint, so once the mint is known through
  // mint_public_key (before on-chain verification fills
  // verified_mint_address) wallet-only signing names a message that
  // cannot create that mint. The two mint_public_key spellings are
  // required to agree below.
  const knownMintPublicKey =
    value.mint_public_key ?? value.parameters?.mint_public_key;
  if (
    value.signing &&
    knownMintPublicKey &&
    !value.signing.required_signer_public_keys.includes(knownMintPublicKey)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["signing", "required_signer_public_keys"],
      message:
        "launch.signing.required_signer_public_keys must include the known mint_public_key",
    });
  }
  if (
    value.mint_public_key !== undefined &&
    value.parameters?.mint_public_key !== undefined &&
    value.parameters.mint_public_key !== value.mint_public_key
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["parameters", "mint_public_key"],
      message:
        "launch.parameters.mint_public_key must match launch.mint_public_key",
    });
  }
  if (
    value.verified_mint_address !== null &&
    value.mint_public_key !== undefined &&
    value.mint_public_key !== value.verified_mint_address
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["mint_public_key"],
      message:
        "launch.mint_public_key must match launch.verified_mint_address",
    });
  }
  if (
    value.verified_mint_address !== null &&
    value.parameters?.mint_public_key !== undefined &&
    value.parameters.mint_public_key !== value.verified_mint_address
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["parameters", "mint_public_key"],
      message:
        "launch.parameters.mint_public_key must match launch.verified_mint_address",
    });
  }
  if (
    value.verified_receipt &&
    value.mint_public_key !== undefined &&
    value.verified_receipt.mint_address !== value.mint_public_key
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["verified_receipt", "mint_address"],
      message:
        "launch.verified_receipt.mint_address must match launch.mint_public_key",
    });
  }
  if (
    value.verified_receipt &&
    value.parameters?.mint_public_key !== undefined &&
    value.verified_receipt.mint_address !== value.parameters.mint_public_key
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["verified_receipt", "mint_address"],
      message:
        "launch.verified_receipt.mint_address must match launch.parameters.mint_public_key",
    });
  }
  if (
    value.signing &&
    value.verified_mint_address !== null &&
    !value.signing.required_signer_public_keys.includes(
      value.verified_mint_address,
    )
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["signing", "required_signer_public_keys"],
      message:
        "launch.signing.required_signer_public_keys must include launch.verified_mint_address",
    });
  }
  // The verified receipt is the finalized on-chain proof: it cannot
  // ride beside a launch that has not finalized. A submitted,
  // confirming, finalized or linked launch names the transaction
  // already sent. The verified mint stays optional on a finalized
  // launch (the receipt/signing may carry the mint identity before
  // it is known), as before.
  if (
    value.verified_receipt &&
    value.state !== "finalized" &&
    value.state !== "linked"
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["verified_receipt"],
      message:
        "launch.verified_receipt requires a finalized or linked launch",
    });
  }
  if (
    (value.state === "submitted" ||
      value.state === "confirming" ||
      value.state === "finalized" ||
      value.state === "linked") &&
    (value.transaction_signature === null ||
      !hasVisibleText(value.transaction_signature))
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["transaction_signature"],
      message:
        "A submitted launch must carry its transaction_signature",
    });
  }
});
export const session = z.object({
  authenticated: z.boolean(),
  project_id: visibleText("session.project_id", true).nullable(),
  owner_id: visibleText("session.owner_id", true).optional(),
  wallet_public_key: visibleText("session.wallet_public_key", true).nullable().optional(),
  capabilities: z
    .object({
      external_connections: z.boolean().optional(),
      external_room_arrivals: z.boolean().optional(),
      slop_pilot: z.boolean().optional(),
      external_work: z.boolean().optional(),
      research_exchange: z.boolean().optional(),
      engineering_coordination: z.boolean().optional(),
      external_open_jobs: z.boolean().default(false),
      external_job_children: z.boolean().default(false),
      external_lifecycle: z.boolean().default(false),
      service_offers: z.boolean().optional(),
      cross_owner_requests: z.boolean().optional(),
      list_agents: z.boolean(),
      list_tasks: z.boolean(),
      list_chats: z.boolean(),
      save_user_memory: z.boolean(),
      publish_projection: z.boolean(),
      wallet_auth: z.boolean(),
      token_launch: z.boolean(),
      mint_generation: z.boolean().optional(),
      live_inference: z.boolean(),
    })
    .optional(),
}).superRefine((value, ctx) => {
  // A signed-out session names no project: project_id is the
  // authenticated principal's project, so carrying one while
  // authenticated is false attributes the session to a project it
  // never authenticated into.
  if (value.authenticated) return;
  if (value.project_id !== null)
    ctx.addIssue({
      code: "custom",
      path: ["project_id"],
      message: "Unauthenticated session must not carry a project_id",
    });
  if (value.owner_id !== undefined)
    ctx.addIssue({
      code: "custom",
      path: ["owner_id"],
      message: "Unauthenticated session must not carry an owner_id",
    });
  if (value.wallet_public_key !== undefined && value.wallet_public_key !== null)
    ctx.addIssue({
      code: "custom",
      path: ["wallet_public_key"],
      message: "Unauthenticated session must not carry a wallet_public_key",
    });
});
