// 知识卡片 [[双链]] 双向同步引擎（带标准 YAML Frontmatter、segments 段落映射与 .conflict 冲突保护）。

import { InkmateApiError, type InkmateApiClient } from "./api-client.js";
import { composeMarkdown, parseFrontmatter, updateNoteFrontmatter } from "./frontmatter.js";
import type {
  CardSyncRecord,
  InkmateKnowledgeCardDetail,
  InkmateKnowledgeSegment,
  InkmateSpace,
} from "./types.js";

export const KNOWLEDGE_CARD_FRONTMATTER_KEYS = [
  "inkmate_id",
  "space_id",
  "catalog_id",
  "kind",
  "revision",
  "kp_name",
  "summary",
  "prerequisites",
  "synced_at",
] as const;

const STANDARD_KEY_SET = new Set<string>(KNOWLEDGE_CARD_FRONTMATTER_KEYS);
const CONFLICT_FILENAME_REGEX = /\.conflict-\d{8}-\d{6}(?:-\d+)?\.md$/i;
const SEGMENT_HEADING_REGEX = /^##\s+\[([A-Za-z0-9_-]+)\](?:\s+(.*))?$/;

export interface SyncVaultAdapter {
  exists(filePath: string): Promise<boolean>;
  read(filePath: string): Promise<string>;
  write(filePath: string, content: string): Promise<void>;
  listMarkdownFiles(folderPath: string): Promise<string[]>;
  ensureFolder(folderPath: string): Promise<void>;
}

export interface ParsedCardSegment {
  kind: string;
  title: string;
  body: string;
  position: number;
}

export interface ParsedKnowledgeCardNote {
  inkmateId: number | null;
  spaceId: number | null;
  catalogId: number | null;
  title: string;
  kind: string;
  revision: number | null;
  kpName: string;
  summary: string;
  prerequisites: string[];
  prerequisiteTitles: string[];
  syncedAt: string;
  introBody: string;
  fullBody: string;
  segments: ParsedCardSegment[];
  wikiLinks: string[];
  customFrontmatter: Record<string, unknown>;
}

export function normalizeVaultPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

export function sanitizeFileSegment(name: string, fallback = "untitled"): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim();
  return cleaned || fallback;
}

export function isConflictFilePath(filePath: string): boolean {
  return CONFLICT_FILENAME_REGEX.test(filePath);
}

export function formatConflictTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

export function buildCardFilePath(syncFolder: string, spaceName: string, title: string, cardId?: number): string {
  const folder = normalizeVaultPath(syncFolder) || "Inkmate/Knowledge";
  const safeSpace = sanitizeFileSegment(spaceName, "Default");
  const safeTitle = sanitizeFileSegment(title, cardId != null ? `card-${cardId}` : "card");
  return normalizeVaultPath(`${folder}/${safeSpace}/${safeTitle}.md`);
}

export async function allocateConflictFilePath(
  vault: SyncVaultAdapter,
  originalPath: string,
  now: Date = new Date(),
): Promise<string> {
  const normalized = normalizeVaultPath(originalPath);
  const base = normalized.endsWith(".md") ? normalized.slice(0, -3) : normalized;
  const stamp = formatConflictTimestamp(now);
  let candidate = `${base}.conflict-${stamp}.md`;
  let seq = 1;
  while (await vault.exists(candidate)) {
    candidate = `${base}.conflict-${stamp}-${seq}.md`;
    seq += 1;
  }
  return candidate;
}

function toNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isInteger(num) ? num : null;
}

function toStringValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function stripWikiBrackets(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^\[\[([^\]|]+)(?:\|[^\]]+)?\]\]$/);
  return match ? match[1].trim() : trimmed;
}

function formatWikiLink(title: string): string {
  const cleaned = stripWikiBrackets(title);
  return cleaned ? `[[${cleaned}]]` : "";
}

export function extractWikiLinks(markdownBody: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  // 跳过围栏代码块与行内代码，避免误提取代码中的双括号
  const stripped = markdownBody
    .replace(/```[\s\S]*?```/g, "")
    .replace(/~~~[\s\S]*?~~~/g, "")
    .replace(/`[^`\n]+`/g, "");

  const regex = /\[\[([^\]|\n]+)(?:\|[^\]\n]+)?\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(stripped)) !== null) {
    const target = match[1].trim();
    if (!target || /^tiku:\d+$/i.test(target)) continue;
    if (!seen.has(target)) {
      seen.add(target);
      links.push(target);
    }
  }
  return links;
}

export function renderKnowledgeCardSegments(segments: readonly InkmateKnowledgeSegment[]): string {
  if (!segments.length) return "";
  const sorted = [...segments].sort((a, b) => a.position - b.position || a.id - b.id);
  return sorted
    .map((seg) => {
      const kind = (seg.kind || "note").trim();
      const title = (seg.title || "").trim();
      const heading = title ? `## [${kind}] ${title}` : `## [${kind}]`;
      const body = (seg.body || "").replace(/\r\n/g, "\n").trim();
      return body ? `${heading}\n\n${body}` : heading;
    })
    .join("\n\n");
}

