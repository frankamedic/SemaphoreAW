import { existsSync, statSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import type { Config } from "./config.ts";
import { errMsg, log } from "./log.ts";
import type { SignalCli } from "./signal.ts";
import type { AttRow, Store } from "./store.ts";

const PLAYABLE_AUDIO = new Set(["audio/mp4", "audio/x-m4a", "audio/m4a", "audio/aac", "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav"]);

export function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
}

function which(cmd: string): string | null {
  return Bun.which(cmd);
}

async function run(cmd: string[], timeoutMs = 30000): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, out };
}

/** Attachment cache: fetches from signal-cli on demand, makes watch-friendly derivatives (thumbnails, m4a). */
export class Media {
  private inflight = new Map<string, Promise<string | null>>();
  readonly sips = which("sips");
  readonly afconvert = which("afconvert");
  readonly afinfo = which("afinfo");

  constructor(private cfg: Config, private store: Store, private signal: SignalCli) {}

  private attachmentContext(att: AttRow): { recipient?: string; groupId?: string } {
    const msg = this.store.getMessage(att.msg_id);
    if (!msg) return { recipient: this.store.selfNumber ?? undefined };
    const conv = this.store.getConv(msg.conv_id);
    if (conv?.type === "group" && conv.group_id) return { groupId: conv.group_id };
    if (msg.author === "self") return { recipient: conv?.peer_uuid ?? conv?.peer_number ?? this.store.selfNumber ?? undefined };
    return { recipient: msg.author };
  }

  /** Returns a local path to the original attachment bytes, downloading from signal-cli if needed. */
  ensureLocal(att: AttRow): Promise<string | null> {
    if (att.local_path && existsSync(att.local_path)) return Promise.resolve(att.local_path);
    const existing = this.inflight.get(att.id);
    if (existing) return existing;
    const p = (async () => {
      try {
        const bytes = await this.signal.getAttachment(att.id, this.attachmentContext(att));
        const path = resolve(this.cfg.dataDir, "attachments", safeName(att.id));
        await Bun.write(path, bytes);
        this.store.setAttachmentLocalPath(att.id, path);
        return path;
      } catch (e) {
        log.warn("attachment fetch failed", { id: safeName(att.id), err: errMsg(e) });
        return null;
      } finally {
        this.inflight.delete(att.id);
      }
    })();
    this.inflight.set(att.id, p);
    return p;
  }

  /** Background prefetch for small images and audio so the watch doesn't wait on signal-cli. */
  async prefetch(att: AttRow) {
    const mime = (att.mime ?? "").toLowerCase();
    if (!(mime.startsWith("image/") || mime.startsWith("audio/"))) return;
    if ((att.size ?? 0) > 15 * 1024 * 1024) return;
    const path = await this.ensureLocal(att);
    if (!path) return;
    if (mime.startsWith("audio/") && att.duration_ms == null) {
      const ms = await this.audioDurationMs(path);
      if (ms != null) {
        this.store.db.query("UPDATE attachments SET duration_ms = ? WHERE id = ?").run(ms, att.id);
        this.store.touchMessage(att.msg_id);
      }
    }
    if (mime.startsWith("image/")) await this.thumbnail(att, 200);
  }

  async audioDurationMs(path: string): Promise<number | null> {
    if (!this.afinfo) return null;
    try {
      const { code, out } = await run([this.afinfo, path], 10000);
      if (code !== 0) return null;
      const m = out.match(/estimated duration:\s*([0-9.]+)\s*sec/i);
      return m ? Math.round(Number(m[1]) * 1000) : null;
    } catch {
      return null;
    }
  }

  /** JPEG thumbnail at most `size` px on the long edge (macOS `sips`). Falls back to the original. */
  async thumbnail(att: AttRow, size: number): Promise<{ path: string; mime: string } | null> {
    const src = await this.ensureLocal(att);
    if (!src) return null;
    const mime = (att.mime ?? "").toLowerCase();
    if (!mime.startsWith("image/") || !this.sips) return { path: src, mime: att.mime ?? "application/octet-stream" };
    const s = Math.max(32, Math.min(size, 1024));
    const out = resolve(this.cfg.dataDir, "thumbs", `${safeName(att.id)}_${s}.jpg`);
    if (existsSync(out)) return { path: out, mime: "image/jpeg" };
    const { code } = await run([this.sips, "-s", "format", "jpeg", "-s", "formatOptions", "70", "-Z", String(s), src, "--out", out], 30000);
    if (code === 0 && existsSync(out)) return { path: out, mime: "image/jpeg" };
    log.warn("thumbnail failed; serving original", { id: safeName(att.id) });
    return { path: src, mime: att.mime ?? "application/octet-stream" };
  }

  /** Audio the watch can play with AVAudioPlayer. Converts anything unusual to AAC/m4a with `afconvert`. */
  async playableAudio(att: AttRow): Promise<{ path: string; mime: string } | null> {
    const src = await this.ensureLocal(att);
    if (!src) return null;
    const mime = (att.mime ?? "").toLowerCase().split(";")[0];
    if (PLAYABLE_AUDIO.has(mime) || !this.afconvert) return { path: src, mime: mime || "application/octet-stream" };
    const out = resolve(this.cfg.dataDir, "thumbs", `${safeName(att.id)}.m4a`);
    if (existsSync(out)) return { path: out, mime: "audio/mp4" };
    const { code } = await run([this.afconvert, "-f", "m4af", "-d", "aac", src, out], 60000);
    if (code === 0 && existsSync(out)) return { path: out, mime: "audio/mp4" };
    return { path: src, mime };
  }

  removeFiles(paths: string[]) {
    for (const p of paths) {
      try {
        if (p && existsSync(p)) unlinkSync(p);
      } catch (e) {
        log.warn("could not remove file", { err: errMsg(e) });
      }
    }
    // derived files share the attachment's safe name prefix
  }

  removeDerived(attId: string) {
    const base = resolve(this.cfg.dataDir, "thumbs");
    for (const size of [64, 100, 120, 150, 200, 250, 300, 400]) {
      const p = resolve(base, `${safeName(attId)}_${size}.jpg`);
      if (existsSync(p)) this.removeFiles([p]);
    }
    const m4a = resolve(base, `${safeName(attId)}.m4a`);
    if (existsSync(m4a)) this.removeFiles([m4a]);
  }
}

/** Serves a file with single-range support (AVPlayer and URLSession like Range for audio). */
export function fileResponse(path: string, mime: string, rangeHeader: string | null | undefined): Response {
  const size = statSync(path).size;
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=31536000, immutable",
  };
  const file = Bun.file(path);
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (m && (m[1] !== "" || m[2] !== "")) {
      let start: number;
      let end: number;
      if (m[1] === "") {
        const suffix = Number(m[2]);
        start = Math.max(0, size - suffix);
        end = size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
      }
      if (start > end || start >= size) {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
      }
      headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
      headers["Content-Length"] = String(end - start + 1);
      return new Response(file.slice(start, end + 1), { status: 206, headers });
    }
  }
  headers["Content-Length"] = String(size);
  return new Response(file, { status: 200, headers });
}
