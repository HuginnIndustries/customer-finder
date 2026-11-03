// A05 spec-M51 mcp/consent — the MCP form of the egress consent (§7.3, spec-R269; A06 D066). The tool core
// (agent/egress-tools) decides when consent is needed and with which plan summary; this file is the protocol side:
// - a core `NeedsConsent` becomes one form elicitation, returned as an MRTR `InputRequiredResult` (on 2025-era
//   connections the SDK legacy shim turns it into a real `elicitation/create`, V6). `message` is the redacted plan
//   summary; `requestedSchema` is the empty object, so `action: "accept"` IS the consent (Hermes answers accept with
//   `content: {}`, V7). The round's `requestState` is sealed by the shell's HMAC codec and binds {tool, planToken,
//   callToken}; a tampered or expired one is refused by the SDK seam with JSON-RPC -32602 before any tool code runs
//   (§11 T7);
// - on the retried call, `AgentConsent.accepted` reads the answer: accept → the plan token to run; decline / cancel →
//   `cancelled` "Declined — nothing was sent" (exit 130), the token discarded (one token = one decision); an answer
//   whose `requestState` belongs to another tool or call → `validation`;
// - `canAsk`: the client declared form elicitation (per request on 2026-07-28, at `initialize` on 2025-era).
import { type InputRequiredResult, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import type { AgentConsent, ConsentRequest } from "../agent/context.js";
import type { AgentPlans, PlanAction } from "../agent/plan.js";
import { ServiceError } from "../domain/model/index.js";
import type { ConsentState, McpShell } from "./shell.js";

/** The key of the one consent request in `inputRequests` / `inputResponses`. */
export const CONSENT_KEY = "consent";
export const DECLINED_MESSAGE = "Declined — nothing was sent";
export const DECLINED_DOWNLOAD_MESSAGE = "Declined — the download was not started";
export const NO_ANSWER_MESSAGE = "No answer to the consent question — nothing was sent";
export const FOREIGN_CONSENT_MESSAGE =
  "This consent answer belongs to another call — call the tool again with its own plan token";
/** The empty form (§7.3): `accept` is the consent, whatever content the client sends (Hermes: `{}`). */
export const CONSENT_SCHEMA = { type: "object" as const, properties: {} };

/** What a tool call carries of the MRTR consent plumbing (the rest of `RequestContext`, mcp/tools). */
export interface ConsentInput {
  /** The answers a retried request carries (MRTR on 2026-07-28, the legacy shim's re-entry on 2025-era). Untrusted. */
  inputResponses: Record<string, unknown> | undefined;
  /** The decoded consent `requestState` — the SDK seam ran the shell's HMAC codec before the handler — or undefined. */
  requestState: unknown;
  /** The client declared form elicitation (per request on 2026-07-28, at `initialize` on 2025-era connections). */
  canElicit: boolean;
}

function isConsentState(v: unknown): v is ConsentState {
  if (v === null || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.tool === "string" && typeof o.planToken === "string" && typeof o.callToken === "string";
}

/** The consent layer of one MCP tool call: the answer of a verified consent round, if the call carries one. */
export function mcpConsent(request: ConsentInput, plans: AgentPlans): AgentConsent {
  return {
    canAsk: request.canElicit,
    accepted(tool: PlanAction, callToken: string): string | null {
      const state = request.requestState;
      if (state === undefined) return null;
      if (!isConsentState(state) || state.tool !== tool || state.callToken !== callToken) {
        throw new ServiceError("validation", FOREIGN_CONSENT_MESSAGE, {
          fields: [{ path: "requestState", message: "Not a consent round of this call" }],
        });
      }
      const answer = inputResponse(request.inputResponses, CONSENT_KEY);
      if (answer.kind === "elicit" && answer.action === "accept") return state.planToken;
      // the human said no (or nothing): one token = one decision — plan again to ask again
      plans.discard(state.planToken);
      const second = state.planToken !== state.callToken;
      throw new ServiceError(
        "cancelled",
        answer.kind !== "elicit" ? NO_ANSWER_MESSAGE : second ? DECLINED_DOWNLOAD_MESSAGE : DECLINED_MESSAGE,
      );
    },
  };
}

/** A core consent request as the MRTR round the client answers (the redacted summary, a sealed `requestState`). */
export async function consentRound(shell: McpShell, req: ConsentRequest): Promise<InputRequiredResult> {
  const message = shell.redactor.redact(req.summary);
  const requestState = await shell.consent.mint({ tool: req.tool, planToken: req.planToken, callToken: req.callToken });
  return inputRequired({
    inputRequests: { [CONSENT_KEY]: inputRequired.elicit({ message, requestedSchema: CONSENT_SCHEMA }) },
    requestState,
  });
}
