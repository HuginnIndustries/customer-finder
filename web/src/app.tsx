// spec-M35 web/app — the shell: a skip link, one navigation landmark, one view at a time (spec-R178), the session
// check (no session → the launch-link hint), and hash routes (`#/prospects`, `#/prospects/12`, `#/discover`, …).
import { useEffect, useState } from "preact/hooks";
import type { Api } from "./api.js";
import { ApiError } from "./api.js";
import { ApiContext, useRoute } from "./state.js";
import { CatalogueView } from "./views/catalogue.js";
import { DiscoverView } from "./views/discover.js";
import { ProspectsView } from "./views/prospects.js";
import { RecordsView } from "./views/records.js";
import { SettingsView } from "./views/settings.js";
import { SourcesView } from "./views/sources.js";
import { TrashView } from "./views/trash.js";

export const NAV: { view: string; label: string }[] = [
  { view: "prospects", label: "Prospects" },
  { view: "discover", label: "Discover" },
  { view: "records", label: "Records" },
  { view: "sources", label: "Sources & data" },
  { view: "types", label: "Types" },
  { view: "trash", label: "Trash" },
  { view: "settings", label: "Settings" },
];

export function App(props: { api: Api }) {
  const [session, setSession] = useState<"loading" | "ok" | "unauthorized" | string>("loading");
  const [version, setVersion] = useState("");
  useEffect(() => {
    props.api.session().then(
      (s) => {
        setVersion(s.version);
        setSession("ok");
      },
      (e: unknown) => setSession(e instanceof ApiError && e.status === 401 ? "unauthorized" : String(e)),
    );
  }, [props.api]);
  return (
    <ApiContext.Provider value={props.api}>
      <a class="skip" href="#main">
        Skip to content
      </a>
      {session === "ok" ? (
        <Shell version={version} />
      ) : (
        <main id="main" class="main">
          <h1>customer-finder</h1>
          {session === "loading" && <p class="muted">Connecting…</p>}
          {session === "unauthorized" && (
            <p role="alert">Open the launch link printed in your terminal (or run customer-finder open).</p>
          )}
          {session !== "loading" && session !== "unauthorized" && (
            <p class="error" role="alert">
              {session}
            </p>
          )}
        </main>
      )}
    </ApiContext.Provider>
  );
}

function Shell(props: { version: string }) {
  const route = useRoute();
  const view = NAV.some((n) => n.view === route.view) ? route.view : "prospects";
  const openId = route.arg && /^\d+$/.test(route.arg) ? Number(route.arg) : null;
  const open = (base: string) => (id: number | null) => route.go(id === null ? base : `${base}/${id}`);
  useEffect(() => {
    if (view === "settings" && route.arg) document.getElementById(`settings-${route.arg}`)?.scrollIntoView?.();
  }, [view, route.arg]);
  return (
    <>
      <header class="top">
        <span class="brand">customer-finder</span>
        <nav aria-label="Main">
          <ul>
            {NAV.map((n) => (
              <li key={n.view}>
                <a href={`#/${n.view}`} aria-current={view === n.view ? "page" : undefined}>
                  {n.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      <main id="main" class="main" tabIndex={-1}>
        {view === "prospects" && <ProspectsView openId={openId} onOpen={open("prospects")} />}
        {view === "discover" && <DiscoverView openId={openId} onOpen={open("discover")} />}
        {view === "records" && <RecordsView onOpenProspect={(id) => route.go(`prospects/${id}`)} />}
        {view === "sources" && <SourcesView />}
        {view === "types" && <CatalogueView />}
        {view === "trash" && <TrashView />}
        {view === "settings" && <SettingsView />}
      </main>
      <footer class="foot">
        <span>Runs on this computer only (127.0.0.1).</span> {props.version && <span>Version {props.version}</span>}
      </footer>
    </>
  );
}
