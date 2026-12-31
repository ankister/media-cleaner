import { useCallback, useEffect, useState } from "react";
import { NavLink, Route, Routes, useLocation } from "react-router-dom";
import { Activity, BarChart3, Bell, Clapperboard, FolderOpen, History as HistoryIcon, LogOut, Menu, Settings as SettingsIcon, ShieldOff, Trash2, X, Archive } from "lucide-react";
import { api } from "./api";
import { useApi } from "./hooks";
import { Spinner, ToastProvider } from "./components/ui";
import Login from "./pages/Login";
import Dashboard from "./pages/Dashboard";
import History from "./pages/History";
import Stats from "./pages/Stats";
import Library from "./pages/Library";
import Files from "./pages/Files";
import Cleanup from "./pages/Cleanup";
import Exclusions from "./pages/Exclusions";
import Deletions from "./pages/Deletions";
import Settings from "./pages/Settings";
import { fmtDateTime } from "./format";

interface AuthStatus {
  setupRequired: boolean;
  authenticated: boolean;
  username: string | null;
}

export default function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const refresh = useCallback(() => api<AuthStatus>("/auth/status").then(setStatus), []);
  useEffect(() => {
    void refresh();
    const onUnauth = () => void refresh();
    window.addEventListener("mc:unauthorized", onUnauth);
    return () => window.removeEventListener("mc:unauthorized", onUnauth);
  }, [refresh]);

  if (!status)
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  return (
    <ToastProvider>
      {status.authenticated ? <Layout username={status.username} onLogout={refresh} /> : <Login setup={status.setupRequired} onDone={refresh} />}
    </ToastProvider>
  );
}

const NAV = [
  { to: "/", label: "Activité", icon: Activity, end: true },
  { to: "/history", label: "Historique", icon: HistoryIcon },
  { to: "/stats", label: "Statistiques", icon: BarChart3 },
  { to: "/library", label: "Médiathèque", icon: Clapperboard },
  { to: "/files", label: "Fichiers", icon: FolderOpen },
  { to: "/cleanup", label: "Nettoyage", icon: Trash2, badge: true },
  { to: "/exclusions", label: "Exclusions", icon: ShieldOff },
  { to: "/deletions", label: "Suppressions", icon: Archive },
  { to: "/settings", label: "Réglages", icon: SettingsIcon },
];

function Layout({ username, onLogout }: { username: string | null; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setOpen(false), [location.pathname]);
  const { data: pending } = useApi<any[]>("/candidates?status=pending", 60_000);
  const { data: health } = useApi<{ version: string }>("/health");
  const logout = async () => {
    await api("/auth/logout", { method: "POST" });
    onLogout();
  };

  const nav = (
    <nav className="flex flex-1 flex-col gap-1 p-3">
      {NAV.map(({ to, label, icon: Icon, end, badge }) => (
        <NavLink
          key={to}
          to={to}
          end={end}
          className={({ isActive }) =>
            `flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition ${isActive ? "bg-accent/15 text-ink" : "text-ink-2 hover:bg-panel-2 hover:text-ink"}`
          }
        >
          <Icon size={18} />
          <span className="flex-1">{label}</span>
          {badge && pending && pending.length > 0 && <span className="rounded-full bg-warn px-2 py-0.5 text-xs font-semibold text-black">{pending.length}</span>}
        </NavLink>
      ))}
    </nav>
  );

  const footer = (
    <div className="border-t border-line p-3">
      <button onClick={logout} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm text-ink-2 hover:bg-panel-2 hover:text-ink">
        <LogOut size={18} /> Déconnexion{username ? ` (${username})` : ""}
      </button>
      {health && <p className="px-3 pt-2 text-[11px] text-ink-2">Version {health.version}</p>}
    </div>
  );

  const brand = (
    <div className="flex items-center gap-2 font-semibold">
      <img src="/favicon.svg" alt="" className="h-7 w-7" /> Media Cleaner
    </div>
  );

  return (
    <div className="flex h-full">
      <aside className="hidden w-60 shrink-0 flex-col border-r border-line bg-panel lg:flex">
        <div className="flex h-14 items-center px-5">{brand}</div>
        {nav}
        {footer}
      </aside>

      {open && (
        <div className="fixed inset-0 z-40 lg:hidden" onClick={() => setOpen(false)}>
          <div className="absolute inset-0 bg-black/60" />
          <aside className="absolute inset-y-0 left-0 flex w-72 flex-col bg-panel" onClick={(e) => e.stopPropagation()}>
            <div className="flex h-14 items-center justify-between px-5">
              {brand}
              <button onClick={() => setOpen(false)} aria-label="Fermer le menu">
                <X size={20} />
              </button>
            </div>
            {nav}
            {footer}
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between border-b border-line bg-bg/90 px-4 backdrop-blur lg:justify-end">
          <button className="lg:hidden" onClick={() => setOpen(true)} aria-label="Ouvrir le menu">
            <Menu size={22} />
          </button>
          <div className="lg:hidden">{brand}</div>
          <Notifications />
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5 sm:px-6">
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/history" element={<History />} />
            <Route path="/stats" element={<Stats />} />
            <Route path="/library" element={<Library />} />
            <Route path="/files" element={<Files />} />
            <Route path="/cleanup" element={<Cleanup />} />
            <Route path="/exclusions" element={<Exclusions />} />
            <Route path="/deletions" element={<Deletions />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="*" element={<Dashboard />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

function Notifications() {
  const { data, reload } = useApi<{ unread: number; rows: any[] }>("/notifications", 60_000);
  const [open, setOpen] = useState(false);
  const toggle = async () => {
    setOpen(!open);
    if (!open && data?.unread) {
      await api("/notifications/read", { method: "POST" });
      void reload();
    }
  };
  return (
    <div className="relative">
      <button onClick={toggle} className="relative rounded-lg p-2 text-ink-2 hover:bg-panel-2 hover:text-ink" aria-label="Notifications">
        <Bell size={20} />
        {!!data?.unread && <span className="absolute right-1 top-1 h-2.5 w-2.5 rounded-full bg-warn" />}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="card fixed inset-x-2 top-14 z-50 max-h-[70vh] overflow-auto shadow-2xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-11 sm:w-96">
            <div className="border-b border-line px-4 py-3 font-semibold">Notifications</div>
            {!data?.rows.length && <p className="px-4 py-6 text-center text-sm text-ink-2">Aucune notification</p>}
            {data?.rows.map((n) => (
              <div key={n.id} className="border-b border-line px-4 py-3 last:border-0">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-sm font-medium">{n.title}</p>
                  <span className="shrink-0 text-xs text-ink-2">{fmtDateTime(n.created_at)}</span>
                </div>
                {n.body && <p className="mt-1 whitespace-pre-line text-xs text-ink-2">{n.body}</p>}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
