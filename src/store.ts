import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { configId, identity, isPathWithin, RunConfig, validate } from "./model";
import { readIdeaFile, removeIdeaConfig, writeIdea } from "./idea";

export interface SelectedStateStorage {
  get(): string | undefined;
  set(id: string): Promise<void> | void;
}

export class ConfigStore {
  configs: RunConfig[] = [];
  selected = "";
  warnings: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private lastFingerprint = "";
  private recentWrites = new Map<string, number>();

  constructor(
    public roots: string[],
    private stateStorage?: SelectedStateStorage,
  ) {}

  async initialize(): Promise<void> {
    for (const root of this.roots) {
      const ideaDir = path.join(root, ".idea");
      const hadIdea = await fs
        .stat(ideaDir)
        .then((s) => s.isDirectory())
        .catch(() => false);
      await fs.mkdir(path.join(ideaDir, "runConfigurations"), {
        recursive: true,
      });
      if (!hadIdea) {
        await this.ensureGitignore(root);
      }
    }
    await this.reload();
  }

  private async ensureGitignore(root: string): Promise<void> {
    const file = path.join(root, ".gitignore");
    const text = await fs.readFile(file, "utf8").catch(() => "");
    if (
      !text
        .split(/\r?\n/)
        .some((line) =>
          [".idea", ".idea/", "/.idea", "/.idea/"].includes(line.trim()),
        )
    ) {
      await fs.appendFile(
        file,
        `${text && !text.endsWith("\n") ? "\n" : ""}# Local IDEA run configurations\n.idea/\n`,
      );
    }
  }

  /** Returns true if a file watcher event was likely triggered by our own recent write. */
  isOwnRecentWrite(filePath: string): boolean {
    const normalized = path.resolve(filePath);
    const ts = this.recentWrites.get(normalized);
    if (!ts) return false;
    if (Date.now() - ts < 1500) return true;
    this.recentWrites.delete(normalized);
    return false;
  }

  private markOwnWrite(filePath: string): void {
    const now = Date.now();
    this.recentWrites.set(path.resolve(filePath), now);
    if (this.recentWrites.size > 32) {
      for (const [k, v] of this.recentWrites) {
        if (now - v >= 1500) this.recentWrites.delete(k);
      }
    }
  }

  private computeFingerprint(): string {
    return JSON.stringify({
      selected: this.selected,
      warnings: this.warnings,
      configs: this.configs,
    });
  }

