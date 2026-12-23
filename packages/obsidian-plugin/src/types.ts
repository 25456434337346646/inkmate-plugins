// 同砚（Inkmate / tiku）Open API v1 契约类型（与 @inkmate/sdk 严格对齐，确保插件自包含打包）。

export interface InkmateUserProfile {
  id: number;
  display_name: string;
  created_at?: string;
}

export interface InkmateSpace {
  id: number;
  name: string;
  is_public: boolean;
  readonly: boolean;
  domain_profile_key: string | null;
  sort: number;
  created_at: string;
}

export interface InkmateCatalog {
  id: number;
  name: string;
  module: "question" | "knowledge" | "file" | "exam";
  parent_id: number | null;
  space_id: number | null;
  sort: number;
  created_at: string;
}

export interface InkmateCatalogNode extends InkmateCatalog {
  question_count: number;
  card_count: number;
  children: InkmateCatalogNode[];
}

export interface InkmateSubQuestion {
  id?: string;
  number?: string;
  type: string;
  type_label?: string;
  stem: string;
  options?: string[];
  answer?: string;
  analysis?: string;
}

export interface InkmateQuestion {
  id: number;
  catalog_id: number | null;
  type: string;
  type_label: string;
  numbering_mode: "grouped" | "continuous";
  sub_questions: InkmateSubQuestion[];
  difficulty: number;
  title: string;
  number: string;
  year: number | null;
  stem: string;
  options: string[];
  answer: string;
  analysis: string;
  analysis_methods: string[];
  extra_blocks: Record<string, string>;
  translation: string;
  source: string;
  region: string;
  tags: string[];
  knowledge: string[];
  created_at: string;
  updated_at: string;
}

export interface CreateQuestionPayload {
  catalog_id: number;
  type?: string;
  type_label?: string;
  numbering_mode?: "grouped" | "continuous";
  sub_questions?: InkmateSubQuestion[];
  difficulty?: number;
  option_columns?: number;
  title?: string;
  number?: string;
  year?: number;
  stem: string;
  options?: string[];
  answer?: string;
  analysis?: string;
  analysis_methods?: string[];
  extra_blocks?: Record<string, string>;
  translation?: string;
  source?: string;
  region?: string;
  tags?: string[];
  knowledge?: string[];
}

export interface InkmateKnowledgeCardSummary {
  id: number;
  space_id: number | null;
  catalog_id: number | null;
  title: string;
  kind: string;
  summary: string;
  kp_name: string;
  body: string;
  revision: number;
  segment_count: number;
}

export interface InkmateKnowledgeSegment {
  id: number;
  kind: string;
  title: string;
  body: string;
  position: number;
}

export interface InkmateKnowledgeCardRef {
  id: number;
  title: string;
  kind: string;
}

export interface InkmateKnowledgeCardDetail extends InkmateKnowledgeCardSummary {
  segments: InkmateKnowledgeSegment[];
  prerequisites: InkmateKnowledgeCardRef[];
  dependents: InkmateKnowledgeCardRef[];
}

export interface DesktopBridgeInfo {
  version: number;
  pid: number;
  port: number;
  api_base: string;
  token: string;
  started_at: string;
}

export type ConnectionMode = "auto" | "pat" | "oauth" | "desktop-bridge";

export interface ResolvedConnection {
  mode: "pat" | "oauth" | "desktop-bridge";
  baseUrl: string;
  token: string;
  bridgePort?: number;
}

export interface CardSyncRecord {
  cardId: number;
  spaceId: number | null;
  filePath: string;
  lastSyncedRevision: number;
  lastSyncedHash: string;
  lastSyncedAt: string;
}
