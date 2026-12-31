import { Transform } from "node:stream";
import { baseName, DavError, joinPath, splitPath, type DavClient } from "./client.js";

export type JobKind = "move" | "copy" | "delete";

export interface Job {
  id: number;
  kind: JobKind;
  state: "queued" | "running" | "done" | "cancelled";
  total: number;
  /** Items handled so far, failed ones included. */
  done: number;
  current: string | null;
  /** Bytes sent so far, when the files go through Media Cleaner (two different servers). */
  bytes: number | null;
  errors: string[];
  destination: string | null;
}

interface Task {
  job: Job;
  source: DavClient;
  paths: string[];
  target: { client: DavClient; dir: string } | null;
  abort: AbortController;
}

interface TreeNode {
  path: string;
  /** Path relative to the copied item, "" for the item itself. */
  rel: string;
  dir: boolean;
  size: number | null;
}

const KEEP_FINISHED = 10;

/** Runs the file operations one after the other, outside of the HTTP requests: some last for hours. */
export class FileJobs {
  private tasks: Task[] = [];
  private nextId = 1;
  private running = false;

  constructor(private readonly onError: (err: unknown, job: Job) => void = () => {}) {}

  list(): Job[] {
    return this.tasks.map((t) => t.job);
  }

  add(kind: JobKind, source: DavClient, paths: string[], target: Task["target"]): Job {
    const job: Job = {
      id: this.nextId++,
      kind,
      state: "queued",
      total: paths.length,
      done: 0,
      current: null,
      bytes: null,
      errors: [],
      destination: target && `${target.client.server.name}${splitPath(target.dir).map((p) => ` / ${p}`).join("")}`,
    };
    this.tasks.push({ job, source, paths, target, abort: new AbortController() });
    void this.run();
    return job;
  }

  /** The item in progress on the server's side is finished first: stopping it halfway could split a folder. */
  cancel(id: number) {
    const t = this.tasks.find((x) => x.job.id === id);
    if (!t) return false;
    t.abort.abort();
    if (t.job.state === "queued") t.job.state = "cancelled";
    return true;
  }

  /** Forgets a finished operation, once its result has been read. */
  dismiss(id: number) {
    this.tasks = this.tasks.filter((t) => t.job.id !== id || t.job.state === "queued" || t.job.state === "running");
  }

  private async run() {
    if (this.running) return;
    this.running = true;
    for (let t; (t = this.tasks.find((x) => x.job.state === "queued")); ) {
      const { job, abort } = t;
      job.state = "running";
      for (const path of t.paths) {
        if (abort.signal.aborted) break;
        job.current = baseName(path);
        try {
          await this.item(t, path);
        } catch (err) {
          job.errors.push(`${job.current} : ${(err as Error).message}`);
          this.onError(err, job);
        }
        job.done++;
      }
      job.current = null;
      job.state = abort.signal.aborted ? "cancelled" : "done";
      const finished = this.tasks.filter((x) => x.job.state === "done" || x.job.state === "cancelled");
      const drop = new Set(finished.slice(0, -KEEP_FINISHED));
      this.tasks = this.tasks.filter((x) => !drop.has(x));
    }
    this.running = false;
  }

  private async item(t: Task, path: string) {
    const { source, target, job } = t;
    const item = await source.stat(path);
    if (!item) throw new DavError("introuvable, il a peut-être déjà été déplacé");
    if (job.kind === "delete") return source.remove(path, item.dir);

    const dest = joinPath(target!.dir, baseName(path));
    assertNotInside(source, path, target!.client, dest);
    // Checked here too: not every server honours "Overwrite: F".
    if (await target!.client.stat(dest)) throw new DavError("un élément porte déjà ce nom dans le dossier de destination");
    if (source.server.id === target!.client.server.id) return source.transfer(job.kind === "move" ? "MOVE" : "COPY", path, dest, item.dir);
    await this.acrossServers(t, { path, rel: "", ...item }, dest);
  }

  /** Two different servers: the files go through Media Cleaner. The original is only deleted once everything is copied. */
  private async acrossServers(t: Task, root: TreeNode, dest: string) {
    const { source, job } = t;
    const target = t.target!.client;
    const { signal } = t.abort;
    job.bytes ??= 0;
    const tree = await walk(source, root, signal);
    let created = false;
    try {
      for (const n of tree) {
        if (signal.aborted) throw new DavError("Opération annulée");
        const to = dest + n.rel;
        if (n.dir) {
          await target.mkdir(to, signal);
          created = true;
          continue;
        }
        const res = await source.read(n.path, { signal });
        const length = Number(res.headers["content-length"] ?? n.size ?? NaN);
        const size = Number.isFinite(length) ? length : null;
        let sent = 0;
        created = true;
        const counter = new Transform({
          transform(chunk, _enc, done) {
            sent += chunk.length;
            job.bytes! += chunk.length;
            done(null, chunk);
          },
        });
        res.on("error", (err) => counter.destroy(err));
        res.on("close", () => {
          if (!res.complete) counter.destroy(new DavError("Lecture interrompue"));
        });
        try {
          await target.write(to, res.pipe(counter), size, signal);
        } finally {
          res.destroy();
        }
        const written = await target.stat(to);
        if (!written || (written.size !== null && written.size !== sent) || (size !== null && sent !== size))
          throw new DavError(`copie incomplète de ${baseName(n.path)}`);
      }
    } catch (err) {
      // Nothing existed there before: what has been written is only a partial copy.
      const partial = created && (await target.stat(dest).catch(() => null));
      if (partial) await target.remove(dest, partial.dir).catch(() => {});
      throw err;
    }
    if (job.kind !== "move") return;
    // Also protects from two connections that lead to the same folder under different addresses.
    const now = await walk(source, root, signal);
    if (fingerprint(now) !== fingerprint(tree)) throw new DavError("copié, mais l'original a changé entre-temps : il n'a pas été supprimé");
    await source.remove(root.path, root.dir);
  }
}

const fingerprint = (tree: TreeNode[]) => JSON.stringify(tree.map((n) => [n.rel, n.dir, n.size]).sort());

/** Parents always come before their content. */
async function walk(client: DavClient, root: TreeNode, signal: AbortSignal): Promise<TreeNode[]> {
  const out = [root];
  for (let i = 0; i < out.length; i++) {
    const n = out[i];
    if (!n.dir) continue;
    for (const c of await client.list(n.path, signal)) out.push({ path: joinPath(n.path, c.name), rel: `${n.rel}/${c.name}`, dir: c.dir, size: c.size });
  }
  return out;
}

export function assertNotInside(source: DavClient, from: string, target: DavClient, to: string) {
  const a = source.url(from, true);
  const b = target.url(to, true);
  if (a === b) throw new DavError("il est déjà dans ce dossier");
  if (b.startsWith(a)) throw new DavError("un dossier ne peut pas aller dans lui-même");
}