  /** Reloads all configs from .run and .idea. Returns true if state actually changed. */
  async reload(): Promise<boolean> {
    const result: RunConfig[] = [];
    const warnings: string[] = [];
    let ideaSelectedName: string | undefined;

    if (!this.selected && this.stateStorage) {
      this.selected = this.stateStorage.get() || "";
    }

    for (const root of this.roots) {
      const candidates: string[] = [];
      for (const dir of [".run", ".idea/runConfigurations"]) {
        const entries = await fs.readdir(path.join(root, dir)).catch(() => []);
        candidates.push(
          ...entries
            .filter((n) => n.endsWith(".xml"))
            .sort()
            .map((n) => path.join(root, dir, n)),
        );
      }
      const workspaceFile = path.join(root, ".idea", "workspace.xml");
      candidates.push(workspaceFile);

      const loaded = await Promise.all(
        candidates.map(async (file) => {
          try {
            const xml = await fs.readFile(file, "utf8");
            const parsed = readIdeaFile(xml, root, file);
            return { file, parsed };
          } catch (error: any) {
            if (error.code !== "ENOENT") {
              return {
                file,
                warning: `${path.relative(root, file)}: ${error.message}`,
              };
            }
            return { file };
          }
        }),
      );

      for (const item of loaded) {
        if (item.warning) warnings.push(item.warning);
        if (item.parsed) {
          if (
            item.file === workspaceFile &&
            !ideaSelectedName &&
            item.parsed.selectedName
          ) {
            ideaSelectedName = item.parsed.selectedName;
          }
          result.push(...item.parsed.configs);
        }
      }

      if (!this.selected) {
        try {
          const data = JSON.parse(
            await fs.readFile(
              path.join(root, ".idea", "starttool-state.json"),
              "utf8",
            ),
          );
          if (data.selected) this.selected = data.selected;
        } catch {
          /* No legacy selection file. */
        }
      }
    }

    this.warnings = warnings;
    const seen = new Set<string>();
    this.configs = result.filter((c) => {
      c.id = configId(c);
      const key = identity(c);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    if (!this.configs.some((c) => c.id === this.selected)) {
      const fromIdea = ideaSelectedName
        ? this.configs.find((c) => c.name === ideaSelectedName)
        : undefined;
      this.selected = fromIdea?.id || this.configs[0]?.id || "";
    }

    const fp = this.computeFingerprint();
    const changed = fp !== this.lastFingerprint;
    this.lastFingerprint = fp;
    return changed;
  }

  save(c: RunConfig, originalId?: string): Promise<RunConfig> {
    const next = this.queue.then(() => this.saveNow(c, originalId));
    this.queue = next.catch(() => {});
    return next;
  }

  remove(id: string): Promise<void> {
    const next = this.queue.then(() => this.removeNow(id));
    this.queue = next.catch(() => {});
    return next;
  }

  private async atomicWrite(file: string, content: string): Promise<void> {
    const temp = `${file}.starttool-${randomUUID().slice(0, 8)}.tmp`;
    this.markOwnWrite(file);
    try {
      await fs.writeFile(temp, content, "utf8");
      await fs.rename(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  private isAllowedConfigFile(file: string, root: string): boolean {
    return [path.join(root, ".idea"), path.join(root, ".run")].some((dir) =>
      isPathWithin(file, dir),
    );
  }

  private async saveNow(c: RunConfig, originalId?: string): Promise<RunConfig> {
    validate(c);
    if (!this.roots.includes(c.root))
      throw new Error("配置必须属于当前工作区");
    // Entry actions reuse the selected variant so its custom environment survives.
    const selected = this.current();
    if (
      !originalId &&
      !c.configKey &&
      selected &&
      identity({ ...selected, configKey: undefined }) === identity(c)
    ) {
      return selected;
    }
    const same = this.configs.find(
      (x) =>
        x.id !== originalId &&
        (identity(x) === identity(c) ||
          (!originalId &&
            !c.configKey &&
            identity({ ...x, configKey: undefined }) === identity(c))),
    );
    if (same) {
      await this.select(same.id);
      return same;
    }
    const original = this.configs.find((x) => x.id === originalId);
    c = { ...c, id: configId(c) };
    const file =
      original?.source ||
      path.join(
        c.root,
        ".idea",
        "runConfigurations",
        `${c.name.replace(/[^\p{L}\p{N}_-]/gu, "_").slice(0, 60)}_${c.id}.xml`,
      );
    // Restrict writes to the project's existing IDEA configuration locations.
    if (!this.isAllowedConfigFile(file, c.root))
      throw new Error("配置文件不在项目配置目录中");
    const previous = await fs.readFile(file, "utf8").catch(() => undefined);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await this.atomicWrite(file, writeIdea(c, previous, original?.name));
    c.source = file;
    this.configs = this.configs.filter(
      (x) => x.id !== originalId && x.id !== c.id,
    );
    this.configs.push(c);
    await this.select(c.id);
    this.lastFingerprint = this.computeFingerprint();
    return c;
  }

  private async removeNow(id: string): Promise<void> {
    const target = this.configs.find((x) => x.id === id);
    if (!target) return;
    if (target.source) {
      const resolved = path.resolve(target.source);
      if (this.isAllowedConfigFile(resolved, target.root)) {
        const xml = await fs.readFile(resolved, "utf8").catch(() => undefined);
        if (xml) {
          const isWorkspace = path.basename(resolved) === "workspace.xml";
          const { xml: updated, remaining } = removeIdeaConfig(
            xml,
            target.name,
          );
          if (!isWorkspace && remaining === 0) {
            this.markOwnWrite(resolved);
            await fs.rm(resolved, { force: true });
          } else {
            await this.atomicWrite(resolved, updated);
          }
        }
      }
    }
    this.configs = this.configs.filter((x) => x.id !== id);
    if (this.selected === id) {
      this.selected = this.configs[0]?.id || "";
      const next = this.current();
      if (next) await this.select(next.id);
      else await this.persistSelected("", target.root);
    }
    this.lastFingerprint = this.computeFingerprint();
  }

  private async persistSelected(id: string, root: string): Promise<void> {
    if (this.stateStorage) {
      await this.stateStorage.set(id);
      return;
    }
    await fs.mkdir(path.join(root, ".idea"), { recursive: true });
    await fs
      .writeFile(
        path.join(root, ".idea", "starttool-state.json"),
        JSON.stringify({ selected: id }, null, 2) + "\n",
      )
      .catch(() => {});
  }

  async select(id: string): Promise<void> {
    const c = this.configs.find((x) => x.id === id);
    if (!c) return;
    this.selected = id;
    await this.persistSelected(id, c.root);
    this.lastFingerprint = this.computeFingerprint();
  }

  current(): RunConfig | undefined {
    return this.configs.find((c) => c.id === this.selected);
  }
}
