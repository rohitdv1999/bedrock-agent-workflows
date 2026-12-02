import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RetrieveCommand } from "@aws-sdk/client-bedrock-agent-runtime";
import { getAgentRuntimeClient } from "./clients";
import type { Logger } from "./logger";

export interface Passage {
  sourceId: string;
  title: string;
  text: string;
  score: number;
}

export interface KnowledgeSource {
  search(query: string, maxResults: number): Promise<Passage[]>;
}

const STOPWORDS = new Set(
  "a an and are as at be by can do does for from how i if in is it its my of on or the to what when where which who will with you your".split(" "),
);

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

interface Chunk {
  sourceId: string;
  title: string;
  text: string;
  terms: Map<string, number>;
  length: number;
}

/** Locate the Markdown corpus: explicit override, bundled next to the code, or the repo root. */
export function resolveKbDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.KB_DIR) return env.KB_DIR;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "kb"), join(here, "..", "..", "kb")];
  const found = candidates.find((dir) => existsSync(dir));
  if (!found) throw new Error(`Knowledge corpus not found. Looked in: ${candidates.join(", ")}`);
  return found;
}

/**
 * Keyword search (BM25-style scoring) over a small Markdown corpus. Each `##`
 * section is one passage with a stable id: `kb:<file>#<section number>`.
 */
export class LocalMarkdownKb implements KnowledgeSource {
  private chunks: Chunk[] | undefined;

  constructor(private readonly dir: string = resolveKbDir()) {}

  private load(): Chunk[] {
    if (this.chunks) return this.chunks;
    const chunks: Chunk[] = [];
    for (const file of readdirSync(this.dir).filter((f) => f.endsWith(".md")).sort()) {
      const raw = readFileSync(join(this.dir, file), "utf8");
      const stem = basename(file, ".md");
      const docTitle = /^#\s+(.+)$/m.exec(raw)?.[1]?.trim() ?? stem;
      const sections = raw.split(/^##\s+/m).slice(1);
      sections.forEach((section, i) => {
        const [heading = "", ...body] = section.split("\n");
        const text = `${heading.trim()}\n${body.join("\n").trim()}`.trim();
        const terms = new Map<string, number>();
        const tokens = tokenize(`${docTitle} ${text}`);
        for (const t of tokens) terms.set(t, (terms.get(t) ?? 0) + 1);
        chunks.push({
          sourceId: `kb:${stem}#${i + 1}`,
          title: `${docTitle}: ${heading.trim()}`,
          text,
          terms,
          length: tokens.length,
        });
      });
    }
    this.chunks = chunks;
    return chunks;
  }

  async search(query: string, maxResults: number): Promise<Passage[]> {
    const chunks = this.load();
    const queryTerms = [...new Set(tokenize(query))];
    if (queryTerms.length === 0) return [];
    const avgLen = chunks.reduce((n, c) => n + c.length, 0) / Math.max(chunks.length, 1);
    const k1 = 1.4;
    const b = 0.75;

    const scored = chunks.map((chunk) => {
      let score = 0;
      for (const term of queryTerms) {
        const tf = chunk.terms.get(term) ?? 0;
        if (tf === 0) continue;
        const df = chunks.filter((c) => c.terms.has(term)).length;
        const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * chunk.length) / avgLen)));
      }
      return { chunk, score };
    });

    return scored
      .filter((s) => s.score > 0)
      .sort((a, z) => z.score - a.score)
      .slice(0, maxResults)
      .map(({ chunk, score }) => ({
        sourceId: chunk.sourceId,
        title: chunk.title,
        text: chunk.text,
        score: Number(score.toFixed(3)),
      }));
  }
}

/** Managed retrieval through a Bedrock Knowledge Base. */
export class BedrockKb implements KnowledgeSource {
  constructor(private readonly knowledgeBaseId: string) {}

  async search(query: string, maxResults: number): Promise<Passage[]> {
    const out = await getAgentRuntimeClient().send(
      new RetrieveCommand({
        knowledgeBaseId: this.knowledgeBaseId,
        retrievalQuery: { text: query },
        retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: maxResults } },
      }),
    );
    const passages: Passage[] = [];
    for (const r of out.retrievalResults ?? []) {
      const text = r.content?.text;
      if (!text) continue;
      const uri = r.location?.s3Location?.uri;
      passages.push({
        sourceId: `kb:${createHash("sha256").update(text).digest("hex").slice(0, 10)}`,
        title: uri ? basename(uri) : "Knowledge base",
        text,
        score: r.score ?? 0,
      });
    }
    return passages;
  }
}

/** Try the managed Knowledge Base first; fall back to the bundled corpus if it fails. */
export class FallbackKb implements KnowledgeSource {
  constructor(
    private readonly primary: KnowledgeSource,
    private readonly fallback: KnowledgeSource,
    private readonly log: Logger,
  ) {}

  async search(query: string, maxResults: number): Promise<Passage[]> {
    try {
      return await this.primary.search(query, maxResults);
    } catch (err) {
      this.log.warn("knowledge base retrieve failed, using local corpus", {
        error: err instanceof Error ? err.name : "unknown",
      });
      return this.fallback.search(query, maxResults);
    }
  }
}

export function knowledgeSourceFromEnv(log: Logger, env: NodeJS.ProcessEnv = process.env): KnowledgeSource {
  const local = new LocalMarkdownKb(resolveKbDir(env));
  return env.KNOWLEDGE_BASE_ID ? new FallbackKb(new BedrockKb(env.KNOWLEDGE_BASE_ID), local, log) : local;
}
