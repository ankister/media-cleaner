import { useState, type FormEvent } from "react";
import { api } from "../api";
import { ErrorBox } from "../components/ui";

export default function Login({ setup, onDone }: { setup: boolean; onDone: () => void }) {
  const [username, setUsername] = useState(setup ? "admin" : "");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (setup && password !== confirm) return setError("Les mots de passe ne correspondent pas");
    setBusy(true);
    try {
      await api(setup ? "/auth/setup" : "/auth/login", { body: { username, password } });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-full items-center justify-center p-4">
      <form onSubmit={submit} className="card w-full max-w-sm space-y-4 p-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <img src="/favicon.svg" alt="" className="h-12 w-12" />
          <h1 className="text-xl font-semibold">Media Cleaner</h1>
          <p className="text-sm text-ink-2">{setup ? "Créez le compte administrateur pour commencer." : "Connectez-vous pour continuer."}</p>
        </div>
        {error && <ErrorBox message={error} />}
        <div>
          <label className="label" htmlFor="u">Identifiant</label>
          <input id="u" className="input" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
        </div>
        <div>
          <label className="label" htmlFor="p">Mot de passe</label>
          <input id="p" type="password" className="input" autoComplete={setup ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} required minLength={setup ? 8 : undefined} />
        </div>
        {setup && (
          <div>
            <label className="label" htmlFor="c">Confirmer le mot de passe</label>
            <input id="c" type="password" className="input" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
          </div>
        )}
        <button className="btn-primary w-full" disabled={busy}>
          {setup ? "Créer le compte" : "Se connecter"}
        </button>
      </form>
    </div>
  );
}
