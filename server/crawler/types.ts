export const DEFAULT_CRAWL_CONCURRENCY = 1;
export type CrawlLane = "new" | "old";
export interface HeadCheckpoint {
  time: string;
  keys: string[];
  mode?: "latest-only";
}

export interface Listing {
  key: string;
  serverId: string;
  serverName?: string;
  serverAge?: "one" | "three" | "older";
  highlights?: string[];
  eid: string;
  ordersn: string;
  url: string;
  sellingTime: string | null;
  createdTime: string | null;
  orderTime: string | null;
  name: string;
  price: string;
  attrs: Record<string, string>;
  summary: unknown;
}
export class ListingChangedError extends Error {
  constructor() {
    super("列表在采集中发生变化，正在按当前列表继续匹配");
    this.name = "ListingChangedError";
  }
}
export class ListingDisappearedError extends ListingChangedError {
  constructor() {
    super();
    this.name = "ListingDisappearedError";
  }
}
/** Only official detail evidence can make a listing permanently unavailable. */
export class ListingUnavailableError extends Error {
  accessContext?: import("../access").AccessContext;
  constructor(evidence: string) {
    super(`官网商品已不存在，无法补齐，已跳过且不再重试：${evidence}`);
    this.name = "ListingUnavailableError";
  }
}
export type CrawlAccessKind = "login" | "verification" | "busy";
export class CrawlAccessError extends Error {
  constructor(
    readonly kind: CrawlAccessKind,
    cause?: unknown,
  ) {
    super(
      {
        login: "网站详情要求重新登录，采集已暂停；请重新查询角色列表并完成登录后继续。",
        verification: "网站要求安全验证，采集已暂停；请完成验证后继续。",
        busy: "网站繁忙或要求降低频率，采集已暂停。",
      }[kind],
      { cause },
    );
    this.name = "CrawlAccessError";
  }
}
export function crawlAccessFailure(error: unknown): CrawlAccessError | undefined {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    if (
      error.name === "CrawlAccessError" &&
      "kind" in error &&
      ["login", "verification", "busy"].includes(String(error.kind))
    )
      return error as CrawlAccessError;
  }
  return undefined;
}
export class SellingOrderUnavailableError extends Error {
  constructor() {
    super("网站未提供上架时间倒序，无法持续检查新上架角色");
    this.name = "SellingOrderUnavailableError";
  }
}
export interface ListingPage {
  page: number;
  totalPages: number;
  order: string;
  items: Listing[];
}
export interface CrawlSource {
  maxConcurrency?: number;
  detailFromCurrentList?: true;
  prepare: (order?: string) => Promise<ListingPage>;
  refresh?: (order?: string) => Promise<ListingPage>;
  page: (number: number, refresh?: boolean) => Promise<ListingPage>;
  onShelf: (item: Listing) => Promise<boolean>;
  hover: (item: Listing) => Promise<Listing>;
  detail: (item: Listing) => Promise<RoleDetail>;
  cancelDetails?: (reason: Error) => Promise<void>;
}
export interface TabSnapshot {
  /** Visible detail content with navigation, headers and transient tooltips excluded. */
  contentText?: string;
  collectedAt?: string;
  itemsCollectedAt?: string;
  name: string;
  text: string;
  fields: { name: string; value: string }[];
  tables: string[][][];
  elements: Record<string, string>[];
  tooltips: string[];
  items?: DetailItem[];
  emptyChildSkillSlots?: {
    index: number;
    label: string;
    source: "element-attributes" | "tooltip";
  }[];
  pets?: PetSnapshot[];
  petCount?: number;
  equipmentEmptyProof?: "official-containers";
  equipmentContainers?: Array<{
    id: string;
    present: boolean;
    visible: boolean;
    icons: Array<{ name: string; modelId: string }>;
  }>;
}
export interface PetSnapshot {
  index: number;
  name: string;
  fields: { name: string; value: string }[];
  skills: DetailItem[];
  equipment: DetailItem[];
  innerSkills: DetailItem[];
}
export interface DetailItem {
  readSources?: Record<
    string,
    "element-attributes" | "tooltip" | "official-role-parser" | "visible-text"
  >;
  /** Metadata returned for this exact model by the official page, never inferred from a name. */
  officialModel?: { modelId: string; name?: string; description?: string; category?: string };
  nameSource?: "element" | "official-model" | "tooltip";
  categorySource?: "element" | "official-model" | "official-slot" | "description";
  index: number;
  name: string;
  description?: string;
  attributes?: Record<string, string>;
  tooltip?: string;
  kind?: "skill" | "equipment" | "innerSkill";
  category?: string;
  kindId?: string;
  /** Original official data_equip_type model number, not a search category ID. */
  modelId?: string;
  categoryConfirmation?: {
    source: "user";
    category: string;
    confirmedAt: string;
  };
  categoryEvidence?: {
    version: 1;
    modelId: string;
    name: string;
    category: string;
    roleKey: string;
    location: string;
    collectedAt: string;
  };
  location?: string;
  level?: string;
  skillObservation?: {
    rawName: string;
    id?: string;
    type: string;
    section?: string;
    state: "current" | "future" | "conditional" | "unknown";
  };
}
export interface ValuationCapture {
  version: 1;
  fields: { name: string; value: string; tab: string }[];
  issues: string[];
  source: Record<string, unknown>;
}
export interface RoleDetail {
  sourceEvidence?: {
    version: 1;
    serverId: string;
    eid: string;
    initialRevision: string | null;
    finalRevision: string | null;
    stable: boolean;
    fields: Array<{
      path: string;
      source:
        | "visible-field"
        | "visible-text"
        | "visible-table"
        | "element-attributes"
        | "tooltip"
        | "official-role-parser"
        | "official-container"
        | "official-model"
        | "official-slot"
        | "description";
      state: "observed" | "explicit-empty" | "unknown";
    }>;
  };
  accessContext?: import("../access").AccessContext;
  /** Legacy body-only captures require full recapture before reuse. */
  captureMode?: "body" | "all";
  valuation?: ValuationCapture;
  equipmentCapture?: {
    version: 1;
    collectedAt: string;
    complete: boolean;
    issues: string[];
    emptyProof?: "official-containers" | "explicit-text";
  };
  petCapture?: {
    version: 1;
    collectedAt: string;
    complete: boolean;
    issues: string[];
  };