export function renderKnowledgeCardBody(card: Pick<InkmateKnowledgeCardDetail, "body" | "segments">): string {
  const intro = (card.body || "").replace(/\r\n/g, "\n").trim();
  const segmentsText = renderKnowledgeCardSegments(card.segments ?? []);
  if (intro && segmentsText) return `${intro}\n\n${segmentsText}`;
  return intro || segmentsText;
}

export function renderKnowledgeCardMarkdown(
  card: InkmateKnowledgeCardDetail,
  options: {
    syncedAt?: string;
    customFrontmatter?: Record<string, unknown>;
  } = {},
): string {
  const syncedAt = options.syncedAt ?? new Date().toISOString();
  const prerequisites = (card.prerequisites ?? [])
    .map((ref) => formatWikiLink(ref.title))
    .filter(Boolean);

  const frontmatter: Record<string, unknown> = {
    ...(options.customFrontmatter ?? {}),
    inkmate_id: card.id,
    space_id: card.space_id ?? null,
    catalog_id: card.catalog_id ?? null,
    kind: card.kind || "definition",
    revision: card.revision,
    kp_name: card.kp_name ?? "",
    summary: card.summary ?? "",
    prerequisites,
    synced_at: syncedAt,
  };

  const body = renderKnowledgeCardBody(card);
  return composeMarkdown(frontmatter, body, KNOWLEDGE_CARD_FRONTMATTER_KEYS);
}

export function parseKnowledgeCardBody(body: string): {
  introBody: string;
  fullBody: string;
  segments: ParsedCardSegment[];
} {
  const normalized = body.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return { introBody: "", fullBody: "", segments: [] };
  }

  const lines = normalized.split("\n");
  const introLines: string[] = [];
  const segments: ParsedCardSegment[] = [];

  let inFence: string | null = null;
  let currentSegment: { kind: string; title: string; lines: string[] } | null = null;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
    }

    if (!inFence) {
      const segMatch = line.match(SEGMENT_HEADING_REGEX);
      if (segMatch) {
        if (currentSegment) {
          segments.push({
            kind: currentSegment.kind,
            title: currentSegment.title,
            body: currentSegment.lines.join("\n").trim(),
            position: segments.length,
          });
        }
        currentSegment = {
          kind: segMatch[1].trim(),
          title: (segMatch[2] ?? "").trim(),
          lines: [],
        };
        continue;
      }
    }

    if (currentSegment) {
      currentSegment.lines.push(line);
    } else {
      introLines.push(line);
    }
  }

  if (currentSegment) {
    segments.push({
      kind: currentSegment.kind,
      title: currentSegment.title,
      body: currentSegment.lines.join("\n").trim(),
      position: segments.length,
    });
  }

  return {
    introBody: introLines.join("\n").trim(),
    fullBody: normalized,
    segments,
  };
}

export function parseKnowledgeCardMarkdown(markdown: string, fallbackTitle = "未命名卡片"): ParsedKnowledgeCardNote {
  const parsed = parseFrontmatter(markdown);
  const data = parsed.data;
  const { introBody, fullBody, segments } = parseKnowledgeCardBody(parsed.body);

  const rawPrereqs = Array.isArray(data.prerequisites)
    ? data.prerequisites.map((v) => String(v))
    : typeof data.prerequisites === "string" && data.prerequisites.trim()
      ? [data.prerequisites.trim()]
      : [];

  const prerequisites = rawPrereqs.map((item) => formatWikiLink(item)).filter(Boolean);
  const prerequisiteTitles = rawPrereqs.map((item) => stripWikiBrackets(item)).filter(Boolean);

  const customFrontmatter: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!STANDARD_KEY_SET.has(k)) {
      customFrontmatter[k] = v;
    }
  }

  const titleFromFm = typeof data.title === "string" && data.title.trim() ? data.title.trim() : "";

  return {
    inkmateId: toNullableInt(data.inkmate_id),
    spaceId: toNullableInt(data.space_id),
    catalogId: toNullableInt(data.catalog_id),
    title: titleFromFm || fallbackTitle,
    kind: toStringValue(data.kind).trim() || "definition",
    revision: toNullableInt(data.revision),
    kpName: toStringValue(data.kp_name),
    summary: toStringValue(data.summary),
    prerequisites,
    prerequisiteTitles,
    syncedAt: toStringValue(data.synced_at),
    introBody,
    fullBody,
    segments,
    wikiLinks: extractWikiLinks(fullBody),
    customFrontmatter,
  };
}

