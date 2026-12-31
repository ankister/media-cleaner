import { useState } from "react";
import { HardDrive, Pencil, Plug, Plus, Trash2 } from "lucide-react";
import { api } from "../api";
import { ErrorBox, Modal, Toggle, useToast } from "./ui";

export interface Connection {
  id: number;
  name: string;
  url: string;
  username: string;
  password: string;
  insecure: boolean;
}

const NEW = { name: "", url: "", username: "", password: "", insecure: false };

/** List of the WebDAV connections, and the form to add or change one. */
export function ConnectionsModal({ connections, onClose, onChanged }: { connections: Connection[]; onClose: () => void; onChanged: () => void }) {
  const [editing, setEditing] = useState<Partial<Connection> | null>(connections.length ? null : NEW);
  const [removing, setRemoving] = useState<Connection | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const test = () => api<{ count: number }>("/webdav/test", { body: editing });

  if (editing) {
    const set = (patch: Partial<Connection>) => {
      setEditing({ ...editing, ...patch });
      setMessage(null);
    };
    const back = () => (connections.length ? (setEditing(null), setMessage(null)) : onClose());
    return (
      <Modal
        open
        onClose={onClose}
        title={editing.id ? "Modifier la connexion WebDAV" : "Ajouter une connexion WebDAV"}
        footer={
          <>
            <button className="btn-ghost" onClick={back}>Annuler</button>
            <button className="btn-ghost" disabled={busy || !editing.url} onClick={() => run(async () => { const r = await test(); setMessage({ ok: true, text: `Connexion réussie : ${r.count} élément(s) à la racine.` }); })}>
              <Plug size={16} /> Tester
            </button>
            <button
              className="btn-primary"
              disabled={busy || !editing.url}
              onClick={() => run(async () => {
                await test();
                await api(editing.id ? `/webdav/${editing.id}` : "/webdav", { method: editing.id ? "PUT" : "POST", body: editing });
                toast("good", "Connexion enregistrée");
                onChanged();
                onClose();
              })}
            >
              {busy ? "Connexion…" : "Enregistrer"}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label" htmlFor="dav-name">Nom</label>
            <input id="dav-name" className="input" value={editing.name} onChange={(e) => set({ name: e.target.value })} placeholder="Bretzel" />
          </div>
          <div>
            <label className="label" htmlFor="dav-url">Adresse WebDAV</label>
            <input id="dav-url" className="input" value={editing.url} onChange={(e) => set({ url: e.target.value })} placeholder="http://192.168.1.10:6065" inputMode="url" autoCapitalize="none" />
            <p className="mt-1 text-xs text-ink-2">Ajoutez un dossier à la fin pour ne pas remonter plus haut, par exemple /Plex.</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor="dav-user">Identifiant</label>
              <input id="dav-user" className="input" value={editing.username} onChange={(e) => set({ username: e.target.value })} autoComplete="off" autoCapitalize="none" />
            </div>
            <div>
              <label className="label" htmlFor="dav-pass">Mot de passe</label>
              <input id="dav-pass" type="password" className="input" value={editing.password} onChange={(e) => set({ password: e.target.value })} autoComplete="new-password" />
            </div>
          </div>
          <Toggle label="Accepter un certificat auto-signé (https)" checked={!!editing.insecure} onChange={(insecure) => set({ insecure })} />
          {message && (message.ok ? <p className="text-sm text-green-300">{message.text}</p> : <ErrorBox message={message.text} />)}
        </div>
      </Modal>
    );
  }

  return (
    <Modal open onClose={onClose} title="Connexions WebDAV" footer={<button className="btn-primary" onClick={() => setEditing(NEW)}><Plus size={16} /> Ajouter</button>}>
      <div className="space-y-2">
        {connections.map((c) => (
          <div key={c.id} className="flex items-center gap-3 rounded-lg border border-line p-3">
            <HardDrive size={18} className="shrink-0 text-ink-2" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{c.name}</p>
              <p className="truncate text-xs text-ink-2">{c.url}</p>
            </div>
            {removing?.id === c.id ? (
              <>
                <button className="btn-ghost text-xs" onClick={() => setRemoving(null)}>Garder</button>
                <button className="btn-danger text-xs" disabled={busy} onClick={() => run(async () => { await api(`/webdav/${c.id}`, { method: "DELETE" }); setRemoving(null); onChanged(); })}>Retirer</button>
              </>
            ) : (
              <>
                <button className="btn-ghost" onClick={() => setEditing(c)} aria-label={`Modifier ${c.name}`}><Pencil size={14} /></button>
                <button className="btn-ghost" onClick={() => setRemoving(c)} aria-label={`Retirer ${c.name}`}><Trash2 size={14} /></button>
              </>
            )}
          </div>
        ))}
        {removing && <p className="text-xs text-ink-2">Retirer une connexion ne supprime aucun fichier.</p>}
        {message && <ErrorBox message={message.text} />}
      </div>
    </Modal>
  );
}
