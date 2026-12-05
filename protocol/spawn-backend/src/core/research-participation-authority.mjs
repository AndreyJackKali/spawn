/** Internal adapter for the unmounted research transport. All ports are owned by
 * the server, not supplied by the message or browser. No grant or money is issued
 * here. Cross-workspace admission must be established by the native authority. */
const yes = value => value === true;
const samePrincipal = (a,b) => a && b && a.owner_id === b.owner_id && a.project_id === b.project_id;
const historic = new Set(['append_replay','status','ack','receive_replay']);
const senderActions = new Set(['append','append_replay','status','retry','specialist']);
const serviceActions = new Set(['dispatch','receive','receive_replay','ack']);
const actionScopes = {
  append:'conversations:write', append_replay:'conversations:read', status:'conversations:read',
  retry:'conversations:write', specialist:'conversations:write', read:'conversations:read',
};
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const digest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const bindingValid = b => b && id(b.owner_id) && id(b.project_id) && id(b.room_id) &&
  b.endpoint && id(b.endpoint.room_ref) && id(b.endpoint.project_ref) && b.actor && id(b.actor.principal_ref) &&
  (b.actor.installation_ref === null || id(b.actor.installation_ref)) &&
  (b.actor.agent_ref === null || id(b.actor.agent_ref)) &&
  (b.agent_id === null || id(b.agent_id)) &&
  (b.installation_id === null ? b.installation_epoch === null :
    id(b.installation_id) && id(b.agent_id) && Number.isSafeInteger(b.installation_epoch) && b.installation_epoch > 0);

/** Resolve an opaque server subject. The real host provides WorkspaceSessionFence
 * and ExternalIdentityStore methods over their own current authority. A cached
 * OAuth principal or a wire alias alone never grants room access. */
export function authenticateResearchParticipant(subject, expected, action, ports, now) {
  try {
    if (!bindingValid(expected) || !Number.isSafeInteger(now) || now < 0 || typeof action !== 'string' || !Object.hasOwn(actionScopes, action)) return false;
    const caller = ports.resolveCaller(subject);
    if (!caller || !samePrincipal(caller.principal,expected) || caller.room_id !== expected.room_id ||
      caller.agent_id !== expected.agent_id || !yes(ports.ownsRoom(caller.principal,expected.room_id))) return false;
    if (caller.kind === 'native') {
      if (expected.installation_id !== null || !caller.session ||
        !samePrincipal(caller.session.scope,expected) || !Number.isSafeInteger(caller.session.expires_at_ms) ||
        caller.session.expires_at_ms <= now) return false;
      // WorkspaceSessionFence.assertCurrent returns void and throws on denial.
      if (ports.sessionFence(caller.principal).assertCurrent(caller.session,{owner_id:expected.owner_id,project_id:expected.project_id},now) !== undefined) return false;
      return expected.agent_id === null || yes(ports.nativeAgentCurrent(caller.principal,expected.room_id,expected.agent_id));
    }
    if (caller.kind !== 'external' || expected.installation_id === null) return false;
    const p=caller.principal;
    if (p.installation_id !== expected.installation_id || p.bot_id !== expected.agent_id ||
      p.grant_id !== expected.installation_id || !Number.isSafeInteger(p.expires_at_ms) || p.expires_at_ms <= now ||
      !Array.isArray(p.scopes) || !p.scopes.includes(actionScopes[action])) return false;
    const live=ports.externalIdentity.get({owner_id:expected.owner_id,project_id:expected.project_id},expected.installation_id);
    if (!samePrincipal(live,expected) || live.installation_id !== expected.installation_id || live.bot_id !== expected.agent_id ||
      live.state !== 'active' || !Number.isSafeInteger(live.expires_at_ms) || live.expires_at_ms <= now ||
      !Number.isSafeInteger(live.grant_epoch) || live.grant_epoch <= 0 || live.grant_epoch !== p.grant_epoch ||
      (!historic.has(action) && live.grant_epoch !== expected.installation_epoch) ||
      (p.room_policy_revision ?? 0) !== (live.room_policy_revision ?? 0) || !Array.isArray(live.scopes) ||
      !live.scopes.includes(actionScopes[action])) return false;
    // Initial research scope is explicitly selected rooms only, even if the
    // general installation has broader all-owned-room consent.
    return Array.isArray(p.room_ids) && p.room_ids.includes(expected.room_id) &&
      Array.isArray(live.room_ids) && live.room_ids.includes(expected.room_id);
  } catch { return false; }
}

/** No financial inference from a contributor's externally borne compute. */
export function researchFundingEvidence(budget, grant) {
  if (!budget || !grant || !grant.sender?.actor || !grant.recipient?.actor ||
    budget.mode !== 'external_self' || budget.cap_micro_usd !== null ||
    budget.authorization_ref !== null || !id(budget.payer_ref) || budget.payer_ref !== grant.payer_ref ||
    ![grant.sender.actor.principal_ref,grant.recipient.actor.principal_ref].includes(budget.payer_ref)) return null;
  return {mode:'external_self',payer_ref:budget.payer_ref,platform_charge_micro_usd:'0',buyer_charge_micro_usd:'0',external_cost:'unknown'};
}

