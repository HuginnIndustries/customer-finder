// spec-M35 web/views/trash — the Trash view (spec-R175, T-WEB-07): trashed prospects with Restore and Delete
// permanently (confirmed), and the purge of expired items.
import { useState } from "preact/hooks";
import type { Page, ProspectRow } from "../../../src/server/api-types.js";
import { ActionButton, Confirm, ErrorMessage, formatDate } from "../components/ui.js";
import { useAction, useApi, useLoad } from "../state.js";

export function TrashView() {
  const api = useApi();
  const list = useLoad(
    (s) => api.get<Page<ProspectRow>>("/api/v1/prospects?trashed=only&limit=500", { signal: s }),
    [],
  );
  const act = useAction();
  const expired = useAction();
  const [purging, setPurging] = useState<ProspectRow | null>(null);
  const rows = list.data?.items ?? [];
  return (
    <section>
      <h1>Trash</h1>
      <p class="muted">Trashed prospects keep their contacts and drafts until you delete them permanently.</p>
      <ErrorMessage error={list.error ?? act.error} />
      {list.data && rows.length === 0 && <p class="muted">The trash is empty.</p>}
      {rows.length > 0 && (
        <table class="list">
          <caption class="sr-only">Trashed prospects</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Type</th>
              <th scope="col">Trashed</th>
              <th scope="col">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td>{p.type}</td>
                <td>{formatDate(p.deletedAt)}</td>
                <td class="row">
                  <button
                    type="button"
                    class="btn btn-secondary btn-small"
                    disabled={act.pending}
                    onClick={() =>
                      void act
                        .run(() => api.post(`/api/v1/prospects/${p.id}/restore`))
                        .then((r) => {
                          if (r !== undefined) list.reload();
                        })
                    }
                  >
                    Restore
                  </button>
                  <button
                    type="button"
                    class="btn btn-danger btn-small"
                    disabled={act.pending}
                    onClick={() => setPurging(p)}
                  >
                    Delete permanently…
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div class="row">
        <ActionButton
          action={expired}
          onClick={() =>
            void expired
              .run(
                () => api.post<{ purged: number }>("/api/v1/trash/purge-expired"),
                (r) => `Deleted ${r.purged} expired item(s)`,
              )
              .then(() => list.reload())
          }
        >
          Delete expired items now
        </ActionButton>
      </div>
      {purging && (
        <Confirm
          title={`Delete ${purging.name} permanently?`}
          confirmLabel="Delete permanently"
          danger
          onCancel={() => setPurging(null)}
          onConfirm={() => {
            const id = purging.id;
            setPurging(null);
            void act
              .run(async () => {
                await api.del(`/api/v1/prospects/${id}`, { confirm: true });
                return true;
              })
              .then((r) => {
                if (r) list.reload();
              });
          }}
        >
          <p>The prospect, its contacts, drafts and notes are deleted. This cannot be undone.</p>
        </Confirm>
      )}
    </section>
  );
}
