import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Field, FieldLabel } from "./primitives";
import {
  makeReleasePreviewRequest, readReleaseCatalog, readReleasePreview, releaseSourceKey,
  type KnowledgeReleasePreviewPort, type ReleaseCatalog, type ReleasePreview, type ReleaseSource,
} from "../../../protocol/src/features/rooms/knowledgeReleasePreview";

const modeLabel = { team_workflow: "Team / workflow", accepted_knowledge: "Accepted knowledge" };
const kindLabel = { knowledge: "Knowledge", asset: "Asset", workflow: "Workflow", agent_definition: "Agent definition" };

export function KnowledgeReleasePreview({
  source, port, enabled, onPreviewChange,
}: {
  source: ReleaseSource;
  port: KnowledgeReleasePreviewPort;
  enabled: boolean;
  onPreviewChange: (preview: ReleasePreview | null) => void;
}) {
  const scope = releaseSourceKey(source);
  const [data, setData] = useState<{ port: KnowledgeReleasePreviewPort; scope: string; catalog: ReleaseCatalog } | null>(null);
  const [offerId, setOfferId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [previewState, setPreview] = useState<ReleasePreview | "expired" | null>(null);
  const preview = previewState === "expired" ? null : previewState;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const requestRef = useRef<AbortController | null>(null);
  const notify = useRef(onPreviewChange);
  useLayoutEffect(() => { notify.current = onPreviewChange; }, [onPreviewChange]);
  const offerLabel = useId();
  const catalog = enabled && data?.port === port && data.scope === scope ? data.catalog : null;
  const offer = catalog?.offers.find(item => item.offerId === offerId);
  useEffect(() => {
    setData(null); setOfferId(""); setSelected([]); setPreview(null); setError(null); setBusy(false);
    setClock(Date.now()); notify.current(null);
    return () => requestRef.current?.abort();
  }, [scope, port, enabled]);
  useEffect(() => {
    if (!catalog) return;
    const future = [catalog.expiresAt, preview?.expiresAt ?? catalog.expiresAt].filter(expiry => expiry > clock);
    if (!future.length) return;
    const remaining = Math.min(...future) - Date.now();
    const timer = setTimeout(() => setClock(Date.now()), Math.max(0, Math.min(remaining + 1, 2_147_000_000)));
    return () => clearTimeout(timer);
  }, [catalog, preview, clock]);
  const expire = catalog !== null && catalog.expiresAt <= clock;
  const expired = expire || (preview !== null && preview.expiresAt <= clock);
  useEffect(() => {
    if (!expired) return;
    requestRef.current?.abort();
    requestRef.current = null;
    setBusy(false);
    setPreview(expire ? null : "expired");
    notify.current(null);
  }, [expire, expired]);
  const clearSelection = () => {
    requestRef.current?.abort();
    requestRef.current = null;
    setBusy(false); setPreview(null); setError(null); onPreviewChange(null);
  };
  function begin() {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setBusy(true); setError(null); setPreview(null); onPreviewChange(null);
    return controller;
  }
  const current = (controller: AbortController) => requestRef.current === controller && !controller.signal.aborted;
  async function load() {
    if (!enabled || busy) return;
    const controller = begin();
    setData(null); setOfferId(""); setSelected([]);
    try {
      const expected = structuredClone(source);
      const result = readReleaseCatalog(await port.list(structuredClone(expected), controller.signal), expected, Date.now());
      if (!current(controller)) return;
      setClock(Date.now());
      setData({ port, scope, catalog: result });
    } catch {
      if (current(controller)) setError("Could not load current release options. Try again.");
    } finally {
      if (current(controller)) setBusy(false);
    }
  }
  let canPreview = false;
  if (catalog && !expire && offer) {
    try { makeReleasePreviewRequest(catalog, offerId, selected, Date.now()); canPreview = true; } catch { /* incomplete selection */ }
  }
  async function inspect() {
    if (!enabled || busy || !catalog || !canPreview) return;
    const controller = begin();
    try {
      const original = makeReleasePreviewRequest(catalog, offerId, selected, Date.now());
      const result = readReleasePreview(await port.preview(structuredClone(original), controller.signal), original, Date.now(), catalog.expiresAt);
      if (!current(controller)) return;
      setClock(Date.now()); setPreview(result); notify.current(result);
    } catch {
      if (current(controller)) setError("The release could not be verified for this selection. Reload if permissions changed.");
    } finally {
      if (current(controller)) setBusy(false);
    }
  }
  if (!enabled) return <p className="form-note">Release preview is unavailable for this session.</p>;
  return (
    <section className="grid gap-3 text-sm" aria-label="Knowledge release preview">
      <p className="form-note">Preview only. Nothing is exported, created, activated or charged. Choose a recipient and the exact items permitted by the host.</p>
      {(!catalog || expire) && <Button variant="outline" disabled={busy} onClick={() => void load()}>{busy ? "Loading…" : expire ? "Reload release options" : "Load release options"}</Button>}
      {expire && <p role="status">These options expired. Reload before previewing.</p>}
      {catalog && !expire && (
        <>
          {catalog.offers.length === 0 ? <p role="status">No current authorized release options.</p> : (
            <Field>
              <FieldLabel htmlFor={offerLabel}>Recipient, purpose and fork mode</FieldLabel>
              <select id={offerLabel} className="w-full rounded-md border bg-background px-3 py-2 text-sm" value={offerId} disabled={busy} onChange={event => { clearSelection(); setOfferId(event.target.value); setSelected([]); }}>
                <option value="">Choose a release option</option>
                {catalog.offers.map(item => <option key={item.offerId} value={item.offerId}>{item.recipient.label} · {item.purpose} · {modeLabel[item.mode]}</option>)}
              </select>
            </Field>
          )}
          {offer && (
            <>
              <p className="break-all text-xs">Recipient owner: {offer.recipient.ownerId} · Project: {offer.recipient.projectId}</p>
              <fieldset className="grid gap-2" disabled={busy}>
                <legend className="font-medium">Select exact revisions</legend>
                {offer.items.map(item => (
                  <label key={item.selectionId} className="flex gap-3 rounded-md border p-3">
                    <input type="checkbox" className="mt-1" checked={selected.includes(item.selectionId)} onChange={event => { const checked = event.target.checked; clearSelection(); setSelected(old => checked ? [...old, item.selectionId] : old.filter(id => id !== item.selectionId)); }} />
                    <span className="min-w-0 break-all">
                      <strong>{item.label}</strong><span className="block text-xs">{kindLabel[item.kind]} · Revision {item.revision}</span>
                      <span className="block font-mono text-xs">{item.bindingDigest}</span>
                      {item.dependencies.length > 0 && <span className="block text-xs">Requires: {item.dependencies.map(id => offer.items.find(i => i.selectionId === id)?.label ?? id).join(", ")}</span>}
                    </span>
                  </label>
                ))}
              </fieldset>
              {!canPreview && <p className="form-note">Choose the required records and their dependencies. Library previews must include the selected saved definition.</p>}
              <Button variant="outline" disabled={busy || !canPreview} onClick={() => void inspect()}>{busy ? "Checking selection…" : "Preview exact release"}</Button>
            </>
          )}
          {preview && preview.expiresAt > clock && (
            <section className="grid gap-1 rounded-md border p-3" aria-label="Release preview response">
              <p role="status" className="font-medium">Selection preview returned — not a release approval</p>
              <p>{preview.request.selection.length} selected · Child inactive</p>
              <p className="font-mono break-all text-xs">Host-reported manifest SHA-256: {preview.manifestSha256}</p>
              <p className="text-xs">Expires {new Date(preview.expiresAt).toLocaleString()}</p>
            </section>
          )}
          {previewState === "expired" && <p role="status">The preview expired. Check the selection again.</p>}
          <Button variant="ghost" disabled={busy} onClick={() => void load()}>Reload release options</Button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <p className="form-note">Credentials, sessions, resident identities, live jobs, leases, balances, positions, reservations, liabilities, pending effects and payer authority never copy.</p>
    </section>
  );
}