/**
 * 零依赖确定性双 32 位 FNV-1a 内容指纹（忽略 `revision` 与 `synced_at`，仅覆盖笔记实质内容与语义元数据）。
 */
export function computeCardContentHash(note: Pick<
  ParsedKnowledgeCardNote,
  "kind" | "catalogId" | "kpName" | "summary" | "fullBody"
>): string {
  const canonical = JSON.stringify([
    note.kind,
    note.catalogId,
    note.kpName,
    note.summary,
    note.fullBody.replace(/\r\n/g, "\n").trim(),
  ]);

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i += 1) {
    const code = canonical.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function titleFromFilePath(filePath: string): string {
  const normalized = normalizeVaultPath(filePath);
  const slash = normalized.lastIndexOf("/");
  const filename = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  return filename.endsWith(".md") ? filename.slice(0, -3) : filename;
}

function parentFolderOf(filePath: string): string {
  const normalized = normalizeVaultPath(filePath);
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(0, slash) : "";
}

export interface PullCardOutcome {
  action: "pulled_new" | "pulled_update" | "unchanged" | "local_modified" | "conflict";
  cardId: number;
  filePath: string;
  conflictPath?: string;
  localRevision?: number | null;
  remoteRevision: number;
}

export async function pullKnowledgeCardToVault(
  vault: SyncVaultAdapter,
  card: InkmateKnowledgeCardDetail,
  options: {
    syncFolder: string;
    spaceName: string;
    syncState: Record<string, CardSyncRecord>;
    now?: Date;
  },
): Promise<PullCardOutcome> {
  const now = options.now ?? new Date();
  const syncedAt = now.toISOString();
  const key = String(card.id);
  const prevRecord = options.syncState[key];
  const filePath = buildCardFilePath(options.syncFolder, options.spaceName, card.title, card.id);
  const folderPath = parentFolderOf(filePath);
  if (folderPath) {
    await vault.ensureFolder(folderPath);
  }

  const remoteMd = renderKnowledgeCardMarkdown(card, { syncedAt });
  const remoteParsed = parseKnowledgeCardMarkdown(remoteMd, card.title);
  const remoteHash = computeCardContentHash(remoteParsed);

  const fileExists = await vault.exists(filePath);
  if (!fileExists) {
    await vault.write(filePath, remoteMd);
    options.syncState[key] = {
      cardId: card.id,
      spaceId: card.space_id,
      filePath,
      lastSyncedRevision: card.revision,
      lastSyncedHash: remoteHash,
      lastSyncedAt: syncedAt,
    };
    return {
      action: "pulled_new",
      cardId: card.id,
      filePath,
      remoteRevision: card.revision,
    };
  }

  const localRaw = await vault.read(filePath);
  const localParsed = parseKnowledgeCardMarkdown(localRaw, titleFromFilePath(filePath));
  const localHash = computeCardContentHash(localParsed);
  const baseRevision = localParsed.revision ?? prevRecord?.lastSyncedRevision ?? null;

  const remoteChanged =
    baseRevision !== null ? card.revision !== baseRevision : prevRecord ? card.revision !== prevRecord.lastSyncedRevision : true;

  const localModified = prevRecord?.lastSyncedHash
    ? localHash !== prevRecord.lastSyncedHash
    : localHash !== remoteHash;

  // 若远端与本地实质内容一致，静默对齐修订号与同步时间
  if (localHash === remoteHash) {
    if (localParsed.revision !== card.revision || localParsed.inkmateId !== card.id) {
      const aligned = renderKnowledgeCardMarkdown(card, {
        syncedAt,
        customFrontmatter: localParsed.customFrontmatter,
      });
      await vault.write(filePath, aligned);
    }
    options.syncState[key] = {
      cardId: card.id,
      spaceId: card.space_id,
      filePath,
      lastSyncedRevision: card.revision,
      lastSyncedHash: remoteHash,
      lastSyncedAt: syncedAt,
    };
    return {
      action: "unchanged",
      cardId: card.id,
      filePath,
      localRevision: baseRevision,
      remoteRevision: card.revision,
    };
  }

  // 远端未变更但本地已修改：绝不覆盖，留给双向同步的推送步骤处理
  if (!remoteChanged && localModified) {
    return {
      action: "local_modified",
      cardId: card.id,
      filePath,
      localRevision: baseRevision,
      remoteRevision: card.revision,
    };
  }

  // 远端已变更且本地未修改：安全快进更新（保留用户自定义 Frontmatter 字段）
  if (remoteChanged && !localModified) {
    const mergedRemoteMd = renderKnowledgeCardMarkdown(card, {
      syncedAt,
      customFrontmatter: localParsed.customFrontmatter,
    });
    await vault.write(filePath, mergedRemoteMd);
    options.syncState[key] = {
      cardId: card.id,
      spaceId: card.space_id,
      filePath,
      lastSyncedRevision: card.revision,
      lastSyncedHash: remoteHash,
      lastSyncedAt: syncedAt,
    };
    return {
      action: "pulled_update",
      cardId: card.id,
      filePath,
      localRevision: baseRevision,
      remoteRevision: card.revision,
    };
  }

  // 冲突保护：远端 revision 已变化且本地正文/语义字段也已修改 —— 绝不静默覆盖用户笔记！
  const conflictPath = await allocateConflictFilePath(vault, filePath, now);
  const conflictHeader = [
    `> [!warning] 同砚同步冲突副本`,
    `> 远端卡片（ID: ${card.id}，revision: ${card.revision}）与本地笔记（revision: ${baseRevision ?? "未知"}）均发生了修改。`,
    `> 为保护你的笔记不被覆盖，本地原文件已完整保留，远端最新版本已写入本冲突副本，请手动合并后删除本文件。`,
  ].join("\n");

  const conflictMd = renderKnowledgeCardMarkdown(
    {
      ...card,
      body: card.body ? `${conflictHeader}\n\n${card.body}` : conflictHeader,
    },
    { syncedAt },
  );
  await vault.write(conflictPath, conflictMd);

  return {
    action: "conflict",
    cardId: card.id,
    filePath,
    conflictPath,
    localRevision: baseRevision,
    remoteRevision: card.revision,
  };
}

export interface PushCardOutcome {
  action: "pushed_update" | "pushed_create" | "conflict";
  cardId: number;
  filePath: string;
  conflictPath?: string;
  revision: number;
  card?: InkmateKnowledgeCardDetail;
}

export async function pushKnowledgeCardNote(
  client: InkmateApiClient,
  vault: SyncVaultAdapter,
  filePath: string,
  options: {
    defaultSpaceId?: number;
    defaultCatalogId?: number;
    syncState: Record<string, CardSyncRecord>;
    now?: Date;
  },
): Promise<PushCardOutcome> {
  const now = options.now ?? new Date();
  const syncedAt = now.toISOString();
  const normalizedPath = normalizeVaultPath(filePath);
  const raw = await vault.read(normalizedPath);
  const fallbackTitle = titleFromFilePath(normalizedPath);
  const parsed = parseKnowledgeCardMarkdown(raw, fallbackTitle);

  if (parsed.inkmateId !== null && parsed.inkmateId > 0) {
    // 若笔记含 `## [kind]` 段落结构，则仅把引言部分写回 `card.body`，避免把远端已有的 segments 重复拼进 body
    const bodyToSend = parsed.segments.length > 0 ? parsed.introBody : parsed.fullBody;

    try {
      const { card: updated } = await client.updateKnowledgeCard(parsed.inkmateId, {
        revision: parsed.revision ?? undefined,
        title: parsed.title,
        kind: parsed.kind,
        body: bodyToSend,
        summary: parsed.summary,
        kp_name: parsed.kpName,
        catalog_id: parsed.catalogId,
      });

      const refreshedMd = updateNoteFrontmatter(
        raw,
        {
          inkmate_id: updated.id,
          space_id: updated.space_id ?? parsed.spaceId,
          catalog_id: updated.catalog_id ?? parsed.catalogId,
          kind: updated.kind,
          revision: updated.revision,
          kp_name: updated.kp_name,
          summary: updated.summary,
          synced_at: syncedAt,
        },
        KNOWLEDGE_CARD_FRONTMATTER_KEYS,
      );
      await vault.write(normalizedPath, refreshedMd);

      const refreshedParsed = parseKnowledgeCardMarkdown(refreshedMd, fallbackTitle);
      options.syncState[String(updated.id)] = {
        cardId: updated.id,
        spaceId: updated.space_id,
        filePath: normalizedPath,
        lastSyncedRevision: updated.revision,
        lastSyncedHash: computeCardContentHash(refreshedParsed),
        lastSyncedAt: syncedAt,
      };

      return {
        action: "pushed_update",
        cardId: updated.id,
        filePath: normalizedPath,
        revision: updated.revision,
        card: updated,
      };
    } catch (error) {
      if (error instanceof InkmateApiError && (error.status === 409 || error.code === "conflict")) {
        // 远端发生修订号冲突：拉取远端最新版写入 `.conflict-<timestamp>.md`，严禁覆盖本地笔记
        const { card: latestRemote } = await client.getKnowledgeCard(parsed.inkmateId);
        const conflictPath = await allocateConflictFilePath(vault, normalizedPath, now);
        const conflictHeader = [
          `> [!warning] 同砚推送冲突副本`,
          `> 推送卡片（ID: ${latestRemote.id}）时远端修订号已升级至 ${latestRemote.revision}（本地基于 revision ${parsed.revision ?? "未知"}）。`,
          `> 本地原笔记已完整保留，远端最新版已保存至本冲突副本，请对比合并后再推送。`,
        ].join("\n");
        const conflictMd = renderKnowledgeCardMarkdown(
          {
            ...latestRemote,
            body: latestRemote.body ? `${conflictHeader}\n\n${latestRemote.body}` : conflictHeader,
          },
          { syncedAt },
        );
        await vault.write(conflictPath, conflictMd);

        return {
          action: "conflict",
          cardId: latestRemote.id,
          filePath: normalizedPath,
          conflictPath,
          revision: latestRemote.revision,
          card: latestRemote,
        };
      }
      throw error;
    }
  }

  // 新建远端知识卡片
  const spaceId = parsed.spaceId ?? options.defaultSpaceId;
  const catalogId = parsed.catalogId ?? options.defaultCatalogId;
  const { card: created } = await client.createKnowledgeCard({
    title: parsed.title,
    space_id: spaceId ?? undefined,
    catalog_id: catalogId ?? undefined,
    kind: parsed.kind || "definition",
    body: parsed.fullBody,
    summary: parsed.summary || undefined,
    kp_name: parsed.kpName || undefined,
  });

  const updatedMd = updateNoteFrontmatter(
    raw,
    {
      inkmate_id: created.id,
      space_id: created.space_id ?? spaceId ?? null,
      catalog_id: created.catalog_id ?? catalogId ?? null,
      kind: created.kind,
      revision: created.revision,
      kp_name: created.kp_name,
      summary: created.summary,
      prerequisites: parsed.prerequisites,
      synced_at: syncedAt,
    },
    KNOWLEDGE_CARD_FRONTMATTER_KEYS,
  );
  await vault.write(normalizedPath, updatedMd);

  const createdParsed = parseKnowledgeCardMarkdown(updatedMd, fallbackTitle);
  options.syncState[String(created.id)] = {
    cardId: created.id,
    spaceId: created.space_id,
    filePath: normalizedPath,
    lastSyncedRevision: created.revision,
    lastSyncedHash: computeCardContentHash(createdParsed),
    lastSyncedAt: syncedAt,
  };

  return {
    action: "pushed_create",
    cardId: created.id,
    filePath: normalizedPath,
    revision: created.revision,
    card: created,
  };
}

export interface SyncSpacesOptions {
  syncFolder: string;
  selectedSpaceIds?: readonly number[];
  mode?: "bidirectional" | "pull-only";
  pushNewLocalCards?: boolean;
  syncState: Record<string, CardSyncRecord>;
  now?: Date;
}

export interface SyncSpacesReport {
  spacesSynced: number;
  pulledNew: string[];
  pulledUpdated: string[];
  pushedUpdated: string[];
  pushedCreated: string[];
  conflicts: Array<{ cardId: number; filePath: string; conflictPath: string }>;
  unchanged: number;
  errors: Array<{ context: string; message: string }>;
  syncState: Record<string, CardSyncRecord>;
}

async function fetchAllCardsInSpace(client: InkmateApiClient, spaceId: number): Promise<InkmateKnowledgeCardDetail[]> {
  const details: InkmateKnowledgeCardDetail[] = [];
  let page = 1;
  const pageSize = 100;

  while (true) {
    const list = await client.listKnowledgeCards({ space_id: spaceId, page, pageSize });
    for (const summary of list.items) {
      const { card } = await client.getKnowledgeCard(summary.id);
      details.push(card);
    }
    if (list.items.length < pageSize || details.length >= list.total) {
      break;
    }
    page += 1;
  }

  return details;
}

export async function syncKnowledgeSpaces(
  client: InkmateApiClient,
  vault: SyncVaultAdapter,
  options: SyncSpacesOptions,
): Promise<SyncSpacesReport> {
  const mode = options.mode ?? "bidirectional";
  const now = options.now ?? new Date();
  const syncFolder = normalizeVaultPath(options.syncFolder) || "Inkmate/Knowledge";
  const syncState: Record<string, CardSyncRecord> = { ...options.syncState };

  const report: SyncSpacesReport = {
    spacesSynced: 0,
    pulledNew: [],
    pulledUpdated: [],
    pushedUpdated: [],
    pushedCreated: [],
    conflicts: [],
    unchanged: 0,
    errors: [],
    syncState,
  };

  const { items: allSpaces } = await client.listSpaces();
  const selectedSet =
    options.selectedSpaceIds && options.selectedSpaceIds.length > 0
      ? new Set(options.selectedSpaceIds)
      : null;
  const targetSpaces: InkmateSpace[] = selectedSet
    ? allSpaces.filter((s) => selectedSet.has(s.id))
    : allSpaces;

  await vault.ensureFolder(syncFolder);

  for (const space of targetSpaces) {
    report.spacesSynced += 1;
    const spaceFolder = normalizeVaultPath(`${syncFolder}/${sanitizeFileSegment(space.name, `space-${space.id}`)}`);
    await vault.ensureFolder(spaceFolder);

    let cards: InkmateKnowledgeCardDetail[] = [];
    try {
      cards = await fetchAllCardsInSpace(client, space.id);
    } catch (error) {
      report.errors.push({
        context: `空间「${space.name}」拉取列表`,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const remoteCardIds = new Set<number>();
    for (const card of cards) {
      remoteCardIds.add(card.id);
      try {
        const outcome = await pullKnowledgeCardToVault(vault, card, {
          syncFolder,
          spaceName: space.name,
          syncState,
          now,
        });

        if (outcome.action === "pulled_new") {
          report.pulledNew.push(outcome.filePath);
        } else if (outcome.action === "pulled_update") {
          report.pulledUpdated.push(outcome.filePath);
        } else if (outcome.action === "unchanged") {
          report.unchanged += 1;
        } else if (outcome.action === "conflict" && outcome.conflictPath) {
          report.conflicts.push({
            cardId: outcome.cardId,
            filePath: outcome.filePath,
            conflictPath: outcome.conflictPath,
          });
        } else if (outcome.action === "local_modified") {
          if (mode === "bidirectional" && !space.readonly) {
            const pushResult = await pushKnowledgeCardNote(client, vault, outcome.filePath, {
              defaultSpaceId: space.id,
              syncState,
              now,
            });
            if (pushResult.action === "pushed_update") {
              report.pushedUpdated.push(pushResult.filePath);
            } else if (pushResult.action === "conflict" && pushResult.conflictPath) {
              report.conflicts.push({
                cardId: pushResult.cardId,
                filePath: pushResult.filePath,
                conflictPath: pushResult.conflictPath,
              });
            }
          }
        }
      } catch (error) {
        report.errors.push({
          context: `卡片「${card.title}」(#${card.id})`,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // 双向模式下，按需扫描空间目录中尚未绑定 inkmate_id 的新笔记并推送创建（始终跳过 .conflict 副本）
    if (mode === "bidirectional" && options.pushNewLocalCards && !space.readonly) {
      const localFiles = await vault.listMarkdownFiles(spaceFolder);
      for (const localFile of localFiles) {
        if (isConflictFilePath(localFile)) continue;
        try {
          const content = await vault.read(localFile);
          const parsed = parseKnowledgeCardMarkdown(content, titleFromFilePath(localFile));
          if (parsed.inkmateId !== null && remoteCardIds.has(parsed.inkmateId)) {
            continue;
          }
          if (parsed.inkmateId === null) {
            const created = await pushKnowledgeCardNote(client, vault, localFile, {
              defaultSpaceId: space.id,
              syncState,
              now,
            });
            if (created.action === "pushed_create") {
              report.pushedCreated.push(created.filePath);
            }
          }
        } catch (error) {
          report.errors.push({
            context: `本地新卡「${localFile}」`,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  return report;
}
