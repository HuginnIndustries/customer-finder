// spec-M35 web/components/attribution — licence and coverage UI (A01): the persistent OSM credit on views that list
// OSM-derived rows (spec-R252), per-record OSM badges, source statements with publisher, vintage and licence
// (spec-R241, R256), the IRS church caveats (spec-R242), "Unverified (2009 import)" and the coverage notes (R255),
// the AI-knowledge marking and source badges of prospects (spec-R172), and the "Added by an agent" badge of rows an
// MCP client wrote (A05 spec-R277, `createdVia: "agent"`) and the "Edited by an agent" badge of rows an MCP client
// edited last (PR #2 review P2-2, `updatedVia: "agent"`).
import type { ProspectRow, SourceStatement, TypeCoverage } from "../../../src/server/api-types.js";
import { ExternalLink } from "./ui.js";

export const OSM_CREDIT_TEXT = "© OpenStreetMap contributors";
export const OSM_COPYRIGHT_URL = "https://www.openstreetmap.org/copyright";
export const OSM_VOLUNTEER_NOTE = "Mapped by volunteers; may be incomplete or outdated";
export const AI_BADGE = "AI suggestion — not from a search result";
export const OSM_ADD_PLACE = "Missing a place? Add it on openstreetmap.org";
export const OSM_ADD_PLACE_URL = "https://www.openstreetmap.org/";

const OSM_IDS = new Set(["osm_extract", "osm_overpass"]);
export const isOsmSourceId = (s: string | null | undefined): boolean => !!s && OSM_IDS.has(s);

/** True when a prospect row carries an OSM-derived value or comes from OSM. */
export function prospectHasOsm(p: Pick<ProspectRow, "provenance" | "fieldSources">): boolean {
  return p.provenance === "osm" || Object.values(p.fieldSources ?? {}).some((s) => isOsmSourceId(s));
}

/** The persistent ODbL credit (spec-R252); render only where OSM rows are listed. */
export function OsmCredit(props: { credit?: { text: string; url: string; note: string } | null }) {
  const c = props.credit ?? { text: OSM_CREDIT_TEXT, url: OSM_COPYRIGHT_URL, note: OSM_VOLUNTEER_NOTE };
  return (
    <p class="osm-credit">
      <a href={c.url} target="_blank" rel="noopener noreferrer">
        {c.text}
      </a>{" "}
      <span class="note">{c.note}</span>
    </p>
  );
}

/** `OSM <type> <id>` → openstreetmap.org (spec-R252). */
export function OsmBadge(props: { badge: { label: string; url: string } }) {
  return (
    <a class="badge badge-osm" href={props.badge.url} target="_blank" rel="noopener noreferrer">
      {props.badge.label}
    </a>
  );
}

const PROVENANCE_LABEL: Record<string, string> = {
  web_search: "Web search",
  ai_knowledge: AI_BADGE,
  manual: "Added by you",
  osm: "OSM",
  dataset: "Dataset",
  user_list: "Your list",
};

/** A05 spec-R277: rows an MCP client wrote (`created_via = 'agent'`) carry this badge. */
export const AGENT_BADGE = "Added by an agent";
export const AGENT_BADGE_TITLE = "Written by an AI agent through the MCP server — check it before you use it";

export function AgentBadge() {
  return (
    <span class="badge badge-agent" title={AGENT_BADGE_TITLE}>
      {AGENT_BADGE}
    </span>
  );
}

/** PR #2 review P2-2: rows an MCP client edited last (`updated_via = 'agent'`) carry this badge. */
export const AGENT_EDIT_BADGE = "Edited by an agent";
export const AGENT_EDIT_BADGE_TITLE =
  "Last changed by an AI agent through the MCP server — check the values before you use them";

/** The "Edited by an agent" badge, shown when `updatedVia` is `agent` (nothing otherwise). */
export function AgentEditBadge(props: { updatedVia?: string | null | undefined }) {
  if (props.updatedVia !== "agent") return null;
  return (
    <span class="badge badge-agent" title={AGENT_EDIT_BADGE_TITLE}>
      {AGENT_EDIT_BADGE}
    </span>
  );
}

/**
 * The source badge of a prospect (spec-R172): AI-knowledge rows are marked visibly. An agent-created row
 * (`createdVia: "agent"`, A05) shows the agent badge — in place of "Added by you" for a manual one.
 */
export function ProvenanceBadge(props: { provenance: string; createdVia?: string | undefined }) {
  const p = props.provenance;
  const agent = props.createdVia === "agent";
  if (agent && p === "manual") return <AgentBadge />;
  return (
    <>
      <span class={p === "ai_knowledge" ? "badge badge-ai" : `badge badge-${p}`}>{PROVENANCE_LABEL[p] ?? p}</span>
      {agent && <AgentBadge />}
    </>
  );
}

/** Plain labels such as "Unverified (2009 import)" or "Matched by city — no map position". */
export function Labels(props: { labels: readonly string[] }) {
  if (props.labels.length === 0) return null;
  return (
    <span class="labels">
      {props.labels.map((l) => (
        <span key={l} class="badge badge-warn">
          {l}
        </span>
      ))}
    </span>
  );
}

/** "Source: <title> (<publisher>), <vintage>. <licence>" per backing record (spec-R241, R256). */
export function Statements(props: { statements: readonly SourceStatement[] }) {
  const seen = new Set<string>();
  const list = props.statements.filter((s) => {
    if (seen.has(s.text)) return false;
    seen.add(s.text);
    return true;
  });
  if (list.length === 0) return null;
  return (
    <ul class="statements">
      {list.map((s) => (
        <li key={s.text}>{s.text}</li>
      ))}
    </ul>
  );
}

export function Caveats(props: { caveats: readonly string[] }) {
  if (props.caveats.length === 0) return null;
  return (
    <ul class="caveats">
      {props.caveats.map((c) => (
        <li key={c}>{c}</li>
      ))}
    </ul>
  );
}

const COVERAGE_STATUS: Record<string, string> = {
  ready: "Ready",
  not_ready: "Not ready",
  no_mapping: "No structured source",
};

/** Per-type coverage (spec-R201, R215, R242, R255): status, sources, notes and the actions when nothing is ready. */
export function CoverageList(props: { coverage: readonly TypeCoverage[] }) {
  if (props.coverage.length === 0) return <p class="muted">No types selected.</p>;
  return (
    <ul class="coverage">
      {props.coverage.map((c) => (
        <li key={c.typeId}>
          <strong>{c.label}</strong>: {COVERAGE_STATUS[c.status] ?? c.status}
          {c.sources.length > 0 && (
            <span class="muted">
              {" "}
              ({c.sources.map((s) => `${s.sourceId} ${s.status.replace(/_/g, " ")}`).join(", ")})
            </span>
          )}
          {c.message && <span> — {c.message}</span>}
          {(c.notes ?? []).length > 0 && (
            <ul class="notes">
              {(c.notes ?? []).map((n) =>
                n === OSM_ADD_PLACE ? (
                  <li key={n}>
                    <ExternalLink url={OSM_ADD_PLACE_URL} label={n} />
                  </li>
                ) : (
                  <li key={n}>{n}</li>
                ),
              )}
            </ul>
          )}
          {c.actions.length > 0 && (
            <ul class="actions-list">
              {c.actions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}
