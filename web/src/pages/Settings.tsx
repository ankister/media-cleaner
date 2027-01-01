import { useEffect, useState, type ReactNode } from "react";
import { CheckCircle2, History, Pencil, Plus, Plug, Send, Stethoscope, Trash2, XCircle } from "lucide-react";
import { api } from "../api";
import { useApi } from "../hooks";
import { ErrorBox, Modal, PageHeader, ServerBadge, Spinner, Toggle, useToast } from "../components/ui";
import { fmtDateTime } from "../format";

function Section({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="card mb-4 p-4 sm:p-5">
      <h2 className="font-semibold">{title}</h2>
      {description && <p className="mt-1 text-sm text-ink-2">{description}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <div>
      <label className="label">{label}</label>
      {children}
      {hint && <p className="mt-1 text-xs text-ink-2">{hint}</p>}
    </div>
  );
}

export default function Settings() {
  const { data, setData } = useApi<any>("/settings");
  const [s, setS] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  useEffect(() => { if (data) setS(structuredClone(data)); }, [data]);

  const set = (path: string, value: unknown) =>
    setS((cur: any) => {
      const next = structuredClone(cur);
      const keys = path.split(".");
      let o = next;
      for (const k of keys.slice(0, -1)) o = o[k];
      o[keys[keys.length - 1]] = value;
      return next;
    });

  const save = async (quiet = false) => {
    setSaving(true);
    try {
      const saved = await api("/settings", { method: "PUT", body: s });
      setData(saved);
      if (!quiet) toast("good", "Réglages enregistrés");
      return true;
    } catch (e) {
      toast("bad", (e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const test = async (channel: string) => {
    if (!(await save(true))) return;
    try {
      await api("/notifications/test", { body: { channel } });
      toast("good", "Notification de test envoyée");
    } catch (e) {
      toast("bad", (e as Error).message);
    }
  };

  return (
    <div className="pb-20">
      <PageHeader title="Réglages" />
      <Servers />
      {s && (
        <>
          <Section title="Nettoyage" description="Un film ou une série entière devient candidat quand personne ne l'a regardé depuis ce délai, sur aucun serveur. S'il n'a jamais été vu, ou s'il a été rajouté depuis, le délai part de sa date d'ajout.">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Délai sans lecture (jours)" hint={`${(s.thresholdDays / 365).toFixed(1).replace(".", ",")} an(s)`}>
                <input type="number" min={1} className="input" value={s.thresholdDays} onChange={(e) => set("thresholdDays", Number(e.target.value))} />
              </Field>
              <Field label="Supprimer via" hint="Plex et Jellyfin partagent les mêmes fichiers : la suppression passe par ce serveur, l'autre est ensuite rafraîchi.">
                <select className="input" value={s.deletePreference} onChange={(e) => set("deletePreference", e.target.value)}>
                  <option value="jellyfin">Jellyfin</option>
                  <option value="plex">Plex</option>
                </select>
              </Field>
            </div>
          </Section>

          <Section title="Notifications" description="Les notifications apparaissent toujours dans l'application (cloche en haut). Vous pouvez aussi les recevoir ailleurs.">
            <div className="mb-4 grid gap-4 sm:grid-cols-2">
              <Toggle label="Nouveaux médias proposés à la suppression" checked={s.notifyOnNewCandidates} onChange={(v) => set("notifyOnNewCandidates", v)} />
              <Toggle label="Résultat des suppressions" checked={s.notifyOnDeletion} onChange={(v) => set("notifyOnDeletion", v)} />
              <div className="sm:col-span-2">
                <Field label="Adresse publique de Media Cleaner" hint="Facultatif. Sert à mettre un lien dans les notifications, ex. http://192.168.1.10:3000">
                  <input className="input" value={s.publicUrl} onChange={(e) => set("publicUrl", e.target.value)} placeholder="http://unraid:3000" />
                </Field>
              </div>
            </div>

            <Channel title="Discord" enabled={s.discord.enabled} onToggle={(v) => set("discord.enabled", v)} onTest={() => test("discord")}>
              <Field label="URL du webhook" hint="Paramètres du salon > Intégrations > Webhooks.">
                <input className="input" value={s.discord.webhookUrl} onChange={(e) => set("discord.webhookUrl", e.target.value)} placeholder="https://discord.com/api/webhooks/…" />
              </Field>
              <Schedule value={s.discord.schedule} onChange={(k, v) => set(`discord.schedule.${k}`, v)} />
              <div>
                <Toggle label="Alerte immédiate : média présent uniquement sur Plex ou Jellyfin" checked={s.discord.alertSingleServer} onChange={(v) => set("discord.alertSingleServer", v)} />
                <p className="mt-1 text-xs text-ink-2">
                  Envoyée sans attendre le récapitulatif, une seule fois par média, quand une deuxième synchronisation (toutes les {s.syncIntervalHours} h) confirme que l'autre serveur ne l'a toujours pas.
                </p>
              </div>
            </Channel>

            <Channel title="Telegram" enabled={s.telegram.enabled} onToggle={(v) => set("telegram.enabled", v)} onTest={() => test("telegram")}>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Token du bot" hint="Créé avec @BotFather.">
                  <input className="input" value={s.telegram.botToken} onChange={(e) => set("telegram.botToken", e.target.value)} />
                </Field>
                <Field label="Chat ID" hint="Votre identifiant ou celui du groupe.">
                  <input className="input" value={s.telegram.chatId} onChange={(e) => set("telegram.chatId", e.target.value)} />
                </Field>
              </div>
            </Channel>

            <Channel title="E-mail (SMTP)" enabled={s.email.enabled} onToggle={(v) => set("email.enabled", v)} onTest={() => test("email")}>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Serveur SMTP"><input className="input" value={s.email.host} onChange={(e) => set("email.host", e.target.value)} placeholder="smtp.gmail.com" /></Field>
                <Field label="Port"><input type="number" className="input" value={s.email.port} onChange={(e) => set("email.port", Number(e.target.value))} /></Field>
                <Field label="Utilisateur"><input className="input" value={s.email.user} onChange={(e) => set("email.user", e.target.value)} autoComplete="off" /></Field>
                <Field label="Mot de passe"><input type="password" className="input" value={s.email.password} onChange={(e) => set("email.password", e.target.value)} autoComplete="new-password" /></Field>
                <Field label="Expéditeur"><input className="input" value={s.email.from} onChange={(e) => set("email.from", e.target.value)} placeholder="Media Cleaner <moi@exemple.fr>" /></Field>
                <Field label="Destinataire"><input className="input" value={s.email.to} onChange={(e) => set("email.to", e.target.value)} /></Field>
                <div className="sm:col-span-2">
                  <Toggle label="Connexion SSL/TLS directe (port 465)" checked={s.email.secure} onChange={(v) => set("email.secure", v)} />
                </div>
              </div>
            </Channel>
          </Section>

          <Section title="Planification">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Suivi des lectures en cours (secondes)">
                <input type="number" min={5} className="input" value={s.pollIntervalSeconds} onChange={(e) => set("pollIntervalSeconds", Number(e.target.value))} />
              </Field>
              <Field label="Synchronisation des bibliothèques (heures)" hint="Les propositions de suppression sont recalculées après chaque synchronisation.">
                <input type="number" min={1} className="input" value={s.syncIntervalHours} onChange={(e) => set("syncIntervalHours", Number(e.target.value))} />
              </Field>
            </div>
          </Section>

          <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-bg/95 p-3 backdrop-blur lg:left-60">
            <div className="mx-auto flex max-w-7xl justify-end px-1 sm:px-3">
              <button className="btn-primary w-full sm:w-auto" onClick={() => save()} disabled={saving}>
                {saving ? "Enregistrement…" : "Enregistrer les réglages"}
              </button>
            </div>
          </div>
        </>
      )}
      <Password />
    </div>
  );
}

const WEEKDAYS = [[1, "Lundi"], [2, "Mardi"], [3, "Mercredi"], [4, "Jeudi"], [5, "Vendredi"], [6, "Samedi"], [0, "Dimanche"]] as const;

function Schedule({ value: v, onChange }: { value: any; onChange: (key: string, value: unknown) => void }) {
  const { data: next } = useApi<{ label: string | null; timeZone: string }>(`/notifications/next?${new URLSearchParams(v)}`);
  const immediate = v.mode === "immediate";
  return (
    <div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Quand prévenir">
          <select className="input" value={v.mode} onChange={(e) => onChange("mode", e.target.value)}>
            <option value="monthly">Une fois par mois</option>
            <option value="weekly">Une fois par semaine</option>
            <option value="daily">Une fois par jour</option>
            <option value="immediate">Immédiatement</option>
          </select>
        </Field>
        {v.mode === "monthly" && (
          <Field label="Jour du mois" hint={v.day > 28 ? "Le dernier jour pour les mois plus courts." : undefined}>
            <select className="input" value={v.day} onChange={(e) => onChange("day", Number(e.target.value))}>
              {Array.from({ length: 31 }, (_, i) => <option key={i} value={i + 1}>{i === 0 ? "1er" : i + 1}</option>)}
            </select>
          </Field>
        )}
        {v.mode === "weekly" && (
          <Field label="Jour de la semaine">
            <select className="input" value={v.weekday} onChange={(e) => onChange("weekday", Number(e.target.value))}>
              {WEEKDAYS.map(([n, label]) => <option key={n} value={n}>{label}</option>)}
            </select>
          </Field>
        )}
        {!immediate && (
          <Field label="Heure">
            <select className="input" value={v.hour} onChange={(e) => onChange("hour", Number(e.target.value))}>
              {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, "0")}:00</option>)}
            </select>
          </Field>
        )}
      </div>
      <p className="mt-2 text-xs text-ink-2">
        {immediate
          ? "Un message à chaque événement : nouvelles propositions, suppressions, erreurs de synchronisation."
          : "Un seul message récapitulatif : médias à valider, suppressions et erreurs de synchronisation. Rien d'autre n'est envoyé entre-temps, sauf l'alerte ci-dessous si elle est activée."}
      </p>
      {!immediate && next?.label && <p className="mt-1 text-xs text-ink">Prochain envoi : {next.label} ({next.timeZone})</p>}
    </div>
  );
}

function Channel({ title, enabled, onToggle, onTest, children }: { title: string; enabled: boolean; onToggle: (v: boolean) => void; onTest: () => void; children: ReactNode }) {
  return (
    <div className="mb-3 rounded-lg border border-line p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex-1"><Toggle label={<span className="font-medium">{title}</span>} checked={enabled} onChange={onToggle} /></div>
      </div>
      {enabled && (
        <div className="mt-3 space-y-3">
          {children}
          <button className="btn-ghost text-xs" onClick={onTest}><Send size={14} /> Enregistrer et envoyer un test</button>
        </div>
      )}
    </div>
  );
}

function Servers() {
  const { data, reload } = useApi<any[]>("/servers");
  const [editing, setEditing] = useState<any | null>(null);
  const [diag, setDiag] = useState<any | null>(null);
  const toast = useToast();
  const reimport = async (s: any) => {
    await api(`/servers/${s.id}/reimport`, { method: "POST" });
    toast("info", `Import de l'historique de ${s.name} lancé. Le résultat s'affiche sur la page Activité.`);
  };
  const remove = async (s: any) => {
    if (!window.confirm(`Retirer ${s.name} de Media Cleaner ? (rien n'est supprimé sur le serveur)`)) return;
    await api(`/servers/${s.id}`, { method: "DELETE" });
    toast("good", "Serveur retiré");
    void reload();
  };
  return (
    <Section title="Serveurs" description="Plex et Jellyfin peuvent pointer vers les mêmes fichiers : les médias sont rapprochés automatiquement (IMDb, TMDB, TVDB, ou titre + année).">
      <div className="space-y-2">
        {data?.map((s) => (
          <div key={s.id} className="flex flex-col gap-2 rounded-lg border border-line p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <ServerBadge type={s.type} />
                <span className="font-medium">{s.name}</span>
                {!s.enabled && <span className="text-xs text-ink-2">(désactivé)</span>}
              </div>
              <p className="truncate text-xs text-ink-2">{s.url} · dernière synchro : {fmtDateTime(s.last_sync_at)}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button className="btn-ghost text-xs" onClick={() => setEditing(s)}><Pencil size={14} /> Modifier</button>
              <button className="btn-ghost text-xs" onClick={() => reimport(s)}><History size={14} /> Réimporter l'historique</button>
              <button className="btn-ghost text-xs" onClick={() => setDiag(s)}><Stethoscope size={14} /> Diagnostic</button>
              <button className="btn-ghost text-xs" onClick={() => remove(s)}><Trash2 size={14} /> Retirer</button>
            </div>
          </div>
        ))}
        <button className="btn-ghost" onClick={() => setEditing({ type: "jellyfin", name: "", url: "", token: "", enabled: true, libraries: null })}>
          <Plus size={16} /> Ajouter un serveur
        </button>
      </div>
      {editing && <ServerModal server={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload(); }} />}
      {diag && <DiagnosticModal server={diag} onClose={() => setDiag(null)} />}
    </Section>
  );
}

function ServerModal({ server, onClose, onSaved }: { server: any; onClose: () => void; onSaved: () => void }) {
  const [s, setS] = useState(server);
  const [libs, setLibs] = useState<{ id: string; name: string; kind: string }[] | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const testIt = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api("/servers/test", { body: { id: s.id, type: s.type, url: s.url, token: s.token } });
      setInfo(`${r.name} · version ${r.version}`);
      setLibs(r.libraries);
    } catch (e) {
      setError((e as Error).message);
      setLibs(null);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => { if (server.id) void testIt(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setBusy(true);
    try {
      await api(s.id ? `/servers/${s.id}` : "/servers", { method: s.id ? "PUT" : "POST", body: s });
      toast("good", "Serveur enregistré. Lancez une synchronisation depuis l'activité.");
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const selected: string[] | null = s.libraries;
  const isOn = (id: string) => !selected || selected.includes(id);
  const toggleLib = (id: string, v: boolean) => {
    const all = libs!.map((l) => l.id);
    let next = new Set(selected ?? all);
    v ? next.add(id) : next.delete(id);
    setS({ ...s, libraries: next.size === all.length ? null : [...next] });
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={s.id ? `Modifier ${server.name}` : "Ajouter un serveur"}
      footer={
        <>
          <button className="btn-ghost" onClick={testIt} disabled={busy || !s.url || !s.token}><Plug size={16} /> Tester</button>
          <button className="btn-primary" onClick={save} disabled={busy || !s.url || !s.token}>Enregistrer</button>
        </>
      }
    >
      <div className="space-y-3">
        {!s.id && (
          <Field label="Type">
            <select className="input" value={s.type} onChange={(e) => { setS({ ...s, type: e.target.value }); setLibs(null); }}>
              <option value="jellyfin">Jellyfin</option>
              <option value="plex">Plex</option>
            </select>
          </Field>
        )}
        <Field label="Nom"><input className="input" value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} placeholder={s.type === "plex" ? "Plex" : "Jellyfin"} /></Field>
        <Field label="URL" hint={`Ex. ${s.type === "plex" ? "http://192.168.1.10:32400" : "http://192.168.1.10:8096"} (http:// est ajouté si vous l'oubliez)`}>
          <input className="input" value={s.url} onChange={(e) => setS({ ...s, url: e.target.value })} />
        </Field>
        <Field
          label={s.type === "plex" ? "Token Plex (X-Plex-Token)" : "Clé API Jellyfin"}
          hint={s.type === "plex" ? "Le token du compte propriétaire du serveur. Activez aussi « Autoriser la suppression des médias » dans Plex." : "Tableau de bord > Clés API > +"}
        >
          <input className="input" type="password" value={s.token} onChange={(e) => setS({ ...s, token: e.target.value })} autoComplete="off" />
        </Field>
        <Toggle label="Activé" checked={!!s.enabled} onChange={(v) => setS({ ...s, enabled: v })} />
        {error && <ErrorBox message={error} />}
        {info && <p className="text-sm text-green-300">Connexion réussie : {info}</p>}
        {libs && (
          <div>
            <p className="label">Bibliothèques surveillées</p>
            {libs.length === 0 && <p className="text-sm text-ink-2">Aucune bibliothèque de films ou de séries.</p>}
            {libs.map((l) => (
              <label key={l.id} className="flex items-center gap-2 py-1 text-sm">
                <input type="checkbox" className="h-4 w-4 accent-[var(--color-accent)]" checked={isOn(l.id)} onChange={(e) => toggleLib(l.id, e.target.checked)} />
                {l.name} <span className="text-ink-2">({l.kind === "movie" ? "films" : "séries"})</span>
              </label>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

function Password() {
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [open, setOpen] = useState(false);
  const toast = useToast();
  const submit = async () => {
    try {
      await api("/auth/password", { body: { currentPassword: cur, newPassword: next } });
      toast("good", "Mot de passe modifié");
      setOpen(false);
      setCur("");
      setNext("");
    } catch (e) {
      toast("bad", (e as Error).message);
    }
  };
  return (
    <Section title="Compte administrateur">
      <button className="btn-ghost" onClick={() => setOpen(true)}>Changer le mot de passe</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Changer le mot de passe" footer={<button className="btn-primary" onClick={submit}>Enregistrer</button>}>
        <div className="space-y-3">
          <Field label="Mot de passe actuel"><input type="password" className="input" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" /></Field>
          <Field label="Nouveau mot de passe (8 caractères minimum)"><input type="password" className="input" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" /></Field>
        </div>
      </Modal>
    </Section>
  );
}

function DiagnosticModal({ server, onClose }: { server: any; onClose: () => void }) {
  const { data, error, loading } = useApi<any>(`/servers/${server.id}/diagnostics`);
  const text = data ? JSON.stringify(data, null, 2) : "";
  const toast = useToast();
  const sourceLabel: Record<string, string> = { import: "importées", live: "suivies en direct" };
  return (
    <Modal open onClose={onClose} title={`Diagnostic : ${server.name}`} footer={data && <button className="btn-ghost" onClick={() => navigator.clipboard?.writeText(text).then(() => toast("good", "Diagnostic copié"))}>Copier le diagnostic</button>}>
      {loading && <div className="flex items-center gap-2 text-ink-2"><Spinner /> Vérification en cours…</div>}
      {error && <ErrorBox message={error} />}
      {data && (
        <div className="space-y-4">
          <ul className="space-y-2">
            {data.checks.map((c: any) => (
              <li key={c.label} className="flex gap-2">
                {c.ok ? <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-good" /> : <XCircle size={16} className="mt-0.5 shrink-0 text-bad" />}
                <div className="min-w-0">
                  <p className="font-medium">{c.label}</p>
                  <p className={`break-words text-xs ${c.ok ? "text-ink-2" : "text-red-300"}`}>{c.detail}</p>
                </div>
              </li>
            ))}
          </ul>
          <div className="rounded-lg bg-panel-2 p-3 text-xs">
            <p className="mb-1 font-medium text-ink">Dans Media Cleaner</p>
            {data.stored.length === 0 && <p className="text-ink-2">Aucune lecture enregistrée pour ce serveur.</p>}
            {data.stored.map((r: any) => (
              <p key={r.source} className="text-ink-2">{r.n} lecture(s) {sourceLabel[r.source] ?? r.source}, du {fmtDateTime(r.first)} au {fmtDateTime(r.last)}</p>
            ))}
            <p className="text-ink-2">Dernière synchro : {fmtDateTime(data.server.lastSyncAt)}{data.lastSync ? ` · ${data.lastSync.plays} nouvelle(s) lecture(s)` : ""}</p>
            {data.lastSync?.error && <p className="text-red-300">Bibliothèques : {data.lastSync.error}</p>}
            {data.lastSync?.historyError && <p className="text-red-300">Historique : {data.lastSync.historyError}</p>}
            <p className="mt-1 text-ink-2">Version : {data.version}</p>
          </div>
        </div>
      )}
    </Modal>
  );
}