/** Build the ResearchTransportAuthority gate. readGrant/readDisclosure return
 * retained, server-authorized records, not untrusted request DTOs. The host
 * must supply the exact local authority for the operation, including remote
 * enrollment/revocation reconciliation; unresolved state must return false. */
export function createResearchParticipationAuthority(wire, hash, ports, now = Date.now) {
  const eq = (a,b) => wire.canonicalJson(a) === wire.canonicalJson(b);
  return (action,subject,packet) => {
    try {
      if (!senderActions.has(action) && !serviceActions.has(action) && action !== 'read') return false;
      const e=wire.parseEnvelope(packet.envelope), time=now();
      if (!Number.isSafeInteger(time) || time < 0 || !digest(packet.delivery_id) ||
        !digest(packet.envelope_sha256) || !digest(e.payload_sha256) ||
        hash(wire.canonicalJson(e)) !== packet.envelope_sha256 || hash(wire.canonicalJson(e.payload)) !== e.payload_sha256) return false;
      if (!e.grant || !id(e.grant.ref) || !Number.isSafeInteger(e.grant.epoch) || e.grant.epoch <= 0) return false;
      const g=ports.readGrant(e.grant.ref,e.grant.epoch);
      if (!g || g.ref !== e.grant.ref || g.epoch !== e.grant.epoch || !bindingValid(g.sender) || !bindingValid(g.recipient) ||
        !eq(g.assignment,e.assignment) || g.thread_id !== e.thread_id || !eq(g.coordinator,packet.coordinator) ||
        !eq(g.sender.endpoint,e.source) || !eq(g.recipient.endpoint,e.target) || !eq(g.sender.actor,e.actor) ||
        g.purpose !== e.disclosure.purpose || !Array.isArray(g.kinds) || !g.kinds.includes(e.payload.kind)) return false;
      if (senderActions.has(action)) {
        if (!authenticateResearchParticipant(subject,g.sender,action,ports,time)) return false;
      } else if (action === 'read') {
        if (!authenticateResearchParticipant(subject,g.recipient,action,ports,time)) return false;
      } else if (!yes(ports.authenticateService(action,subject,packet,g))) return false;
      // Receipts may be reconciled after revocation, but only by a currently
      // authenticated participant/service and an independently authorized original.
      if (historic.has(action)) return yes(ports.authorizeRecovery(action,subject,packet,g));
      if (g.state !== 'active' || !Number.isSafeInteger(g.expires_at_ms) || g.expires_at_ms <= time ||
        !Number.isSafeInteger(e.expires_at_ms) || e.expires_at_ms <= time || !yes(ports.grantCurrent(action,g,packet))) return false;
      if (!e.disclosure || !id(e.disclosure.decision_ref) || !digest(e.disclosure.policy_sha256)) return false;
      const d=ports.readDisclosure(e.disclosure.decision_ref);
      if (!d || d.state !== 'active' || d.ref !== e.disclosure.decision_ref ||
        d.grant_ref !== g.ref || d.grant_epoch !== g.epoch || !eq(d.assignment,e.assignment) ||
        !eq(d.recipient,g.recipient) || d.purpose !== e.disclosure.purpose ||
        d.policy_sha256 !== e.disclosure.policy_sha256 || d.payload_sha256 !== e.payload_sha256 ||
        d.envelope_sha256 !== packet.envelope_sha256 || !Number.isSafeInteger(d.expires_at_ms) || d.expires_at_ms <= time ||
        !yes(ports.disclosureCurrent(action,d,packet))) return false;
      if (g.funding_mode !== 'external_self') return false; // native ledger not mounted
      const p=e.payload;
      if (p.kind === 'request' && !researchFundingEvidence(p.budget,g)) return false;
      if (g.purpose === 'specialist' && !yes(ports.specialistCurrent(action,g,packet))) return false;
      if (action === 'specialist' && (p.kind !== 'request' || p.purpose !== 'specialist' || p.parent_thread === null || p.capability === null)) return false;
      if (p.kind === 'candidate' || p.kind === 'correction') {
        if (p.candidate.producer_ref !== (g.sender.actor.agent_ref ?? g.sender.actor.principal_ref) ||
          !yes(ports.candidateAuthorized(action,p.candidate,g,packet))) return false;
      }
      if ((p.kind === 'review' || p.kind === 'review_request') && g.purpose !== 'review') return false;
      if (p.kind === 'verify' && g.purpose !== 'verification') return false;
      if (p.kind === 'review' || p.kind === 'review_request' || p.kind === 'verify') {
        const c=ports.readCandidate(action,p.candidate_sha256,g,packet);
        if (!c || c.candidate_sha256 !== p.candidate_sha256 || !eq(c.assignment,e.assignment) || !id(c.author_owner_id)) return false;
        if (p.kind === 'review' && (g.role !== 'reviewer' || c.author_owner_id === g.sender.owner_id)) return false;
      }
      // Formal checker evidence needs an admitted checker authority, not a role
      // label, a model verdict or a client-provided receipt.
      if (p.kind === 'verification') return false;
      return true;
    } catch { return false; }
  };
}
