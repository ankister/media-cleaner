import type { FastifyBaseLogger } from "fastify";
import type { ScanTask } from "../servers/types.js";

export interface ScanStatus {
  /** scanning: the server is working; syncing: Media Cleaner reads the result. */
  state: "scanning" | "syncing" | "done" | "error";
  progress: number | null;
  error: string | null;
}

interface ScanClient {
  /**
   * Plex: each library is scanned on its own and no result is recorded. The scan is over once no
   * library is being scanned any more, and startScan() skips those already in progress.
   */
  readonly scansPerLibrary?: boolean;
  scanTask(): Promise<ScanTask>;
  startScan(): Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());

/** Starts the library scan of a media server, follows it, then runs `afterwards`. */
export class LibraryScans {
  private scans = new Map<number, ScanStatus>();

  constructor(
    private log: FastifyBaseLogger,
    private pollMs = 5_000,
    private startTimeoutMs = 60_000,
  ) {}

  get(serverId: number): ScanStatus | null {
    return this.scans.get(serverId) ?? null;
  }

  /** Resolves once the scan is started. `finished` is there for the tests. */
  async start(serverId: number, client: ScanClient, afterwards: () => Promise<unknown>): Promise<{ finished: Promise<void> }> {
    const current = this.scans.get(serverId);
    if (current?.state === "scanning" || current?.state === "syncing") throw new Error("Une analyse est déjà en cours");
    const status: ScanStatus = { state: "scanning", progress: null, error: null };
    this.scans.set(serverId, status);
    let before: ScanTask;
    try {
      before = await client.scanTask();
      // Starting it again would cancel the scan in progress: follow that one instead.
      if (!before.running || client.scansPerLibrary) await client.startScan();
    } catch (err) {
      this.scans.delete(serverId);
      throw err;
    }
    const finished = this.follow(client, before, status)
      .then(async () => {
        Object.assign(status, { state: "syncing", progress: null });
        await afterwards();
        status.state = "done";
      })
      .catch((err) => {
        this.log.error({ err, serverId }, "library scan failed");
        Object.assign(status, { state: "error", error: (err as Error).message });
      });
    return { finished };
  }

  private async follow(client: ScanClient, before: ScanTask, status: ScanStatus) {
    const startedAt = Date.now();
    let failures = 0;
    let seen = before.running;
    let idle = 0;
    for (;;) {
      await wait(this.pollMs);
      let task: ScanTask;
      try {
        task = await client.scanTask();
        failures = 0;
      } catch (err) {
        if (++failures >= 5) throw err;
        continue;
      }
      if (task.running) {
        seen = true;
        idle = 0;
        status.progress = task.progress;
      } else if (client.scansPerLibrary) {
        // A quick scan can start and end between two looks: leave it a little longer to show up.
        if (++idle > (seen ? 1 : 2)) return;
      } else if (task.lastEnd !== before.lastEnd) {
        if (task.lastStatus !== "Completed") throw new Error(`L'analyse de Jellyfin n'a pas abouti (${task.lastError ?? task.lastStatus ?? "raison inconnue"})`);
        return;
        // Jellyfin turns idle an instant before it records the result: look twice.
      } else if ((seen && ++idle > 1) || Date.now() - startedAt > this.startTimeoutMs) {
        throw new Error(seen ? "L'analyse de Jellyfin s'est interrompue" : "Jellyfin n'a pas démarré l'analyse");
      }
    }
  }
}
