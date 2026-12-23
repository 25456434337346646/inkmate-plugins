// @inkmate/sdk 公共类型定义（与 tiku /api/open/v1/* 线缆字段 snake_case 严格一致）。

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

export interface InkmateImage {
  id: number;
  filename: string;
  original_name: string;
  url: string;
  markdown: string;
  space_id: number | null;
  catalog_id: number | null;
  size: number;
  created_at: string;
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

export interface InkmateFavoriteItem {
  id: number;
  question_id: number;
  kind: "favorite" | "wrong";
  note: string;
  created_at: string;
  updated_at: string;
  question?: InkmateQuestion | null;
}

export interface InkmateVocabEntry {
  headword: string;
  word: string;
  phonetic_uk: string;
  phonetic_us: string;
  pos: string;
  meaning_zh: string;
  collocations: string[];
  level_tags: string[];
  context_sentence: string;
  ai_note: string;
  mastered: boolean;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface UpsertVocabPayload {
  headword: string;
  word?: string;
  phonetic_uk?: string;
  phonetic_us?: string;
  pos?: string;
  meaning_zh: string;
  collocations?: string[];
  level_tags?: string[];
  context_sentence?: string;
  ai_note?: string;
  mastered?: boolean;
}

export interface InkmateTopicListSummary {
  id: number;
  space_id: number;
  name: string;
  sort: number;
  item_count: number;
  created_at: string;
  updated_at: string;
}

export interface InkmateTopicListDetail {
  id: number;
  space_id: number;
  name: string;
  sort: number;
  created_at: string;
  updated_at: string;
  groups: Array<{ id: number; name: string; position: number }>;
  items: Array<{
    id: number;
    group_id: number | null;
    question_id: number | null;
    position: number;
    question: InkmateQuestion | null;
  }>;
}

export interface InkmateOoxmlExportResult {
  ooxml: string;
  docx_base64?: string;
  file_name: string;
  warnings: Array<{ message: string; slot?: string }>;
}

export interface InkmateShareResult {
  token: string;
  url?: string;
  title: string;
  question_ids: number[];
  expires_at: string | null;
}

export interface InkmateOcrQuestionDraft {
  type?: string;
  stem?: string;
  options?: string[];
  answer?: string;
  analysis?: string;
  difficulty?: number;
  knowledge?: string[];
}

export interface InkmateOcrResult {
  questions?: InkmateOcrQuestionDraft[];
  raw_text?: string;
  credits_spent: number;
  [key: string]: unknown;
}

export interface DesktopBridgeInfo {
  version: number;
  pid: number;
  port: number;
  api_base: string;
  token: string;
  started_at: string;
}
