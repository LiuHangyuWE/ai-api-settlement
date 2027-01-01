import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LabResult } from "./types.ts";

function writeJson(path: string, data: unknown) {
  const text = JSON.stringify(data, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n";
  writeFileSync(path, text, "utf8");
}

export class EvidenceWriter {
  readonly dir: string;
  readonly files: string[] = [];

  constructor(dir: string) {
    this.dir = dir;
  }

  async save(name: string, data: unknown): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(name)) {
      throw new Error("证据文件名必须是不含路径的 .json 文件名：" + name);
    }
    mkdirSync(this.dir, { recursive: true });
    writeJson(join(this.dir, name), data);
    if (!this.files.includes(name)) this.files.push(name);
  }

  async writeResult(result: LabResult): Promise<void> {
    mkdirSync(this.dir, { recursive: true });
    const target = join(this.dir, "result.json");
    const temporary = target + ".tmp";
    writeJson(temporary, result);
    try {
      renameSync(temporary, target);
    } catch (error) {
      rmSync(target, { force: true });
      renameSync(temporary, target);
      if (!existsSync(target)) throw error;
    }
  }
}

export function revisionOf(cwd: string): string {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
  if (head.status !== 0 || !head.stdout.trim()) return "unknown";
  const status = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
  const dirty = status.status === 0 && status.stdout.trim().length > 0;
  return head.stdout.trim() + (dirty ? "+dirty" : "");
}
