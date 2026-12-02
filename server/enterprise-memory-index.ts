import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getWorkspaceAuditLedger } from "./agent/merkle-audit.ts";
import { matchesZone, type EnterpriseBrainState } from "./enterprise-brain.ts";
import { scanAndRedactText, scanPromptInjection } from "./enterprise-dlp.ts";
import { DATA_TIER_RANK, type DataClassificationTier } from "./enterprise-governance.ts";

export type MemoryPreloadMode = "preload" | "on_demand";

export interface SemanticMemoryHit {
  docId: string;
  kind: string;
  title: string;
  snippet: string;
  zone: string;
  dataTier: DataClassificationTier;
  preloadMode: MemoryPreloadMode;
  sourceFile?: string;
}

export interface EpisodicMemoryEntry {
  id: string;
  zone: string;
  botId: string;
  summary: string;
  expiresAt: number;
  createdAt: number;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

function resolveDataDir(customDir?: string): string {
  if (customDir) return customDir;
  return process.env.OPENMAUSBOT_DATA_DIR || join(process.cwd(), "data");
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .replace(/[^\p{L}\p{N}\s_-]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

function extractTextFromPdfBuffer(buf: Buffer): string {
  // Check if python3 pypdf/pdfminer is available, else fallback to lightweight PDF literal text extraction
  const tmpDir = mkdtempSync(join(tmpdir(), "rai2-pdf-"));
  const pdfPath = join(tmpDir, "doc.pdf");
  try {
    writeFileSync(pdfPath, buf);
    try {
      const pyOut = execFileSync(
        "python3",
        [
          "-c",
          [
            "import sys",
            "p=sys.argv[1]",
            "txt=''",
            "try:",
            "  import pypdf; r=pypdf.PdfReader(p); txt='\\n'.join(pg.extract_text() or '' for pg in r.pages)",
            "except Exception:",
            "  pass",
            "print(txt)",
          ].join("\n"),
          pdfPath,
        ],
        { timeout: 8000, maxBuffer: 4 * 1024 * 1024 },
      )
        .toString("utf8")
        .trim();
      if (pyOut.length >= 20) return pyOut.slice(0, 200_000);
    } catch {}
    // Fallback lightweight PDF parenthesized text extractor
    const rawLatin = buf.toString("latin1");
    const chunks: string[] = [];
    const re = /\(([^()\\]{2,300})\)\s*Tj/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(rawLatin)) !== null && chunks.length < 3000) {
      chunks.push(m[1]!);
    }
    return chunks.join(" ").trim().slice(0, 200_000) || "PDF Document (indexed metadata)";
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function extractTextFromDocxBuffer(buf: Buffer): string {
  const tmpDir = mkdtempSync(join(tmpdir(), "rai2-docx-"));
  const docxPath = join(tmpDir, "doc.docx");
  try {
    writeFileSync(docxPath, buf);
    const xml = execFileSync("/usr/bin/unzip", ["-p", docxPath, "word/document.xml"], {
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
    }).toString("utf8");
    return xml
      .replace(/<w:p[^>]*>/g, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/\s+\n/g, "\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim()
      .slice(0, 200_000);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export class EnterpriseMemoryIndex {
  private readonly db: DatabaseSync;
  private lastSyncedBrainAt = 0;

  constructor(dataDir?: string) {
    const dir = resolveDataDir(dataDir);
    if (dataDir !== ":memory:") {
      mkdirSync(dir, { recursive: true });
    }
    const dbPath = dataDir === ":memory:" ? ":memory:" : join(dir, "enterprise-memory.sqlite");
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS episodic_memories (
        id TEXT PRIMARY KEY,
        zone TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS semantic_docs (
        doc_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        zone TEXT NOT NULL,
        data_tier TEXT NOT NULL,
        preload_mode TEXT NOT NULL DEFAULT 'on_demand',
        source_file TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS semantic_fts USING fts5(
        doc_id UNINDEXED,
        title,
        content,
        tokenize='unicode61 remove_diacritics 1'
      );
      CREATE TABLE IF NOT EXISTS kg_entities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        zone TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kg_relations (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        target_id TEXT NOT NULL,
        zone TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  public recordEpisodicMemory(input: {
    zone: string;
    botId: string;
    summary: string;
    ttlDays?: number;
  }): EpisodicMemoryEntry {
    const now = Date.now();
    const ttlDays = Math.max(1, Math.min(90, input.ttlDays ?? 14));
    const entry: EpisodicMemoryEntry = {
      id: `ep_${now}_${Math.random().toString(36).slice(2, 7)}`,
      zone: input.zone.trim() || "all",
      botId: input.botId.trim() || "bot",
      summary: input.summary.trim().slice(0, 1500),
      expiresAt: now + ttlDays * 86_400_000,
      createdAt: now,
    };
    this.db
      .prepare("INSERT INTO episodic_memories (id, zone, bot_id, summary, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(entry.id, entry.zone, entry.botId, entry.summary, entry.expiresAt, entry.createdAt);
    return entry;
  }

  public pruneExpiredEpisodicMemories(now = Date.now()): number {
    const res = this.db.prepare("DELETE FROM episodic_memories WHERE expires_at <= ?").run(now);
    return Number(res.changes ?? 0);
  }

  public listEpisodicMemories(zone: string, limit = 10): EpisodicMemoryEntry[] {
    const now = Date.now();
    const rows = this.db
      .prepare("SELECT id, zone, bot_id, summary, expires_at, created_at FROM episodic_memories WHERE expires_at > ? ORDER BY created_at DESC LIMIT 100")
      .all(now) as Array<{ id: string; zone: string; bot_id: string; summary: string; expires_at: number; created_at: number }>;
    return rows
      .filter((r) => matchesZone(r.zone, zone))
      .slice(0, limit)
      .map((r) => ({
        id: r.id,
        zone: r.zone,
        botId: r.bot_id,
        summary: r.summary,
        expiresAt: r.expires_at,
        createdAt: r.created_at,
      }));
  }

  public upsertSemanticDoc(input: {
    docId: string;
    kind: string;
    title: string;
    content: string;
    zone: string;
    dataTier?: DataClassificationTier;
    preloadMode?: MemoryPreloadMode;
    sourceFile?: string;
  }): void {
    const now = Date.now();
    const tier: DataClassificationTier = input.dataTier && input.dataTier in DATA_TIER_RANK ? input.dataTier : "internal";
    const preload: MemoryPreloadMode = input.preloadMode === "preload" ? "preload" : "on_demand";
    this.db
      .prepare(
        `INSERT INTO semantic_docs (doc_id, kind, title, content, zone, data_tier, preload_mode, source_file, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_id) DO UPDATE SET kind=excluded.kind, title=excluded.title, content=excluded.content, zone=excluded.zone, data_tier=excluded.data_tier, preload_mode=excluded.preload_mode, source_file=excluded.source_file`,
      )
      .run(
        input.docId,
        input.kind,
        input.title.slice(0, 200),
        input.content.slice(0, 200_000),
        input.zone.trim() || "all",
        tier,
        preload,
        input.sourceFile ?? null,
        now,
      );
    this.db.prepare("DELETE FROM semantic_fts WHERE doc_id = ?").run(input.docId);
    this.db
      .prepare("INSERT INTO semantic_fts (doc_id, title, content) VALUES (?, ?, ?)")
      .run(input.docId, input.title.slice(0, 200), input.content.slice(0, 200_000));
  }

  public addKnowledgeGraphRelation(input: {
    sourceName: string;
    sourceType?: string;
    relation: string;
    targetName: string;
    targetType?: string;
    zone: string;
  }): void {
    const now = Date.now();
    const zone = input.zone.trim() || "all";
    const srcId = `ent_${zone}_${input.sourceName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
    const tgtId = `ent_${zone}_${input.targetName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
    this.db
      .prepare("INSERT OR IGNORE INTO kg_entities (id, name, entity_type, zone, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(srcId, input.sourceName.trim(), input.sourceType || "concept", zone, now);
    this.db
      .prepare("INSERT OR IGNORE INTO kg_entities (id, name, entity_type, zone, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(tgtId, input.targetName.trim(), input.targetType || "concept", zone, now);
    this.db
      .prepare("INSERT INTO kg_relations (id, source_id, relation, target_id, zone, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`rel_${now}_${Math.random().toString(36).slice(2, 7)}`, srcId, input.relation.trim(), tgtId, zone, now);
  }

  public backfillFromBrain(brainState: EnterpriseBrainState): number {
    if (brainState.updatedAt <= this.lastSyncedBrainAt) return 0;
    let count = 0;
    for (const d of Object.values(brainState.decisions)) {
      if (d.status !== "approved") continue;
      this.upsertSemanticDoc({
        docId: `dec:${d.id}`,
        kind: "decision",
        title: d.title,
        content: d.summary,
        zone: d.scopeZone || "all",
        dataTier: "internal",
        preloadMode: "preload",
      });
      count += 1;
    }
    for (const k of Object.values(brainState.knowledge)) {
      if (k.status !== "approved") continue;
      this.upsertSemanticDoc({
        docId: `kn:${k.id}`,
        kind: k.kind,
        title: k.title,
        content: k.content,
        zone: k.scopeZone || "all",
        dataTier: "internal",
        preloadMode: k.preloadMode === "preload" ? "preload" : "on_demand",
      });
      count += 1;
    }
    this.lastSyncedBrainAt = brainState.updatedAt || Date.now();
    return count;
  }

  public searchRelevantMemory(
    query: string,
    userZone: string,
    maxTier: DataClassificationTier,
    limit = 6,
  ): SemanticMemoryHit[] {
    const maxRank = DATA_TIER_RANK[maxTier] ?? 1;
    const results: SemanticMemoryHit[] = [];
    const seen = new Set<string>();

    const ftsQuery = sanitizeFtsQuery(query);
    if (ftsQuery) {
      let rows: Array<{
        doc_id: string;
        kind: string;
        title: string;
        content: string;
        zone: string;
        data_tier: DataClassificationTier;
        preload_mode: MemoryPreloadMode;
        source_file: string | null;
      }> = [];
      try {
        rows = this.db
          .prepare(
          `SELECT d.doc_id, d.kind, d.title, d.content, d.zone, d.data_tier, d.preload_mode, d.source_file
           FROM semantic_fts f
           JOIN semantic_docs d ON d.doc_id = f.doc_id
           WHERE semantic_fts MATCH ?
           ORDER BY bm25(semantic_fts)
           LIMIT 40`,
        )
          .all(ftsQuery) as typeof rows;
      } catch {
        rows = [];
      }
      for (const r of rows) {
        if (!matchesZone(r.zone, userZone)) continue;
        if ((DATA_TIER_RANK[r.data_tier] ?? 99) > maxRank) continue;
        seen.add(r.doc_id);
        results.push({
          docId: r.doc_id,
          kind: r.kind,
          title: r.title,
          snippet: r.content.slice(0, 400),
          zone: r.zone,
          dataTier: r.data_tier,
          preloadMode: r.preload_mode,
          ...(r.source_file ? { sourceFile: r.source_file } : {}),
        });
        if (results.length >= limit) break;
      }
    }

    if (results.length < limit) {
      const preloads = this.db
        .prepare(
          `SELECT doc_id, kind, title, content, zone, data_tier, preload_mode, source_file
           FROM semantic_docs
           WHERE preload_mode = 'preload'
           ORDER BY created_at DESC
           LIMIT 30`,
        )
        .all() as Array<{
        doc_id: string;
        kind: string;
        title: string;
        content: string;
        zone: string;
        data_tier: DataClassificationTier;
        preload_mode: MemoryPreloadMode;
        source_file: string | null;
      }>;
      for (const r of preloads) {
        if (seen.has(r.doc_id)) continue;
        if (!matchesZone(r.zone, userZone)) continue;
        if ((DATA_TIER_RANK[r.data_tier] ?? 99) > maxRank) continue;
        seen.add(r.doc_id);
        results.push({
          docId: r.doc_id,
          kind: r.kind,
          title: r.title,
          snippet: r.content.slice(0, 400),
          zone: r.zone,
          dataTier: r.data_tier,
          preloadMode: r.preload_mode,
          ...(r.source_file ? { sourceFile: r.source_file } : {}),
        });
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  public ingestUploadedDocument(input: {
    filename: string;
    buffer: Buffer;
    zone: string;
    dataTier?: DataClassificationTier;
    preloadMode?: MemoryPreloadMode;
    actor?: string;
  }): { docId: string; title: string; charsIndexed: number } {
    if (input.buffer.byteLength === 0) throw new Error("empty_file");
    if (input.buffer.byteLength > MAX_UPLOAD_BYTES) throw new Error("file_too_large_max_10mb");

    const baseOnly = basename(input.filename.trim().split("\0").join("").replace(/\\/g, "/"));
    const safeFilename = baseOnly.replace(/\.\.+/g, "_").replace(/[/\\]+/g, "_").slice(0, 160) || "document.txt";
    const ext = extname(safeFilename).toLowerCase();
    const head = input.buffer.subarray(0, 8);
    // Block executables (MZ / ELF) even if renamed
    if ((head[0] === 0x4d && head[1] === 0x5a) || (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46)) {
      throw new Error("executable_binary_forbidden");
    }

    let extractedText = "";
    if (ext === ".pdf") {
      if (!head.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
        throw new Error("invalid_magic_bytes_for_pdf");
      }
      extractedText = extractTextFromPdfBuffer(input.buffer);
    } else if (ext === ".docx") {
      if (!(head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04)) {
        throw new Error("invalid_magic_bytes_for_docx");
      }
      extractedText = extractTextFromDocxBuffer(input.buffer);
    } else if (ext === ".txt" || ext === ".md" || ext === ".csv") {
      if (input.buffer.includes(0x00)) {
        throw new Error("invalid_binary_bytes_in_text_file");
      }
      extractedText = input.buffer.toString("utf8").trim();
    } else {
      throw new Error("unsupported_file_extension");
    }

    if (!extractedText) throw new Error("no_extractable_text");
    const inj = scanPromptInjection(extractedText, { mode: "warn", auditActor: input.actor || "admin" });
    const strippedTags = inj.sanitizedText.replace(/<\/?enterprise_context_data>/gi, "[TAG_REMOVED]");
    const dlp = scanAndRedactText(strippedTags, {
      dlpEnabled: true,
      censorshipEnabled: false,
      auditActor: input.actor || "admin",
      auditAction: "enterprise.document_upload_dlp",
    });
    extractedText = dlp.sanitizedText;
    const uploadedCount = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM semantic_docs WHERE kind = 'uploaded_document'").get() as { cnt: number }
    ).cnt;
    if (uploadedCount >= 500) {
      throw new Error("uploaded_documents_limit_reached_max_500");
    }
    const docId = `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const title = safeFilename.replace(/\.[^.]+$/, "").slice(0, 160) || "Tài liệu công ty";
    this.upsertSemanticDoc({
      docId,
      kind: "uploaded_document",
      title,
      content: extractedText,
      zone: input.zone,
      dataTier: input.dataTier ?? "internal",
      preloadMode: input.preloadMode ?? "on_demand",
      sourceFile: safeFilename,
    });
    getWorkspaceAuditLedger().append("default", input.actor || "admin", "enterprise.document_uploaded", {
      docId,
      filename: input.filename,
      charsIndexed: extractedText.length,
      zone: input.zone,
    });
    return { docId, title, charsIndexed: extractedText.length };
  }

  public listUploadedDocuments(zone = "all"): Array<{
    docId: string;
    title: string;
    zone: string;
    dataTier: string;
    preloadMode: string;
    sourceFile: string | null;
    createdAt: number;
  }> {
    const rows = this.db
      .prepare(
        "SELECT doc_id, title, zone, data_tier, preload_mode, source_file, created_at FROM semantic_docs WHERE kind = 'uploaded_document' ORDER BY created_at DESC LIMIT 100",
      )
      .all() as Array<{
      doc_id: string;
      title: string;
      zone: string;
      data_tier: string;
      preload_mode: string;
      source_file: string | null;
      created_at: number;
    }>;
    return rows
      .filter((r) => !zone || zone === "all" || matchesZone(r.zone, zone))
      .map((r) => ({
        docId: r.doc_id,
        title: r.title,
        zone: r.zone,
        dataTier: r.data_tier,
        preloadMode: r.preload_mode,
        sourceFile: r.source_file,
        createdAt: r.created_at,
      }));
  }

  public setSemanticPreloadMode(docId: string, preloadMode: MemoryPreloadMode): boolean {
    const mode: MemoryPreloadMode = preloadMode === "preload" ? "preload" : "on_demand";
    const res = this.db.prepare("UPDATE semantic_docs SET preload_mode = ? WHERE doc_id = ?").run(mode, docId);
    return Number(res.changes ?? 0) > 0;
  }

  public deleteSemanticDoc(docId: string, actor = "admin"): boolean {
    const res = this.db.prepare("DELETE FROM semantic_docs WHERE doc_id = ?").run(docId);
    this.db.prepare("DELETE FROM semantic_fts WHERE doc_id = ?").run(docId);
    const deleted = Number(res.changes ?? 0) > 0;
    if (deleted) {
      getWorkspaceAuditLedger().append("default", actor, "enterprise.document_deleted", { docId });
    }
    return deleted;
  }
}

let globalMemIndex: EnterpriseMemoryIndex | null = null;
export function getEnterpriseMemoryIndex(): EnterpriseMemoryIndex {
  if (!globalMemIndex) globalMemIndex = new EnterpriseMemoryIndex();
  return globalMemIndex;
}
export function resetEnterpriseMemoryIndexForTest(): void {
  globalMemIndex = null;
}