  formatVersion?: number;
  nativeTabCapture?: {
    pageId: string;
    pageGeneration: number;
    attempts: Array<{ name: string; actionId: string | null; read: boolean; issue?: string }>;
  };
  captureVersion?: number;
  url: string;
  collectedAt: string;
  tabs: TabSnapshot[];
  raw: Record<string, unknown>;
}
export interface SavedRoleRecord {
  listing: Listing;
  detail: RoleDetail | null;
  status: "pending" | "complete" | "failed" | "unavailable";
  error: string | null;
}
export interface Checkpoint {
  key: string;
  time: string | null;
  order: string;
  page: number;
  savedAt: string;
}
export interface PageReview {
  order: string;
  page: number;
  signature: string;
  detectedAt: string;
}
export interface CrawlStatus {
  minRoleTrainingTotal?: number | null;
  filteredTraining?: number;
  headRefresh?: import("./head-refresh").HeadRefreshSettings;
  headRefreshDelayMs?: number;
  concurrency?: number;
  captureStrategy?: "new-first";
  newRunning?: number;
  oldRunning?: number;
  newQueued?: number;
  oldQueued?: number;
  newLimit?: number;
  oldLimit?: number;
  headCheckedAt?: string;
  lastHeadRefreshAt?: string;
  nextHeadCheckAt?: string;
  headPage?: number;
  historyPage?: number;
  includeAssets?: boolean;
  running: boolean;
  phase: "idle" | "locating" | "retrying" | "collecting" | "paused" | "completed" | "error";
  message: string;
  page: number;
  totalPages: number;
  saved: number;
  skipped: number;
  failed?: number;
  retryTotal?: number;
  retryCompleted?: number;
  lastItemError?: string;
  pageReviews?: PageReview[];
  totalSaved: number;
  current?: string;
  itemIndex?: number;
  itemsOnPage?: number;
  detailProgress?: string;
  checkpoint?: Checkpoint;
  latestComplete?: { key: string; collectedAt: string };
  strategy?: string;
  error?: string;
  accessIssue?: CrawlAccessKind;
  browserIssue?: import("../browser-connection").BrowserIssue;
  database: string;
}

export type SavedListingScope = "all" | "complete" | "tasks";

export interface SavedListingPage {
  scope?: SavedListingScope;
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  items: {
    key: string;
    name: string;
    price: string;
    url: string;
    serverId: string;
    serverName: string;
    highlights: string[];
    sellingTime: string | null;
    collectedAt: string | null;
    lastSeenAt: string;
    lastAttemptAt: string | null;
    attemptCount: number;
    status: string;
    published?: boolean;
    valuationReady?: boolean;
    captureMode?: "body" | "all";
    error: string | null;
  }[];
}
