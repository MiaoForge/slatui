import type { Database } from "bun:sqlite";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseLinkSpec, parseQuickCapture } from "../cli/parser.ts";
import {
  ConfigSchema,
  DEFAULT_KEYBINDINGS,
  getAreaConfig,
  resolveAreaPrivacy,
  type SlatuiConfig,
} from "../config/schema.ts";
import {
  readRawConfigObject,
  setConfigValueByPath,
  writeConfigObjectAtomic,
} from "../config/writer.ts";
import {
  addChecklistItem,
  deleteChecklistItem,
  toggleChecklistItem,
} from "../core/repos/checklists.ts";
import {
  acknowledgeConferenceChanges,
  listCatalog,
  unwatchConference,
  watchConference,
} from "../core/repos/conferences.ts";
import { beginDraftBatch } from "../core/repos/draft-batch.ts";
import {
  acceptInboxDraft,
  applyDecomposeDraft,
  createInboxDraft,
  discardInboxDraft,
  getInboxDraftById,
  type InboxDraftRecord,
  listInboxDrafts,
  PlanConflictError,
  updateInboxDraft,
} from "../core/repos/inbox.ts";
import {
  bindProjectToConference,
  listProjectSubmissions,
  retargetProjectConference,
  updateMilestone,
} from "../core/repos/milestones.ts";
import {
  archiveDoneTasks,
  archiveNode,
  countDeferredTasks,
  createNode,
  getNextUpcomingDeadlineSummary,
  getNodeById,
  getNodeBySeqId,
  getNodeDetail,
  listBoardTasks,
  listProjects,
  moveNodeStatus,
  resolveNodeRef,
  resolveProjectRef,
  searchNodes,
  undoLastActivity,
  updateNode,
} from "../core/repos/nodes.ts";
import {
  type DailyTriage,
  type DecomposeDraft,
  DecomposeDraftSchema,
  type ExpectedRefIds,
  UpdateTaskProposalSchema,
  WritePlanDraftSchema,
} from "../core/schemas/draft.ts";
import { parseTimeInput } from "../core/services/time.ts";
import type { BoardGroupMode, ConferenceCatalogRecord, NodeRecord } from "../core/types.ts";
import {
  capturePlanExpectedRefs,
  decomposeDraftToWritePlan,
  snapshotCardRevision,
  unifiedDraftToWritePlan,
  updateProposalToWritePlan,
} from "../core/write-plan.ts";
import { openExternalTarget } from "../integrations/open.ts";
import type { SyncReport } from "../sync/types.ts";
import { BottomBar } from "./components/BottomBar.tsx";
import { type AppView, TopBar } from "./components/TopBar.tsx";
import { AiDecomposeOverlay, type AiDecomposePhase } from "./overlays/AiDecomposeOverlay.tsx";
import { CommandPaletteOverlay } from "./overlays/CommandPaletteOverlay.tsx";
import { ConfBrowserOverlay } from "./overlays/ConfBrowserOverlay.tsx";
import {
  buildConfigRows,
  CONFIG_TABS,
  ConfigOverlay,
  type ConfigTab,
} from "./overlays/ConfigOverlay.tsx";
import {
  type DetailEditField,
  DetailOverlay,
  type DetailSplitState,
} from "./overlays/DetailOverlay.tsx";
import { DraftEditOverlay } from "./overlays/DraftEditOverlay.tsx";
import { type FuzzyJumpEntry, FuzzyJumpOverlay } from "./overlays/FuzzyJumpOverlay.tsx";
import { HelpOverlay } from "./overlays/HelpOverlay.tsx";
import { type ProjectBindOption, ProjectBindOverlay } from "./overlays/ProjectBindOverlay.tsx";
import { type ScopeOption, ScopeOverlay } from "./overlays/ScopeOverlay.tsx";
import { TriageOverlay } from "./overlays/TriageOverlay.tsx";
import { type AiTuiRunners, defaultAiTuiRunners } from "./state/ai-runners.ts";
import {
  buildAreaBoardColumns,
  buildStatusBoardColumns,
  clampSelection,
  getAdjacentStatus,
  getBoardLayoutMode,
  getNextCycleStatus,
} from "./state/board-model.ts";
import { filterCommands, getBuiltinCommands } from "./state/commands.ts";
import {
  formatKeyLabel,
  isNavDown,
  isNavLeft,
  isNavRight,
  isNavUp,
  matchesKeySpec,
  resolveKeymap,
  validateKeymapConflicts,
} from "./state/keymap.ts";
import {
  getPlainChar,
  isShiftedLetter,
  PRIORITY_CYCLE,
  parseProjectInput,
  RADAR_SECTIONS,
  RANK_FILTERS,
} from "./state/keys.ts";
import { buildRadarModel } from "./state/radar-model.ts";
import {
  buildTreeModel,
  flattenTree,
  getTreeLeftAction,
  getTreeRightAction,
} from "./state/tree-model.ts";
import { useDbSync } from "./state/use-db-sync.ts";
import { areaLabel, areaShort, getThemeSurfaces, PALETTE } from "./theme.ts";
import { BoardView } from "./views/BoardView.tsx";
import { InboxView } from "./views/InboxView.tsx";
import { type RadarSection, RadarView } from "./views/RadarView.tsx";
import { TreeView } from "./views/TreeView.tsx";

export type SyncRunner = (
  db: Database,
  config: SlatuiConfig,
  customConferencesFile: string,
) => Promise<SyncReport>;

export interface AppProps {
  db: Database;
  dbPath: string;
  config: SlatuiConfig;
  configFile?: string;
  onConfigChange?: (next: SlatuiConfig) => void;
  customConferencesFile?: string;
  syncRunner?: SyncRunner;
  aiRunners?: AiTuiRunners;
  onQuit: () => void;
}

type ActiveOverlay =
  | null
  | "detail"
  | "scope"
  | "fuzzy"
  | "help"
  | "conf_browser"
  | "project_bind"
  | "ai_decompose"
  | "triage"
  | "command_palette"
  | "config";

function isPrivacyErrorObject(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "PrivacyRouteError" ||
    /fail-closed privacy guard|refusing to fall back|refusing to route to cloud|no private ai profile/i.test(
      error.message,
    )
  );
}

type ScopeState =
  | { kind: "all" }
  | { kind: "area"; areaKey: string; label: string }
  | { kind: "node"; nodeId: string; label: string; areaKey: string };

type ProjectBindState =
  | { kind: "bind"; catalog: ConferenceCatalogRecord }
  | { kind: "retarget-project"; catalog: ConferenceCatalogRecord }
  | { kind: "retarget-conf"; project: NodeRecord };

export function App({
  db,
  dbPath,
  config: initialConfig,
  configFile,
  onConfigChange,
  customConferencesFile = "",
  syncRunner,
  aiRunners = defaultAiTuiRunners,
  onQuit,
}: AppProps) {
  const { width, height } = useTerminalDimensions();
  const [config, setLiveConfig] = useState<SlatuiConfig>(initialConfig);
  const keymap = useMemo(() => resolveKeymap(config.keybindings), [config.keybindings]);
  const surfaces = useMemo(() => getThemeSurfaces(config.ui.transparent), [config.ui.transparent]);
  const layoutMode = getBoardLayoutMode(
    width,
    config.ui.board_wide_cols,
    config.ui.board_medium_cols,
  );

  const syncRevision = useDbSync(db, dbPath);
  const [localRevision, setLocalRevision] = useState(0);
  const revision = syncRevision + localRevision;
  const bump = useCallback(() => setLocalRevision((r) => r + 1), []);

  const [activeView, setActiveView] = useState<AppView>("board");
  const [preferredGlobalGroup, setPreferredGlobalGroup] = useState<BoardGroupMode>(
    config.ui.default_board_group,
  );
  const [groupMode, setGroupMode] = useState<BoardGroupMode>(config.ui.default_board_group);
  const [scope, setScope] = useState<ScopeState>({ kind: "all" });
  const [showDoneInArea, setShowDoneInArea] = useState(false);
  const [showDeferred, setShowDeferred] = useState(false);
  const [focusedCol, setFocusedCol] = useState(0);
  const [focusedRow, setFocusedRow] = useState(0);

  const [captureOpen, setCaptureOpen] = useState(false);
  const [captureText, setCaptureText] = useState("");
  const [captureOverrideArea, setCaptureOverrideArea] = useState<string | null>(null);
  const [captureOverrideParentId, setCaptureOverrideParentId] = useState<string | null>(null);

  const [treeCollapsedIds, setTreeCollapsedIds] = useState<Set<string>>(() => new Set());
  const [treeSelectedIndex, setTreeSelectedIndex] = useState(0);
  const [treeCreateOpen, setTreeCreateOpen] = useState(false);
  const [treeCreateText, setTreeCreateText] = useState("");

  const [radarSection, setRadarSection] = useState<RadarSection>("milestones");
  const [radarIndices, setRadarIndices] = useState<Record<RadarSection, number>>({
    milestones: 0,
    watched: 0,
    agenda: 0,
  });
  const [syncing, setSyncing] = useState(false);

  const [overlay, setOverlay] = useState<ActiveOverlay>(null);
  const [detailNodeId, setDetailNodeId] = useState<string | null>(null);
  const [detailChecklistIdx, setDetailChecklistIdx] = useState(0);
  const [detailLinkIdx, setDetailLinkIdx] = useState(0);
  const [detailEditField, setDetailEditField] = useState<DetailEditField | null>(null);
  const [detailEditValue, setDetailEditValue] = useState("");
  const [detailSplitState, setDetailSplitState] = useState<DetailSplitState>({ phase: "idle" });

  const [inboxSelectedIndex, setInboxSelectedIndex] = useState(0);
  const [inboxShowRaw, setInboxShowRaw] = useState(false);
  const [inboxNarrowPane, setInboxNarrowPane] = useState<"list" | "preview">("list");
  const [inboxParsingId, setInboxParsingId] = useState<string | null>(null);
  const [inboxEditAreaOpen, setInboxEditAreaOpen] = useState(false);
  const [inboxEditAreaText, setInboxEditAreaText] = useState("");

  const [editingDraft, setEditingDraft] = useState<{
    draft: DecomposeDraft;
    source?: InboxDraftRecord;
  } | null>(null);
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);
  const [decomposePhase, setDecomposePhase] = useState<AiDecomposePhase>("input");
  const [decomposeRouteMode, setDecomposeRouteMode] = useState<"local" | "cloud">("local");
  const [decomposeText, setDecomposeText] = useState("");
  const [decomposeDraft, setDecomposeDraft] = useState<DecomposeDraft | null>(null);
  const [decomposeRouteLabel, setDecomposeRouteLabel] = useState<string | null>(null);
  const [decomposeRouteTrust, setDecomposeRouteTrust] = useState<string>("private");
  const [decomposeModelUsed, setDecomposeModelUsed] = useState<string>("");
  const [decomposeError, setDecomposeError] = useState<string | null>(null);
  const [decomposeIsPrivacyError, setDecomposeIsPrivacyError] = useState(false);

  const [triagePhase, setTriagePhase] = useState<"loading" | "error" | "ready">("loading");
  const [triageData, setTriageData] = useState<DailyTriage | null>(null);
  const [triageCached, setTriageCached] = useState(false);
  const [triageRouteLabel, setTriageRouteLabel] = useState<string | null>(null);
  const [triageError, setTriageError] = useState<string | null>(null);
  const [triageSelectedIndex, setTriageSelectedIndex] = useState(0);

  const decomposeAbortRef = useRef<AbortController | null>(null);
  const inboxParseAbortRef = useRef<AbortController | null>(null);
  const splitAbortRef = useRef<AbortController | null>(null);
  const triageAbortRef = useRef<AbortController | null>(null);

  const [scopeIndex, setScopeIndex] = useState(0);
  const [fuzzyQuery, setFuzzyQuery] = useState("");
  const [fuzzyIndex, setFuzzyIndex] = useState(0);

  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteIndex, setPaletteIndex] = useState(0);

  const [configTab, setConfigTab] = useState<ConfigTab>("general");
  const [configIndex, setConfigIndex] = useState(0);
  const [configEditing, setConfigEditing] = useState(false);
  const [configEditValue, setConfigEditValue] = useState("");

  const [editTitleNodeId, setEditTitleNodeId] = useState<string | null>(null);
  const [editTitleValue, setEditTitleValue] = useState("");
  const [editTitleSeqLabel, setEditTitleSeqLabel] = useState("");

  const [confQuery, setConfQuery] = useState("");
  const [confSearchFocused, setConfSearchFocused] = useState(false);
  const [confSubFilter, setConfSubFilter] = useState("");
  const [confRankFilter, setConfRankFilter] = useState("");
  const [confIndex, setConfIndex] = useState(0);

  const [projectBindState, setProjectBindState] = useState<ProjectBindState | null>(null);
  const [projectBindIndex, setProjectBindIndex] = useState(0);

  const [toast, setToast] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const showToast = useCallback((text: string, tone: "info" | "error" = "info") => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    setToast({ text, tone });
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3000);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      decomposeAbortRef.current?.abort();
      inboxParseAbortRef.current?.abort();
      splitAbortRef.current?.abort();
      triageAbortRef.current?.abort();
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const boardCards = useMemo(() => {
    void revision;
    return listBoardTasks(db, {
      areaKey: scope.kind === "area" ? scope.areaKey : undefined,
      scopeNodeId: scope.kind === "node" ? scope.nodeId : undefined,
      includeDeferred: showDeferred,
    });
  }, [db, revision, scope, showDeferred]);

  const deferredByArea = useMemo(() => {
    void revision;
    const map: Record<string, number> = {};
    for (const area of config.areas) {
      map[area.key] = countDeferredTasks(db, { areaKey: area.key });
    }
    for (const card of boardCards) {
      if (!(card.area_key in map)) {
        map[card.area_key] = countDeferredTasks(db, { areaKey: card.area_key });
      }
    }
    return map;
  }, [db, revision, config.areas, boardCards]);

  const columns = useMemo(() => {
    if (groupMode === "area") {
      return buildAreaBoardColumns(boardCards, config.areas, {
        showDone: showDoneInArea,
        deferredByArea,
      });
    }
    return buildStatusBoardColumns(boardCards);
  }, [boardCards, config.areas, deferredByArea, groupMode, showDoneInArea]);

  const safeFocusedCol = clampSelection(focusedCol, columns.length);
  const focusedColumn = columns[safeFocusedCol];
  const safeFocusedRow = clampSelection(focusedRow, focusedColumn?.cards.length ?? 0);
  const focusedCard = focusedColumn?.cards[safeFocusedRow] ?? null;

  const projects = useMemo(() => {
    void revision;
    return listProjects(db);
  }, [db, revision]);

  const treeRoots = useMemo(() => {
    void revision;
    return buildTreeModel(db, config);
  }, [db, revision, config]);

  const treeRows = useMemo(
    () => flattenTree(treeRoots, treeCollapsedIds),
    [treeRoots, treeCollapsedIds],
  );
  const safeTreeIndex = clampSelection(treeSelectedIndex, treeRows.length);
  const selectedTreeRow = treeRows[safeTreeIndex];

  const radarData = useMemo(() => {
    void revision;
    return buildRadarModel(db, config);
  }, [db, revision, config]);

  const safeRadarIndices = useMemo<Record<RadarSection, number>>(
    () => ({
      milestones: clampSelection(radarIndices.milestones, radarData.milestones.length),
      watched: clampSelection(radarIndices.watched, radarData.watched.length),
      agenda: clampSelection(radarIndices.agenda, radarData.agenda.length),
    }),
    [radarIndices, radarData],
  );

  const watchedKeys = useMemo(
    () => new Set(radarData.watched.map((w) => w.watch.conf_key)),
    [radarData.watched],
  );

  const availableSubs = useMemo(() => {
    void revision;
    const subs = new Set<string>();
    const rows = db
      .query<{ sub: string }, []>("SELECT DISTINCT UPPER(sub) AS sub FROM conference_catalog")
      .all();
    for (const r of rows) {
      if (r.sub) subs.add(r.sub);
    }
    return ["", ...Array.from(subs).sort()];
  }, [db, revision]);

  const confBrowserResults = useMemo(() => {
    void revision;
    if (overlay !== "conf_browser") return [];
    return listCatalog(db, {
      query: confQuery || undefined,
      sub: confSubFilter || undefined,
      rankCcf: confRankFilter || undefined,
      limit: 100,
    });
  }, [db, revision, overlay, confQuery, confSubFilter, confRankFilter]);

  const safeConfIndex = clampSelection(confIndex, confBrowserResults.length);

  const projectBindOptions = useMemo<ProjectBindOption[]>(() => {
    void revision;
    if (!projectBindState) return [];
    if (projectBindState.kind === "bind") {
      return projects.map((proj) => {
        const activeSub = listProjectSubmissions(db, proj.id).find((s) => s.is_active);
        return {
          id: proj.id,
          label: `${proj.slug ? `@${proj.slug} ` : ""}${proj.title}`,
          meta: activeSub ? `BOUND ${activeSub.venue_label}` : areaShort(config, proj.area_key),
          color: activeSub ? PALETTE.yellow : PALETTE.green,
        };
      });
    }
    if (projectBindState.kind === "retarget-project") {
      const items: ProjectBindOption[] = [];
      for (const proj of projects) {
        const activeSub = listProjectSubmissions(db, proj.id).find((s) => s.is_active);
        if (!activeSub || activeSub.catalog_id === projectBindState.catalog.id) continue;
        items.push({
          id: proj.id,
          label: `${proj.slug ? `@${proj.slug} ` : ""}${proj.title}`,
          meta: `${activeSub.venue_label} →`,
          color: PALETTE.peach,
        });
      }
      return items;
    }
    const activeCatalogId = listProjectSubmissions(db, projectBindState.project.id).find(
      (s) => s.is_active,
    )?.catalog_id;
    return listCatalog(db, { limit: 100 })
      .filter((cat) => cat.id !== activeCatalogId)
      .map((cat) => ({
        id: cat.id,
        label: `${cat.conf_key} ${cat.year} (${cat.edition_id})`,
        meta: cat.rank_ccf ? `CCF-${cat.rank_ccf}` : cat.sub,
        color: PALETTE.sky,
      }));
  }, [db, revision, projectBindState, projects, config]);

  const safeProjectBindIndex = clampSelection(projectBindIndex, projectBindOptions.length);

  const inboxDrafts = useMemo(() => {
    void revision;
    return listInboxDrafts(db, { status: "pending" });
  }, [db, revision]);
  const inboxPendingCount = inboxDrafts.length;
  const safeInboxIndex = clampSelection(inboxSelectedIndex, inboxDrafts.length);
  const selectedInboxDraft = inboxDrafts[safeInboxIndex] ?? null;

  const inboxBaselinesRef = useRef<
    Map<string, { revisions: Record<string, string>; refs: ExpectedRefIds }>
  >(new Map());
  const inboxReviewedRef = useRef<Map<string, Record<string, string>>>(new Map());
  const [inboxConflict, setInboxConflict] = useState<{
    draftId: string;
    message: string;
    details?: string[];
    refreshed?: boolean;
    kind?: "card" | "project";
  } | null>(null);

  const formatCurrentTargetsSummary = useCallback(
    (revs: Record<string, string>): string[] =>
      Object.keys(revs).map((id) => {
        const detail = getNodeDetail(db, id);
        if (!detail) return `Current: target deleted (${id.slice(0, 8)})`;
        const steps = detail.checklists.length;
        return `Current #${detail.node.seq_id}: "${detail.node.title}" [${detail.node.status}]${steps > 0 ? ` · ${steps} step(s)` : ""}`;
      }),
    [db],
  );

  const captureDraftTargetRevisions = useCallback(
    (draft: InboxDraftRecord): { revisions: Record<string, string>; refs: ExpectedRefIds } => {
      const revisions: Record<string, string> = {};
      let refs: ExpectedRefIds = {};
      if (draft.parse_state !== "parsed") return { revisions, refs };
      try {
        const now = new Date();
        if (draft.parsed_payload.proposal_type === "update_task") {
          const parsed = UpdateTaskProposalSchema.safeParse(draft.parsed_payload);
          if (parsed.success) {
            const target = parsed.data.target_id?.trim()
              ? getNodeById(db, parsed.data.target_id.trim())
              : resolveNodeRef(db, parsed.data.ref);
            const rev = target ? snapshotCardRevision(db, target.id) : undefined;
            if (target && rev) revisions[target.id] = rev;
            refs = capturePlanExpectedRefs(db, updateProposalToWritePlan(db, parsed.data, now));
          }
        } else if (draft.parsed_payload.proposal_type === "write_plan") {
          const parsed = WritePlanDraftSchema.safeParse(draft.parsed_payload);
          if (parsed.success) {
            for (const u of parsed.data.update_tasks) {
              const target = u.target_id?.trim()
                ? getNodeById(db, u.target_id.trim())
                : resolveNodeRef(db, u.ref);
              const rev = target ? snapshotCardRevision(db, target.id) : undefined;
              if (target && rev) revisions[target.id] = rev;
            }
            refs = capturePlanExpectedRefs(db, unifiedDraftToWritePlan(parsed.data, now));
          }
        } else {
          const parsed = DecomposeDraftSchema.safeParse(draft.parsed_payload);
          if (parsed.success) {
            refs = capturePlanExpectedRefs(db, decomposeDraftToWritePlan(parsed.data, now));
          }
        }
      } catch {
        // Keep best-effort bindings; acceptInboxDraft validates authoritatively.
      }
      return { revisions, refs };
    },
    [db],
  );

  useEffect(() => {
    if (activeView !== "inbox" || !selectedInboxDraft) return;
    if (!inboxBaselinesRef.current.has(selectedInboxDraft.id)) {
      inboxBaselinesRef.current.set(
        selectedInboxDraft.id,
        captureDraftTargetRevisions(selectedInboxDraft),
      );
    }
    setInboxConflict((prev) => (prev?.draftId === selectedInboxDraft.id ? prev : null));
  }, [activeView, captureDraftTargetRevisions, selectedInboxDraft]);

  const upcomingDeadline = useMemo(() => {
    void revision;
    return getNextUpcomingDeadlineSummary(db, {
      areaKey: scope.kind === "area" || scope.kind === "node" ? scope.areaKey : undefined,
    });
  }, [db, revision, scope]);

  const locateTaskOnBoard = useCallback(
    (
      taskId: string,
      opts: {
        groupMode: BoardGroupMode;
        scope: ScopeState;
        showDone: boolean;
        showDeferred: boolean;
      },
    ): { col: number; row: number } | null => {
      const nextCards = listBoardTasks(db, {
        areaKey: opts.scope.kind === "area" ? opts.scope.areaKey : undefined,
        scopeNodeId: opts.scope.kind === "node" ? opts.scope.nodeId : undefined,
        includeDeferred: opts.showDeferred,
      });
      const colList =
        opts.groupMode === "area"
          ? buildAreaBoardColumns(nextCards, config.areas, {
              showDone: opts.showDone,
              deferredByArea,
            })
          : buildStatusBoardColumns(nextCards);
      const col = colList.findIndex((c) => c.cards.some((card) => card.id === taskId));
      if (col < 0) return null;
      const row = colList[col]?.cards.findIndex((card) => card.id === taskId) ?? 0;
      return { col, row: Math.max(0, row) };
    },
    [config.areas, db, deferredByArea],
  );

  const scopeOptions = useMemo<ScopeOption[]>(() => {
    const opts: ScopeOption[] = [
      { kind: "all", key: "all", label: "All Areas & Projects", badge: "ALL", color: PALETTE.blue },
    ];
    for (const area of config.areas) {
      opts.push({
        kind: "area",
        key: area.key,
        label: area.label,
        badge: area.short,
        color: area.color,
        areaKey: area.key,
      });
    }
    for (const proj of projects) {
      opts.push({
        kind: "project",
        key: proj.id,
        label: proj.slug ? `@${proj.slug} ${proj.title}` : proj.title,
        scopeLabel: proj.slug ? `@${proj.slug}` : proj.title,
        badge: areaShort(config, proj.area_key),
        color: getAreaConfig(config, proj.area_key)?.color ?? PALETTE.subtext1,
        areaKey: proj.area_key,
        projectId: proj.id,
      });
    }
    return opts;
  }, [config, projects]);

  const fuzzyResults = useMemo<FuzzyJumpEntry[]>(() => {
    void revision;
    if (overlay !== "fuzzy") return [];
    const nodeEntries: FuzzyJumpEntry[] = searchNodes(db, fuzzyQuery, { limit: 12 }).map(
      (node) => ({ kind: "node", id: `node:${node.id}`, node }),
    );
    const confEntries: FuzzyJumpEntry[] = listCatalog(db, {
      query: fuzzyQuery || undefined,
      limit: 6,
    }).map((catalog) => ({ kind: "conf", id: `conf:${catalog.id}`, catalog }));
    return [...nodeEntries, ...confEntries];
  }, [db, revision, overlay, fuzzyQuery]);

  const detailData = useMemo(() => {
    void revision;
    if (overlay !== "detail" || !detailNodeId) return null;
    return getNodeDetail(db, detailNodeId);
  }, [db, revision, overlay, detailNodeId]);

  const builtinCommands = useMemo(() => getBuiltinCommands(keymap), [keymap]);
  const filteredCommands = useMemo(
    () => filterCommands(builtinCommands, paletteQuery),
    [builtinCommands, paletteQuery],
  );
  const safePaletteIndex = clampSelection(paletteIndex, filteredCommands.length);

  const configRows = useMemo(
    () => buildConfigRows(configTab, config, keymap),
    [configTab, config, keymap],
  );
  const safeConfigIndex = clampSelection(configIndex, configRows.length);

  const editTitleOpen = editTitleNodeId !== null;

  const applyConfigMutation = useCallback(
    (path: string, rawValue: string): boolean => {
      try {
        const baseRaw = configFile
          ? readRawConfigObject(configFile)
          : (structuredClone(config) as Record<string, unknown>);
        const nextRaw = setConfigValueByPath(baseRaw, path, rawValue);
        const validated = ConfigSchema.parse(nextRaw);
        const conflict = validateKeymapConflicts(validated.keybindings);
        if (conflict) {
          showToast(conflict, "error");
          return false;
        }
        const persisted = configFile ? writeConfigObjectAtomic(configFile, nextRaw) : validated;
        setLiveConfig(persisted);
        onConfigChange?.(persisted);
        if (path === "ui.default_board_group" && scope.kind === "all") {
          setPreferredGlobalGroup(persisted.ui.default_board_group);
          setGroupMode(persisted.ui.default_board_group);
          setFocusedCol(0);
          setFocusedRow(0);
        }
        const displayVal =
          rawValue === "" && path.startsWith("keybindings.") ? "(preset/off)" : rawValue;
        showToast(`${path} → ${displayVal}`);
        return true;
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), "error");
        return false;
      }
    },
    [config, configFile, onConfigChange, scope.kind, showToast],
  );

  const resetKeybindingsConfig = useCallback(() => {
    try {
      const baseRaw = configFile
        ? readRawConfigObject(configFile)
        : (structuredClone(config) as Record<string, unknown>);
      const nextRaw: Record<string, unknown> = {
        ...baseRaw,
        keybindings: { ...DEFAULT_KEYBINDINGS },
      };
      const validated = ConfigSchema.parse(nextRaw);
      const persisted = configFile ? writeConfigObjectAtomic(configFile, nextRaw) : validated;
      setLiveConfig(persisted);
      onConfigChange?.(persisted);
      showToast("Reset keybindings to defaults (ijkl)");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), "error");
    }
  }, [config, configFile, onConfigChange, showToast]);

  const applyEditTitleSubmit = useCallback(
    (raw: string) => {
      if (!editTitleNodeId) return;
      const trimmed = raw.trim();
      if (!trimmed) {
        showToast("Title cannot be empty", "error");
        return;
      }
      try {
        const updated = updateNode(db, editTitleNodeId, { title: trimmed });
        setEditTitleNodeId(null);
        setEditTitleValue("");
        setEditTitleSeqLabel("");
        bump();
        showToast(`Renamed #${updated.seq_id} ${updated.title}`);
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [bump, db, editTitleNodeId, showToast],
  );

  const openInlineEditForNode = useCallback((node: NodeRecord) => {
    setEditTitleNodeId(node.id);
    setEditTitleValue(node.title);
    setEditTitleSeqLabel(`#${node.seq_id}`);
  }, []);

  const archiveNodeWithToast = useCallback(
    (node: NodeRecord) => {
      try {
        archiveNode(db, node.id);
        bump();
        showToast(`Archived #${node.seq_id} ${node.title} (u to undo)`);
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [bump, db, showToast],
  );

  const scopeLabel =
    scope.kind === "all" ? "All" : scope.kind === "area" ? scope.label : scope.label;

  const captureDefaultArea =
    captureOverrideArea ??
    (groupMode === "area" && focusedColumn
      ? focusedColumn.key
      : scope.kind === "area" || scope.kind === "node"
        ? scope.areaKey
        : config.general.default_area);
  const captureTargetLabel =
    captureOverrideParentId !== null
      ? (() => {
          const parent = getNodeById(db, captureOverrideParentId);
          return parent ? (parent.slug ? `@${parent.slug}` : parent.title) : captureDefaultArea;
        })()
      : scope.kind === "node" && captureOverrideArea === null
        ? scope.label
        : `${areaLabel(config, captureDefaultArea)} (${areaShort(config, captureDefaultArea)})`;

  const closeCapture = useCallback(() => {
    setCaptureOpen(false);
    setCaptureText("");
    setCaptureOverrideArea(null);
    setCaptureOverrideParentId(null);
  }, []);

  const applyCaptureSubmit = useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        closeCapture();
        return;
      }

      try {
        const parsed = parseQuickCapture(trimmed, Object.keys(config.kinds));
        if (!parsed.title) {
          showToast("Task title cannot be empty", "error");
          return;
        }

        let parentId: string | null =
          captureOverrideParentId !== null
            ? captureOverrideParentId
            : scope.kind === "node" && captureOverrideArea === null
              ? scope.nodeId
              : null;
        let areaKey = captureDefaultArea;

        if (parsed.targetRef) {
          const areaMatch = getAreaConfig(config, parsed.targetRef);
          if (areaMatch) {
            areaKey = areaMatch.key;
            parentId = null;
          } else {
            const proj = resolveProjectRef(db, parsed.targetRef);
            if (!proj) {
              showToast(`Unknown @${parsed.targetRef}`, "error");
              return;
            }
            parentId = proj.id;
            areaKey = proj.area_key;
          }
        }

        const parentPrivacy = parentId ? getNodeById(db, parentId)?.privacy : undefined;
        const created = createNode(db, {
          area_key: areaKey,
          parent_id: parentId,
          node_type: "task",
          title: parsed.title,
          kind: parsed.kind ?? "misc",
          status: parsed.status ?? "backlog",
          priority: parsed.priority ?? "med",
          privacy: parentPrivacy ?? resolveAreaPrivacy(config, areaKey),
          external_ref: parsed.externalRef,
          defer_until: parsed.deferUntil,
          due_at: parsed.dueAt,
          scheduled_at: parsed.scheduledAt,
          recurrence: parsed.recurrence,
          tags: parsed.tags,
        });

        if (activeView === "tree") {
          const expandId = parentId ?? `area:${areaKey}`;
          setTreeCollapsedIds((prev) => {
            if (!prev.has(expandId)) return prev;
            const next = new Set(prev);
            next.delete(expandId);
            return next;
          });
        }

        const pos = locateTaskOnBoard(created.id, {
          groupMode,
          scope,
          showDone: showDoneInArea,
          showDeferred,
        });
        if (pos) {
          setFocusedCol(pos.col);
          setFocusedRow(pos.row);
        }
        closeCapture();
        bump();
        showToast(`Added #${created.seq_id} · Enter:details · Space:move · u:undo`);
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [
      activeView,
      bump,
      captureDefaultArea,
      captureOverrideArea,
      captureOverrideParentId,
      closeCapture,
      config,
      db,
      groupMode,
      locateTaskOnBoard,
      scope,
      showDeferred,
      showDoneInArea,
      showToast,
    ],
  );

  const treeCreateMeta = useMemo(() => {
    const item = selectedTreeRow?.item;
    if (!item) return null;
    if (item.kind === "area") {
      return {
        nodeType: "project" as const,
        areaKey: item.areaKey,
        parentId: null,
        label: `Project under ${item.label}`,
      };
    }
    if (item.kind === "project" && item.node) {
      return {
        nodeType: "stage" as const,
        areaKey: item.areaKey,
        parentId: item.node.id,
        label: `Stage under ${item.node.slug ? `@${item.node.slug}` : item.node.title}`,
      };
    }
    if (item.kind === "stage" && item.node) {
      return {
        nodeType: "task" as const,
        areaKey: item.areaKey,
        parentId: item.node.id,
        label: `Task under ${item.node.title}`,
      };
    }
    if (item.kind === "task" && item.node) {
      return {
        nodeType: "task" as const,
        areaKey: item.areaKey,
        parentId: item.node.parent_id,
        label: `Sibling task in ${areaShort(config, item.areaKey)}`,
      };
    }
    return null;
  }, [selectedTreeRow, config]);

  const applyTreeCreateSubmit = useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed || !treeCreateMeta) {
        setTreeCreateOpen(false);
        setTreeCreateText("");
        return;
      }

      try {
        const expandParentId = treeCreateMeta.parentId ?? `area:${treeCreateMeta.areaKey}`;
        const parentPrivacy = treeCreateMeta.parentId
          ? getNodeById(db, treeCreateMeta.parentId)?.privacy
          : undefined;
        const resolvedPrivacy = parentPrivacy ?? resolveAreaPrivacy(config, treeCreateMeta.areaKey);

        if (treeCreateMeta.nodeType === "project") {
          const { slug, title } = parseProjectInput(trimmed);
          if (!title) {
            showToast("Project title cannot be empty", "error");
            return;
          }
          const created = createNode(db, {
            area_key: treeCreateMeta.areaKey,
            parent_id: null,
            node_type: "project",
            slug,
            title,
            privacy: resolvedPrivacy,
          });
          showToast(`Created project #${created.seq_id} ${created.title}`);
        } else if (treeCreateMeta.nodeType === "stage") {
          const created = createNode(db, {
            area_key: treeCreateMeta.areaKey,
            parent_id: treeCreateMeta.parentId,
            node_type: "stage",
            title: trimmed,
            privacy: resolvedPrivacy,
          });
          showToast(`Created stage #${created.seq_id} ${created.title}`);
        } else {
          const parsed = parseQuickCapture(trimmed, Object.keys(config.kinds));
          if (!parsed.title) {
            showToast("Task title cannot be empty", "error");
            return;
          }
          const created = createNode(db, {
            area_key: treeCreateMeta.areaKey,
            parent_id: treeCreateMeta.parentId,
            node_type: "task",
            title: parsed.title,
            kind: parsed.kind ?? "misc",
            status: parsed.status ?? "backlog",
            priority: parsed.priority ?? "med",
            privacy: resolvedPrivacy,
            external_ref: parsed.externalRef,
            defer_until: parsed.deferUntil,
            due_at: parsed.dueAt,
            scheduled_at: parsed.scheduledAt,
            recurrence: parsed.recurrence,
            tags: parsed.tags,
          });
          showToast(`Created task #${created.seq_id} ${created.title}`);
        }
        setTreeCollapsedIds((prev) => {
          if (!prev.has(expandParentId)) return prev;
          const next = new Set(prev);
          next.delete(expandParentId);
          return next;
        });
        setTreeCreateOpen(false);
        setTreeCreateText("");
        bump();
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [bump, config, db, showToast, treeCreateMeta],
  );

  const applyDetailEditSubmit = useCallback(
    (raw: string) => {
      if (!detailData || !detailEditField) return;
      const node = detailData.node;
      const trimmed = raw.trim();

      try {
        switch (detailEditField) {
          case "title": {
            if (!trimmed) {
              showToast("Title cannot be empty", "error");
              return;
            }
            const updated = updateNode(db, node.id, { title: trimmed });
            showToast(`Renamed #${updated.seq_id} ${updated.title}`);
            break;
          }
          case "checklist": {
            if (!trimmed) {
              setDetailEditField(null);
              return;
            }
            addChecklistItem(db, node.id, trimmed);
            showToast("Added checklist item");
            break;
          }
          case "link": {
            if (!trimmed) {
              setDetailEditField(null);
              return;
            }
            const parsedLink = parseLinkSpec(trimmed);
            updateNode(db, node.id, { links: [...node.links, parsedLink] });
            showToast(`Added link: ${parsedLink.label}`);
            break;
          }
          case "notes":
            updateNode(db, node.id, { notes: raw });
            showToast("Updated notes");
            break;
          case "blocker":
            updateNode(db, node.id, { blocker_note: trimmed || null });
            showToast(trimmed ? "Updated blocker note" : "Cleared blocker note");
            break;
          case "due":
            updateNode(db, node.id, { due_at: trimmed ? parseTimeInput(trimmed) : null });
            showToast(trimmed ? "Updated due date" : "Cleared due date");
            break;
          case "scheduled":
            updateNode(db, node.id, { scheduled_at: trimmed ? parseTimeInput(trimmed) : null });
            showToast(trimmed ? "Updated scheduled time" : "Cleared scheduled time");
            break;
          case "defer":
            updateNode(db, node.id, { defer_until: trimmed ? parseTimeInput(trimmed) : null });
            showToast(trimmed ? "Updated defer_until" : "Cleared defer_until");
            break;
          case "ref":
            updateNode(db, node.id, { external_ref: trimmed || null });
            showToast(trimmed ? "Updated external ref" : "Cleared external ref");
            break;
        }
        setDetailEditField(null);
        setDetailEditValue("");
        bump();
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [bump, db, detailData, detailEditField, showToast],
  );

  const applyFuzzyJump = useCallback(() => {
    const entry = fuzzyResults[clampSelection(fuzzyIndex, fuzzyResults.length)];
    if (!entry) {
      setOverlay(null);
      return;
    }

    if (entry.kind === "conf") {
      const cat = entry.catalog;
      const watchedIdx = radarData.watched.findIndex((w) => w.watch.conf_key === cat.conf_key);
      setActiveView("radar");
      setFuzzyQuery("");
      if (watchedIdx >= 0) {
        setRadarSection("watched");
        setRadarIndices((prev) => ({ ...prev, watched: watchedIdx }));
        setOverlay(null);
        showToast(`Radar → ${cat.conf_key}`);
      } else {
        setConfQuery(cat.conf_key);
        setConfSubFilter("");
        setConfRankFilter("");
        setConfIndex(0);
        setConfSearchFocused(false);
        setOverlay("conf_browser");
        showToast(`Opened ${cat.conf_key} in browser`);
      }
      return;
    }

    const target = entry.node;
    if (target.node_type === "task") {
      const nextScope: ScopeState = { kind: "all" };
      const nextShowDone = showDoneInArea || (groupMode === "area" && target.status === "done");
      const isTargetDeferred = Boolean(
        target.status !== "done" &&
          target.defer_until &&
          target.defer_until > new Date().toISOString(),
      );
      const nextShowDeferred = showDeferred || isTargetDeferred;

      setScope(nextScope);
      setActiveView("board");
      if (nextShowDone !== showDoneInArea) {
        setShowDoneInArea(nextShowDone);
      }
      if (nextShowDeferred !== showDeferred) {
        setShowDeferred(nextShowDeferred);
      }
      const pos = locateTaskOnBoard(target.id, {
        groupMode,
        scope: nextScope,
        showDone: nextShowDone,
        showDeferred: nextShowDeferred,
      });
      if (pos) {
        setFocusedCol(pos.col);
        setFocusedRow(pos.row);
      }
      setOverlay(null);
      setFuzzyQuery("");
      showToast(`Jumped to #${target.seq_id} ${target.title}`);
      return;
    }

    setScope({
      kind: "node",
      nodeId: target.id,
      label: target.slug ? `@${target.slug}` : target.title,
      areaKey: target.area_key,
    });
    setGroupMode("status");
    setActiveView("board");
    setFocusedCol(0);
    setFocusedRow(0);
    setOverlay(null);
    setFuzzyQuery("");
    showToast(`Scope set to ${target.slug ? `@${target.slug}` : target.title}`);
  }, [
    fuzzyIndex,
    fuzzyResults,
    groupMode,
    locateTaskOnBoard,
    radarData.watched,
    showDeferred,
    showDoneInArea,
    showToast,
  ]);

  const applyScopeSelection = useCallback(() => {
    const chosen = scopeOptions[clampSelection(scopeIndex, scopeOptions.length)];
    if (!chosen) {
      setOverlay(null);
      return;
    }

    if (chosen.kind === "all") {
      setScope({ kind: "all" });
      setGroupMode(preferredGlobalGroup);
      showToast("Scope: All");
    } else if (chosen.kind === "area" && chosen.areaKey) {
      setScope({ kind: "area", areaKey: chosen.areaKey, label: chosen.label });
      setGroupMode("status");
      showToast(`Scope: ${chosen.label}`);
    } else if (chosen.kind === "project" && chosen.projectId && chosen.areaKey) {
      setScope({
        kind: "node",
        nodeId: chosen.projectId,
        label: chosen.scopeLabel ?? chosen.label,
        areaKey: chosen.areaKey,
      });
      setGroupMode("status");
      showToast(`Scope: ${chosen.label}`);
    }
    setFocusedCol(0);
    setFocusedRow(0);
    setOverlay(null);
  }, [preferredGlobalGroup, scopeIndex, scopeOptions, showToast]);

  const applyProjectBindConfirm = useCallback(() => {
    if (!projectBindState) {
      setOverlay(null);
      return;
    }
    const chosen = projectBindOptions[safeProjectBindIndex];
    if (!chosen) {
      setOverlay(null);
      setProjectBindState(null);
      return;
    }

    try {
      if (projectBindState.kind === "bind") {
        const existingActive = listProjectSubmissions(db, chosen.id).find((s) => s.is_active);
        if (existingActive) {
          showToast(
            `Already bound to ${existingActive.venue_label} — press R to retarget`,
            "error",
          );
          return;
        }
        const result = bindProjectToConference(db, chosen.id, projectBindState.catalog.id);
        showToast(
          `Bound → ${result.submission.venue_label} (${result.milestones.length} milestones)`,
        );
      } else if (projectBindState.kind === "retarget-project") {
        const result = retargetProjectConference(db, chosen.id, projectBindState.catalog.id);
        showToast(
          `Retargeted → ${result.submission.venue_label} (skipped ${result.skippedMilestoneCount}, created ${result.milestones.length})`,
        );
      } else {
        const result = retargetProjectConference(db, projectBindState.project.id, chosen.id);
        showToast(
          `Retargeted → ${result.submission.venue_label} (skipped ${result.skippedMilestoneCount}, created ${result.milestones.length})`,
        );
      }
      setOverlay(null);
      setProjectBindState(null);
      bump();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), "error");
    }
  }, [bump, db, projectBindOptions, projectBindState, safeProjectBindIndex, showToast]);

  const triggerSync = useCallback(async () => {
    if (syncing) return;
    if (!syncRunner) {
      showToast("Sync runner not configured", "error");
      return;
    }
    setSyncing(true);
    showToast("Syncing conferences...");
    try {
      const report = await syncRunner(db, config, customConferencesFile);
      if (!mountedRef.current) return;
      bump();
      const status = report.notModified ? "304 unchanged" : `${report.upserted} synced`;
      showToast(`Sync done: ${status}, ${report.changes.length} change(s)`);
    } catch (error) {
      if (!mountedRef.current) return;
      showToast(`Sync failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      if (mountedRef.current) {
        setSyncing(false);
      }
    }
  }, [bump, config, customConferencesFile, db, showToast, syncRunner, syncing]);

  const openAiDecompose = useCallback(() => {
    decomposeAbortRef.current?.abort();
    decomposeAbortRef.current = null;
    setDecomposePhase("input");
    setAsking(false);
    setAnswer(null);
    setDecomposeRouteMode("local");
    setDecomposeText("");
    setDecomposeDraft(null);
    setDecomposeRouteLabel(null);
    setDecomposeError(null);
    setDecomposeIsPrivacyError(false);
    setOverlay("ai_decompose");
  }, []);

  const triggerAiDecompose = useCallback(
    async (raw: string, routeModeOverride?: "local" | "cloud") => {
      const trimmed = raw.trim();
      if (!trimmed) {
        showToast("Enter some text to decompose", "error");
        return;
      }
      const mode = routeModeOverride ?? decomposeRouteMode;
      decomposeAbortRef.current?.abort();
      const controller = new AbortController();
      decomposeAbortRef.current = controller;

      setDecomposePhase("loading");
      setDecomposeError(null);
      setDecomposeIsPrivacyError(false);

      try {
        const areaHint = scope.kind === "area" || scope.kind === "node" ? scope.areaKey : undefined;
        if (
          mode === "cloud" &&
          scope.kind === "node" &&
          getNodeById(db, scope.nodeId)?.privacy !== "public"
        )
          throw new Error("Private scope requires local AI");
        const opts = {
          explicitRoute: mode,
          areaKey: areaHint,
          scopeNodeId: scope.kind === "node" ? scope.nodeId : undefined,
          abortSignal: controller.signal,
        };
        if (asking) {
          const text = await aiRunners.ask(db, config, trimmed, opts);
          if (controller.signal.aborted || !mountedRef.current) return;
          setAnswer(text);
          setDecomposePhase("answer");
          return;
        }
        const res = await aiRunners.decompose(db, config, trimmed, opts);
        if (controller.signal.aborted || !mountedRef.current) return;
        setDecomposeDraft(res.draft);
        setDecomposeRouteLabel(`${res.route.profileName} · ${res.route.profile.model}`);
        setDecomposeRouteTrust(res.route.trust);
        setDecomposeModelUsed(res.route.profile.model);
        setDecomposePhase("preview");
      } catch (error) {
        if (controller.signal.aborted || !mountedRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        setDecomposeError(message);
        setDecomposeIsPrivacyError(isPrivacyErrorObject(error));
        setDecomposePhase("error");
      } finally {
        if (decomposeAbortRef.current === controller) {
          decomposeAbortRef.current = null;
        }
      }
    },
    [aiRunners, asking, config, db, decomposeRouteMode, scope, showToast],
  );

  const applyDecomposeToBoard = useCallback(() => {
    if (!decomposeDraft) return;
    try {
      const res = applyDecomposeDraft(db, decomposeDraft, config);
      setOverlay(null);
      setDecomposeDraft(null);
      setDecomposeText("");
      setDecomposePhase("input");
      bump();
      showToast(
        `Applied: ${res.tasks.length} task(s), ${res.milestones.length} milestone(s), ${res.checklistCount} step(s)`,
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), "error");
    }
  }, [bump, config, db, decomposeDraft, showToast]);

  const saveDecomposeToInbox = useCallback(() => {
    if (!decomposeDraft) return;
    try {
      const saved = createInboxDraft(db, {
        area_key: decomposeDraft.tasks[0]?.area_key ?? decomposeDraft.suggested_area,
        source: "manual",
        route_used: decomposeRouteTrust,
        model_used: decomposeModelUsed,
        parse_state: "parsed",
        raw_text: decomposeText.trim() || decomposeDraft.summary,
        parsed_payload: decomposeDraft as unknown as Record<string, unknown>,
      });
      setOverlay(null);
      setDecomposeDraft(null);
      setDecomposeText("");
      setDecomposePhase("input");
      bump();
      showToast(`Saved draft ${saved.id.slice(0, 8)} to [4] Inbox`);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), "error");
    }
  }, [bump, db, decomposeDraft, decomposeModelUsed, decomposeRouteTrust, decomposeText, showToast]);

  const triggerInboxParse = useCallback(
    async (draftId: string) => {
      inboxParseAbortRef.current?.abort();
      const controller = new AbortController();
      inboxParseAbortRef.current = controller;
      setInboxParsingId(draftId);
      showToast("Parsing draft with AI...");
      try {
        const updated = await aiRunners.parseDraft(db, config, draftId, {
          abortSignal: controller.signal,
        });
        if (controller.signal.aborted || !mountedRef.current) return;
        bump();
        showToast(`Parsed draft → ${updated.route_used}/${updated.model_used || "ai"}`);
      } catch (error) {
        if (controller.signal.aborted || !mountedRef.current) return;
        bump();
        showToast(
          `Parse failed: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      } finally {
        if (inboxParseAbortRef.current === controller) {
          inboxParseAbortRef.current = null;
          if (mountedRef.current) {
            setInboxParsingId(null);
          }
        }
      }
    },
    [aiRunners, bump, config, db, showToast],
  );

  const applyInboxAreaEditSubmit = useCallback(
    (raw: string) => {
      if (!selectedInboxDraft) {
        setInboxEditAreaOpen(false);
        return;
      }
      const trimmed = raw.trim();
      const normalized = trimmed ? (getAreaConfig(config, trimmed)?.key ?? trimmed) : null;
      if (trimmed && !getAreaConfig(config, trimmed)) {
        showToast(`Unknown area "${trimmed}"`, "error");
        return;
      }
      let nextPayload: Record<string, unknown> | undefined;
      if (
        normalized &&
        selectedInboxDraft.parse_state === "parsed" &&
        selectedInboxDraft.parsed_payload.proposal_type !== "update_task" &&
        selectedInboxDraft.parsed_payload.proposal_type !== "write_plan"
      ) {
        const parsed = DecomposeDraftSchema.safeParse(selectedInboxDraft.parsed_payload);
        if (parsed.success) {
          nextPayload = {
            ...parsed.data,
            suggested_area: normalized,
            create_project: parsed.data.create_project
              ? { ...parsed.data.create_project, area_key: normalized }
              : null,
            tasks: parsed.data.tasks.map((t) => ({ ...t, area_key: normalized })),
            milestones: parsed.data.milestones.map((ms) => ({ ...ms, area_key: normalized })),
          };
        }
      }
      updateInboxDraft(
        db,
        selectedInboxDraft.id,
        nextPayload
          ? { area_key: normalized, parsed_payload: nextPayload }
          : { area_key: normalized },
      );
      setInboxEditAreaOpen(false);
      setInboxEditAreaText("");
      bump();
      showToast(normalized ? `Draft area → ${normalized}` : "Cleared draft area override");
    },
    [bump, config, db, selectedInboxDraft, showToast],
  );

  const triggerDetailChecklistSplit = useCallback(
    async (nodeId: string) => {
      splitAbortRef.current?.abort();
      const controller = new AbortController();
      splitAbortRef.current = controller;
      setDetailSplitState({ phase: "loading" });
      try {
        const res = await aiRunners.checklistSplit(db, config, nodeId, {
          abortSignal: controller.signal,
        });
        if (controller.signal.aborted || !mountedRef.current) return;
        setDetailSplitState({
          phase: "preview",
          items: res.result.items,
          routeLabel: `${res.route.profileName} · ${res.route.trust}`,
        });
      } catch (error) {
        if (controller.signal.aborted || !mountedRef.current) return;
        setDetailSplitState({
          phase: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (splitAbortRef.current === controller) {
          splitAbortRef.current = null;
        }
      }
    },
    [aiRunners, config, db],
  );

  const triggerDailyTriage = useCallback(
    async (refresh: boolean) => {
      triageAbortRef.current?.abort();
      const controller = new AbortController();
      triageAbortRef.current = controller;
      setTriagePhase("loading");
      setTriageError(null);
      setOverlay("triage");
      try {
        const res = await aiRunners.dailyTriage(db, config, {
          refresh,
          abortSignal: controller.signal,
        });
        if (controller.signal.aborted || !mountedRef.current) return;
        setTriageData(res.triage);
        setTriageCached(res.cached);
        setTriageRouteLabel(res.route ? `${res.route.profileName} · ${res.route.trust}` : "cached");
        setTriageSelectedIndex(0);
        setTriagePhase("ready");
      } catch (error) {
        if (controller.signal.aborted || !mountedRef.current) return;
        setTriageError(error instanceof Error ? error.message : String(error));
        setTriagePhase("error");
      } finally {
        if (triageAbortRef.current === controller) {
          triageAbortRef.current = null;
        }
      }
    },
    [aiRunners, config, db],
  );

  const jumpFromTriageToTask = useCallback(
    (seqId: number) => {
      const target = getNodeBySeqId(db, seqId);
      if (target?.node_type !== "task") {
        showToast(`Task #${seqId} not found`, "error");
        return;
      }
      const nextScope: ScopeState = { kind: "all" };
      const nextShowDone = showDoneInArea || (groupMode === "area" && target.status === "done");
      const isTargetDeferred = Boolean(
        target.status !== "done" &&
          target.defer_until &&
          target.defer_until > new Date().toISOString(),
      );
      const nextShowDeferred = showDeferred || isTargetDeferred;

      setScope(nextScope);
      setActiveView("board");
      if (nextShowDone !== showDoneInArea) setShowDoneInArea(nextShowDone);
      if (nextShowDeferred !== showDeferred) setShowDeferred(nextShowDeferred);

      const pos = locateTaskOnBoard(target.id, {
        groupMode,
        scope: nextScope,
        showDone: nextShowDone,
        showDeferred: nextShowDeferred,
      });
      if (pos) {
        setFocusedCol(pos.col);
        setFocusedRow(pos.row);
      }
      setOverlay(null);
      showToast(`Jumped to #${target.seq_id} ${target.title}`);
    },
    [db, groupMode, locateTaskOnBoard, showDeferred, showDoneInArea, showToast],
  );

  const openCommandPalette = useCallback(() => {
    setPaletteQuery("");
    setPaletteIndex(0);
    setOverlay("command_palette");
  }, []);

  const openConfigOverlay = useCallback((tab: ConfigTab = "general") => {
    setConfigTab(tab);
    setConfigIndex(0);
    setConfigEditing(false);
    setConfigEditValue("");
    setOverlay("config");
  }, []);

  const executePaletteCommand = useCallback(
    (rawInput: string) => {
      const trimmed = rawInput.trim();
      const spaceIdx = trimmed.indexOf(" ");
      const head = (spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed).toLowerCase();
      const rest = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : "";

      const exact = head
        ? builtinCommands.find(
            (cmd) =>
              cmd.name.toLowerCase() === head || cmd.aliases.some((a) => a.toLowerCase() === head),
          )
        : undefined;
      const selected = exact ?? filteredCommands[safePaletteIndex];

      if (!selected) {
        if (!trimmed) {
          setOverlay(null);
          return;
        }
        showToast(`Unknown command: ${head}`, "error");
        return;
      }

      setPaletteQuery("");
      setPaletteIndex(0);

      switch (selected.id) {
        case "config": {
          if (!rest) {
            openConfigOverlay("general");
            return;
          }
          const presetMatch = /^preset\s+(ijkl|vim)$/i.exec(rest);
          if (presetMatch?.[1]) {
            const ok = applyConfigMutation("keybindings.preset", presetMatch[1].toLowerCase());
            if (ok) setOverlay(null);
            return;
          }
          const setMatch = /^set\s+(\S+)\s*(.*)$/i.exec(rest);
          if (setMatch?.[1]) {
            const rawVal = setMatch[2] ?? "";
            const val = rawVal === '""' || rawVal === "''" ? "" : rawVal;
            const ok = applyConfigMutation(setMatch[1], val);
            if (ok) setOverlay(null);
            return;
          }
          showToast("Usage: config | config preset ijkl|vim | config set <key> <value>", "error");
          return;
        }
        case "help":
          setOverlay("help");
          return;
        case "board":
          setActiveView("board");
          setOverlay(null);
          return;
        case "tree":
          setActiveView("tree");
          setOverlay(null);
          return;
        case "radar":
          setActiveView("radar");
          setOverlay(null);
          return;
        case "inbox":
          setActiveView("inbox");
          setOverlay(null);
          return;
        case "add":
          setOverlay(null);
          if (rest) {
            applyCaptureSubmit(rest);
          } else {
            setCaptureOverrideArea(null);
            setCaptureOverrideParentId(null);
            setCaptureText("");
            setCaptureOpen(true);
          }
          return;
        case "new-project": {
          setOverlay(null);
          if (rest) {
            try {
              const { slug, title } = parseProjectInput(rest);
              if (!title) {
                showToast("Project title cannot be empty", "error");
                return;
              }
              const areaKey =
                scope.kind === "area" || scope.kind === "node"
                  ? scope.areaKey
                  : config.general.default_area;
              const created = createNode(db, {
                area_key: areaKey,
                parent_id: null,
                node_type: "project",
                slug,
                title,
                privacy: resolveAreaPrivacy(config, areaKey),
              });
              setActiveView("tree");
              bump();
              showToast(`Created project #${created.seq_id} ${created.title}`);
            } catch (error) {
              showToast(error instanceof Error ? error.message : String(error), "error");
            }
          } else {
            setActiveView("tree");
            setTreeCreateText("");
            if (treeCreateMeta) {
              setTreeCreateOpen(true);
            }
          }
          return;
        }
        case "edit":
          setOverlay(null);
          if (activeView === "board") {
            if (focusedCard) openInlineEditForNode(focusedCard);
            else showToast("No card selected", "error");
          } else if (activeView === "tree") {
            if (selectedTreeRow?.item.node) openInlineEditForNode(selectedTreeRow.item.node);
            else showToast("Areas are edited in config", "error");
          } else if (activeView === "inbox") {
            if (selectedInboxDraft) {
              setInboxEditAreaText(selectedInboxDraft.area_key ?? "");
              setInboxEditAreaOpen(true);
            } else {
              showToast("No draft selected", "error");
            }
          } else {
            showToast("Edit is available on Board, Tree, and Inbox", "error");
          }
          return;
        case "delete":
          setOverlay(null);
          if (activeView === "board") {
            if (focusedCard) archiveNodeWithToast(focusedCard);
            else showToast("No card selected", "error");
          } else if (activeView === "tree") {
            if (selectedTreeRow?.item.node) archiveNodeWithToast(selectedTreeRow.item.node);
            else showToast("Areas cannot be archived", "error");
          } else if (activeView === "inbox") {
            if (selectedInboxDraft) {
              discardInboxDraft(db, selectedInboxDraft.id);
              bump();
              showToast("Discarded draft");
            } else {
              showToast("No draft selected", "error");
            }
          } else {
            showToast("Delete is available on Board, Tree, and Inbox", "error");
          }
          return;
        case "detail": {
          const target =
            activeView === "board"
              ? focusedCard
              : activeView === "tree" && selectedTreeRow?.item.kind === "task"
                ? (selectedTreeRow.item.node ?? null)
                : null;
          if (!target) {
            setOverlay(null);
            showToast("No task focused", "error");
            return;
          }
          setDetailNodeId(target.id);
          setDetailChecklistIdx(0);
          setDetailLinkIdx(0);
          setDetailEditField(null);
          setDetailEditValue("");
          setOverlay("detail");
          return;
        }
        case "ai":
          openAiDecompose();
          return;
        case "triage":
          void triggerDailyTriage(false);
          return;
        case "conf":
          setConfQuery("");
          setConfSubFilter("");
          setConfRankFilter("");
          setConfIndex(0);
          setConfSearchFocused(false);
          setOverlay("conf_browser");
          return;
        case "sync":
          setOverlay(null);
          void triggerSync();
          return;
        case "scope": {
          if (!rest) {
            setScopeIndex(0);
            setOverlay("scope");
            return;
          }
          const lower = rest.toLowerCase();
          if (lower === "all") {
            setScope({ kind: "all" });
            setGroupMode(preferredGlobalGroup);
            setFocusedCol(0);
            setFocusedRow(0);
            setOverlay(null);
            showToast("Scope: All");
            return;
          }
          const areaMatch = getAreaConfig(config, rest);
          if (areaMatch) {
            setScope({ kind: "area", areaKey: areaMatch.key, label: areaMatch.label });
            setGroupMode("status");
            setActiveView("board");
            setFocusedCol(0);
            setFocusedRow(0);
            setOverlay(null);
            showToast(`Scope: ${areaMatch.label}`);
            return;
          }
          const proj = resolveProjectRef(db, rest) ?? resolveNodeRef(db, rest);
          if (proj) {
            const label = proj.slug ? `@${proj.slug}` : proj.title;
            setScope({ kind: "node", nodeId: proj.id, label, areaKey: proj.area_key });
            setGroupMode("status");
            setActiveView("board");
            setFocusedCol(0);
            setFocusedRow(0);
            setOverlay(null);
            showToast(`Scope: ${label}`);
            return;
          }
          showToast(`Unknown scope: ${rest}`, "error");
          return;
        }
        case "jump":
          setFuzzyQuery("");
          setFuzzyIndex(0);
          setOverlay("fuzzy");
          return;
        case "group": {
          const nextMode: BoardGroupMode = groupMode === "area" ? "status" : "area";
          setGroupMode(nextMode);
          if (scope.kind === "all") setPreferredGlobalGroup(nextMode);
          setFocusedCol(0);
          setFocusedRow(0);
          setOverlay(null);
          showToast(`Grouped by ${nextMode === "area" ? "Area" : "Status"}`);
          return;
        }
        case "toggle-done":
          setShowDoneInArea((prev) => {
            showToast(!prev ? "Showing Done cards" : "Hiding Done cards");
            return !prev;
          });
          setOverlay(null);
          return;
        case "toggle-deferred":
          setShowDeferred((prev) => {
            showToast(!prev ? "Showing deferred tasks" : "Hiding deferred tasks");
            return !prev;
          });
          setOverlay(null);
          return;
        case "archive-done": {
          const archived = archiveDoneTasks(db, {
            areaKey: scope.kind === "area" ? scope.areaKey : undefined,
            scopeNodeId: scope.kind === "node" ? scope.nodeId : undefined,
          });
          bump();
          setOverlay(null);
          showToast(
            archived.archivedCount > 0
              ? `Archived ${archived.archivedCount} Done task(s)`
              : "No Done tasks to archive",
          );
          return;
        }
        case "undo": {
          const undone = undoLastActivity(db);
          bump();
          setOverlay(null);
          showToast(undone ? undone.message : "Nothing to undo");
          return;
        }
        case "quit":
          setOverlay(null);
          onQuit();
      }
    },
    [
      activeView,
      applyCaptureSubmit,
      applyConfigMutation,
      archiveNodeWithToast,
      builtinCommands,
      bump,
      config,
      db,
      filteredCommands,
      focusedCard,
      groupMode,
      onQuit,
      openAiDecompose,
      openConfigOverlay,
      openInlineEditForNode,
      preferredGlobalGroup,
      safePaletteIndex,
      scope,
      selectedInboxDraft,
      selectedTreeRow,
      showToast,
      treeCreateMeta,
      triggerDailyTriage,
      triggerSync,
    ],
  );

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      onQuit();
      return;
    }

    if (editingDraft) return;
    const ch = getPlainChar(key);

    // 1. Overlays own keyboard input.
    if (overlay === "command_palette") {
      if (key.name === "escape") {
        setOverlay(null);
        setPaletteQuery("");
        return;
      }
      if (key.name === "down" || (key.ctrl && key.name === "n")) {
        setPaletteIndex(clampSelection(safePaletteIndex + 1, filteredCommands.length));
        return;
      }
      if (key.name === "up" || (key.ctrl && key.name === "p")) {
        setPaletteIndex(clampSelection(safePaletteIndex - 1, filteredCommands.length));
        return;
      }
      if (key.name === "tab") {
        const chosen = filteredCommands[safePaletteIndex];
        if (chosen) {
          setPaletteQuery(chosen.acceptsArgs ? `${chosen.name} ` : chosen.name);
          setPaletteIndex(0);
        }
      }
      return;
    }

    if (overlay === "config") {
      if (configEditing) {
        if (key.name === "escape") {
          setConfigEditing(false);
          setConfigEditValue("");
        }
        return;
      }
      if (key.name === "escape") {
        setOverlay(null);
        return;
      }
      if (key.name === "tab") {
        const idx = CONFIG_TABS.indexOf(configTab);
        const step = key.shift ? -1 : 1;
        const nextTab = CONFIG_TABS[(idx + step + CONFIG_TABS.length) % CONFIG_TABS.length];
        if (nextTab) {
          setConfigTab(nextTab);
          setConfigIndex(0);
        }
        return;
      }
      if (isNavLeft(key, keymap)) {
        const idx = CONFIG_TABS.indexOf(configTab);
        const nextTab = CONFIG_TABS[(idx - 1 + CONFIG_TABS.length) % CONFIG_TABS.length];
        if (nextTab) {
          setConfigTab(nextTab);
          setConfigIndex(0);
        }
        return;
      }
      if (isNavRight(key, keymap)) {
        const idx = CONFIG_TABS.indexOf(configTab);
        const nextTab = CONFIG_TABS[(idx + 1) % CONFIG_TABS.length];
        if (nextTab) {
          setConfigTab(nextTab);
          setConfigIndex(0);
        }
        return;
      }
      if (isNavDown(key, keymap)) {
        setConfigIndex(clampSelection(safeConfigIndex + 1, configRows.length));
        return;
      }
      if (isNavUp(key, keymap)) {
        setConfigIndex(clampSelection(safeConfigIndex - 1, configRows.length));
        return;
      }
      if (configTab === "keybindings" && isShiftedLetter(key, "r", "R")) {
        resetKeybindingsConfig();
        return;
      }
      if (key.name === "return" || key.name === "enter" || key.name === "space") {
        const row = configRows[safeConfigIndex];
        if (!row) return;
        if (row.kind === "toggle") {
          const nextVal = row.rawValue === "true" ? "false" : "true";
          applyConfigMutation(row.path, nextVal);
          return;
        }
        if (row.kind === "cycle" && row.options && row.options.length > 0) {
          const cur = row.options.indexOf(row.rawValue);
          const nextVal = row.options[(cur + 1) % row.options.length] ?? row.options[0] ?? "";
          applyConfigMutation(row.path, nextVal);
          return;
        }
        setConfigEditValue(row.rawValue);
        setConfigEditing(true);
      }
      return;
    }

    if (overlay === "ai_decompose") {
      if (decomposePhase === "input" && key.ctrl && key.name === "r") {
        setAsking((v) => !v);
        return;
      }
      if (decomposePhase === "answer") {
        if (key.name === "escape") setDecomposePhase("input");
        return;
      }
      if (
        key.ctrl &&
        key.name === "s" &&
        (decomposePhase === "input" || decomposePhase === "error")
      ) {
        if (!decomposeText.trim()) {
          showToast("Enter material to save", "error");
          return;
        }
        createInboxDraft(db, {
          source: "manual",
          area_key: scope.kind === "all" ? null : scope.areaKey,
          route_used: "private",
          parse_state: "unparsed",
          raw_text: decomposeText,
        });
        setOverlay(null);
        bump();
        showToast("Saved locally · 4:Inbox · p:parse");
        return;
      }
      if (key.name === "escape") {
        if (decomposePhase === "loading") {
          decomposeAbortRef.current?.abort();
          decomposeAbortRef.current = null;
          setDecomposePhase("input");
          showToast("Cancelled AI decompose");
          return;
        }
        if (decomposePhase === "preview" || decomposePhase === "error") {
          setDecomposePhase("input");
          return;
        }
        setOverlay(null);
        return;
      }
      if (key.name === "tab" && (decomposePhase === "input" || decomposePhase === "error")) {
        setDecomposeRouteMode((prev) => {
          const next = prev === "local" ? "cloud" : "local";
          showToast(`AI route → ${next.toUpperCase()}`);
          return next;
        });
        return;
      }
      if (decomposePhase === "error" && (key.name === "return" || key.name === "enter")) {
        void triggerAiDecompose(decomposeText);
        return;
      }
      if (decomposePhase === "preview") {
        if (ch === "v" && decomposeDraft) {
          setEditingDraft({ draft: decomposeDraft });
          return;
        }
        if (key.name === "return" || key.name === "enter" || ch === "y") {
          applyDecomposeToBoard();
          return;
        }
        if ((key.ctrl && key.name === "i") || ch === "s") {
          saveDecomposeToInbox();
        }
      }
      return;
    }

    if (overlay === "triage") {
      if (key.name === "escape") {
        triageAbortRef.current?.abort();
        triageAbortRef.current = null;
        setOverlay(null);
        return;
      }
      if (ch === "r") {
        void triggerDailyTriage(true);
        return;
      }
      if (triagePhase === "ready" && triageData) {
        const len = triageData.top_focus.length;
        const safeIdx = clampSelection(triageSelectedIndex, len);
        if (isNavDown(key, keymap)) {
          setTriageSelectedIndex(clampSelection(safeIdx + 1, len));
          return;
        }
        if (isNavUp(key, keymap)) {
          setTriageSelectedIndex(clampSelection(safeIdx - 1, len));
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          const item = triageData.top_focus[safeIdx];
          if (item) {
            jumpFromTriageToTask(item.seq_id);
          }
        }
      }
      return;
    }

    if (overlay === "help") {
      if (key.name === "escape" || key.name === "f1" || matchesKeySpec(key, keymap.quit)) {
        setOverlay(null);
      }
      return;
    }

    if (overlay === "project_bind") {
      if (key.name === "escape") {
        setOverlay(null);
        setProjectBindState(null);
        return;
      }
      if (isNavDown(key, keymap)) {
        setProjectBindIndex(clampSelection(safeProjectBindIndex + 1, projectBindOptions.length));
        return;
      }
      if (isNavUp(key, keymap)) {
        setProjectBindIndex(clampSelection(safeProjectBindIndex - 1, projectBindOptions.length));
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        applyProjectBindConfirm();
      }
      return;
    }

    if (overlay === "conf_browser") {
      if (key.name === "escape") {
        if (confSearchFocused) {
          setConfSearchFocused(false);
        } else {
          setOverlay(null);
        }
        return;
      }
      if (key.name === "down") {
        setConfIndex(clampSelection(safeConfIndex + 1, confBrowserResults.length));
        return;
      }
      if (key.name === "up") {
        setConfIndex(clampSelection(safeConfIndex - 1, confBrowserResults.length));
        return;
      }
      if (key.name === "tab") {
        const curIdx = availableSubs.indexOf(confSubFilter);
        const nextSub = availableSubs[(curIdx + 1) % availableSubs.length] ?? "";
        setConfSubFilter(nextSub);
        setConfIndex(0);
        return;
      }
      if (key.ctrl && key.name === "r") {
        const curIdx = RANK_FILTERS.indexOf(confRankFilter);
        const nextRank = RANK_FILTERS[(curIdx + 1) % RANK_FILTERS.length] ?? "";
        setConfRankFilter(nextRank);
        setConfIndex(0);
        return;
      }
      if (confSearchFocused) {
        return;
      }
      if (ch === "/") {
        setConfSearchFocused(true);
        return;
      }
      if (isNavDown(key, keymap)) {
        setConfIndex(clampSelection(safeConfIndex + 1, confBrowserResults.length));
        return;
      }
      if (isNavUp(key, keymap)) {
        setConfIndex(clampSelection(safeConfIndex - 1, confBrowserResults.length));
        return;
      }
      const selected = confBrowserResults[safeConfIndex];
      if (!selected) return;
      if (ch === "w") {
        if (watchedKeys.has(selected.conf_key)) {
          unwatchConference(db, selected.conf_key);
          showToast(`Unwatched ${selected.conf_key}`);
        } else {
          watchConference(db, selected.conf_key);
          showToast(`Watching ${selected.conf_key}`);
        }
        bump();
        return;
      }
      if (ch === "b") {
        setProjectBindState({ kind: "bind", catalog: selected });
        setProjectBindIndex(0);
        setOverlay("project_bind");
        return;
      }
      if (ch === "o") {
        if (!selected.link) {
          showToast("No URL for this conference", "error");
          return;
        }
        const opened = openExternalTarget(selected.link);
        showToast(
          opened.ok ? `Opened ${selected.conf_key}` : `Open failed: ${opened.error ?? "error"}`,
          opened.ok ? "info" : "error",
        );
      }
      return;
    }

    if (overlay === "scope") {
      if (key.name === "escape") {
        setOverlay(null);
        return;
      }
      if (isNavDown(key, keymap)) {
        setScopeIndex((idx) => clampSelection(idx + 1, scopeOptions.length));
        return;
      }
      if (isNavUp(key, keymap)) {
        setScopeIndex((idx) => clampSelection(idx - 1, scopeOptions.length));
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        applyScopeSelection();
      }
      return;
    }

    if (overlay === "fuzzy") {
      if (key.name === "escape") {
        setOverlay(null);
        setFuzzyQuery("");
        return;
      }
      if (key.name === "down") {
        setFuzzyIndex((idx) => clampSelection(idx + 1, fuzzyResults.length));
        return;
      }
      if (key.name === "up") {
        setFuzzyIndex((idx) => clampSelection(idx - 1, fuzzyResults.length));
      }
      return;
    }

    if (overlay === "detail") {
      if (detailSplitState.phase === "loading") {
        if (key.name === "escape") {
          splitAbortRef.current?.abort();
          splitAbortRef.current = null;
          setDetailSplitState({ phase: "idle" });
          showToast("Cancelled AI checklist split");
        }
        return;
      }
      if (detailSplitState.phase === "error") {
        if (key.name === "escape") {
          setDetailSplitState({ phase: "idle" });
        }
        return;
      }
      if (detailSplitState.phase === "preview") {
        if (key.name === "escape" || ch === "n") {
          setDetailSplitState({ phase: "idle" });
          return;
        }
        if ((key.name === "return" || key.name === "enter" || ch === "y") && detailData) {
          db.transaction(() => {
            const finish = beginDraftBatch(db, null, detailData.node.id);
            for (const itemTitle of detailSplitState.items) {
              const trimmed = itemTitle.trim();
              if (trimmed) addChecklistItem(db, detailData.node.id, trimmed);
            }
            finish();
          })();
          const count = detailSplitState.items.length;
          setDetailSplitState({ phase: "idle" });
          bump();
          showToast(`Appended ${count} checklist item(s)`);
        }
        return;
      }
      if (detailEditField !== null) {
        if (key.name === "escape") {
          setDetailEditField(null);
          setDetailEditValue("");
        }
        return;
      }

      if (key.name === "escape") {
        setDetailSplitState({ phase: "idle" });
        setOverlay(null);
        setDetailNodeId(null);
        return;
      }
      if (!detailData) return;

      if (isShiftedLetter(key, "c", "C")) {
        void triggerDetailChecklistSplit(detailData.node.id);
        return;
      }

      const checklistCount = detailData.checklists.length;
      const safeCheckIdx = clampSelection(detailChecklistIdx, checklistCount);
      const selectedCheck = detailData.checklists[safeCheckIdx];

      if (isNavDown(key, keymap)) {
        setDetailChecklistIdx(clampSelection(safeCheckIdx + 1, checklistCount));
        return;
      }
      if (isNavUp(key, keymap)) {
        setDetailChecklistIdx(clampSelection(safeCheckIdx - 1, checklistCount));
        return;
      }
      if (key.name === "space" && selectedCheck) {
        toggleChecklistItem(db, selectedCheck.id);
        bump();
        return;
      }
      if (ch === "x" && selectedCheck) {
        deleteChecklistItem(db, selectedCheck.id);
        setDetailChecklistIdx(Math.max(0, safeCheckIdx - 1));
        bump();
        showToast("Deleted checklist item");
        return;
      }
      if (ch === "c") {
        setDetailEditField("checklist");
        setDetailEditValue("");
        return;
      }
      if (isShiftedLetter(key, "l", "L")) {
        setDetailEditField("link");
        setDetailEditValue("");
        return;
      }
      if (matchesKeySpec(key, keymap.edit)) {
        setDetailEditField("title");
        setDetailEditValue(detailData.node.title);
        return;
      }
      if (ch === "n") {
        setDetailEditField("notes");
        setDetailEditValue(detailData.node.notes);
        return;
      }
      if (ch === "b") {
        setDetailEditField("blocker");
        setDetailEditValue(detailData.node.blocker_note ?? "");
        return;
      }
      if (isShiftedLetter(key, "t", "T")) {
        setDetailEditField("scheduled");
        setDetailEditValue("");
        return;
      }
      if (ch === "t") {
        setDetailEditField("due");
        setDetailEditValue("");
        return;
      }
      if (ch === "f") {
        setDetailEditField("defer");
        setDetailEditValue("");
        return;
      }
      if (ch === "r") {
        setDetailEditField("ref");
        setDetailEditValue(detailData.node.external_ref ?? "");
        return;
      }
      if (matchesKeySpec(key, keymap.delete)) {
        const archived = detailData.node;
        setDetailSplitState({ phase: "idle" });
        setOverlay(null);
        setDetailNodeId(null);
        archiveNodeWithToast(archived);
        return;
      }
      if (key.name === "tab" && detailData.node.links.length > 0) {
        setDetailLinkIdx((idx) => (idx + 1) % detailData.node.links.length);
        return;
      }
      if (ch === "o") {
        const link =
          detailData.node.links[clampSelection(detailLinkIdx, detailData.node.links.length)];
        if (!link) {
          showToast("No links on this card", "error");
          return;
        }
        const opened = openExternalTarget(link.target);
        showToast(
          opened.ok ? `Opened ${link.label}` : `Open failed: ${opened.error ?? "unknown error"}`,
          opened.ok ? "info" : "error",
        );
        return;
      }
      if (ch === "s") {
        const nextStatus = getNextCycleStatus(detailData.node.status);
        moveNodeStatus(db, detailData.node.id, nextStatus);
        bump();
        showToast(`Status -> ${nextStatus}`);
        return;
      }
      if (ch === "p") {
        const idx = PRIORITY_CYCLE.indexOf(detailData.node.priority);
        const nextPrio = PRIORITY_CYCLE[(idx + 1) % PRIORITY_CYCLE.length] ?? "med";
        updateNode(db, detailData.node.id, { priority: nextPrio });
        bump();
        showToast(`Priority -> ${nextPrio}`);
      }
      return;
    }

    // 2. Active inline inputs own typing keys.
    if (captureOpen) {
      if (key.name === "escape") {
        closeCapture();
      }
      return;
    }
    if (treeCreateOpen) {
      if (key.name === "escape") {
        setTreeCreateOpen(false);
        setTreeCreateText("");
      }
      return;
    }
    if (inboxEditAreaOpen) {
      if (key.name === "escape") {
        setInboxEditAreaOpen(false);
        setInboxEditAreaText("");
      }
      return;
    }
    if (editTitleOpen) {
      if (key.name === "escape") {
        setEditTitleNodeId(null);
        setEditTitleValue("");
        setEditTitleSeqLabel("");
      }
      return;
    }

    // 3. Global hotkeys.
    if (
      matchesKeySpec(key, keymap.command_palette) ||
      matchesKeySpec(key, keymap.command_palette_alt)
    ) {
      openCommandPalette();
      return;
    }
    if (key.name === "f1") {
      setOverlay("help");
      return;
    }
    if (matchesKeySpec(key, keymap.quit)) {
      onQuit();
      return;
    }
    if (matchesKeySpec(key, keymap.ai_decompose)) {
      openAiDecompose();
      return;
    }
    if (matchesKeySpec(key, keymap.view_board)) {
      setActiveView("board");
      return;
    }
    if (matchesKeySpec(key, keymap.view_tree)) {
      setActiveView("tree");
      return;
    }
    if (matchesKeySpec(key, keymap.view_radar)) {
      setActiveView("radar");
      return;
    }
    if (matchesKeySpec(key, keymap.view_inbox)) {
      setActiveView("inbox");
      return;
    }
    if (matchesKeySpec(key, keymap.search) || (key.ctrl && key.name === "p")) {
      setFuzzyQuery("");
      setFuzzyIndex(0);
      setOverlay("fuzzy");
      return;
    }

    // 4. View-specific hotkeys: Tree
    if (activeView === "tree") {
      if (isNavDown(key, keymap)) {
        setTreeSelectedIndex(clampSelection(safeTreeIndex + 1, treeRows.length));
        return;
      }
      if (isNavUp(key, keymap)) {
        setTreeSelectedIndex(clampSelection(safeTreeIndex - 1, treeRows.length));
        return;
      }
      if (isNavLeft(key, keymap)) {
        const action = getTreeLeftAction(treeRows, safeTreeIndex);
        if (!action) return;
        if (action.action === "collapse") {
          setTreeCollapsedIds((prev) => new Set([...prev, action.id]));
        } else if (action.action === "focus") {
          setTreeSelectedIndex(action.index);
        }
        return;
      }
      if (isNavRight(key, keymap)) {
        const action = getTreeRightAction(treeRows, safeTreeIndex);
        if (!action) return;
        if (action.action === "expand") {
          setTreeCollapsedIds((prev) => {
            const next = new Set(prev);
            next.delete(action.id);
            return next;
          });
        } else if (action.action === "focus") {
          setTreeSelectedIndex(action.index);
        }
        return;
      }
      if (ch === "n" && treeCreateMeta) {
        setTreeCreateText("");
        setTreeCreateOpen(true);
        return;
      }
      if (matchesKeySpec(key, keymap.add) && selectedTreeRow) {
        const item = selectedTreeRow.item;
        const parentId =
          item.kind === "project" || item.kind === "stage"
            ? (item.node?.id ?? null)
            : item.kind === "task"
              ? (item.node?.parent_id ?? null)
              : null;
        setCaptureOverrideArea(item.areaKey);
        setCaptureOverrideParentId(parentId);
        setCaptureText("");
        setCaptureOpen(true);
        return;
      }
      if (matchesKeySpec(key, keymap.edit) && selectedTreeRow) {
        if (selectedTreeRow.item.node) {
          openInlineEditForNode(selectedTreeRow.item.node);
        } else {
          showToast("Areas are edited in config", "error");
        }
        return;
      }
      if (matchesKeySpec(key, keymap.delete) && selectedTreeRow) {
        if (selectedTreeRow.item.node) {
          archiveNodeWithToast(selectedTreeRow.item.node);
        } else {
          showToast("Areas cannot be archived", "error");
        }
        return;
      }
      if (
        matchesKeySpec(key, keymap.step_status) &&
        selectedTreeRow?.item.kind === "task" &&
        selectedTreeRow.item.node
      ) {
        const taskNode = selectedTreeRow.item.node;
        const nextStatus = getNextCycleStatus(taskNode.status);
        moveNodeStatus(db, taskNode.id, nextStatus);
        bump();
        showToast(`#${taskNode.seq_id} -> ${nextStatus}`);
        return;
      }
      if (ch === "o" && selectedTreeRow?.item.node) {
        const firstLink = selectedTreeRow.item.node.links[0];
        if (!firstLink) {
          showToast("No links on this node", "error");
          return;
        }
        const opened = openExternalTarget(firstLink.target);
        showToast(
          opened.ok ? `Opened ${firstLink.label}` : `Open failed: ${opened.error ?? "error"}`,
          opened.ok ? "info" : "error",
        );
        return;
      }
      if ((key.name === "return" || key.name === "enter") && selectedTreeRow) {
        const item = selectedTreeRow.item;
        if (item.kind === "task" && item.node) {
          setDetailNodeId(item.node.id);
          setDetailChecklistIdx(0);
          setDetailLinkIdx(0);
          setDetailEditField(null);
          setDetailEditValue("");
          setOverlay("detail");
        } else if (item.kind === "area") {
          setScope({ kind: "area", areaKey: item.areaKey, label: item.label });
          setGroupMode("status");
          setActiveView("board");
          setFocusedCol(0);
          setFocusedRow(0);
          showToast(`Scope: ${item.label}`);
        } else if (item.node) {
          setScope({
            kind: "node",
            nodeId: item.node.id,
            label: item.node.slug ? `@${item.node.slug}` : item.node.title,
            areaKey: item.areaKey,
          });
          setGroupMode("status");
          setActiveView("board");
          setFocusedCol(0);
          setFocusedRow(0);
          showToast(`Scope: ${item.node.slug ? `@${item.node.slug}` : item.node.title}`);
        }
        return;
      }
      if (matchesKeySpec(key, keymap.undo)) {
        const undone = undoLastActivity(db);
        bump();
        showToast(undone ? undone.message : "Nothing to undo");
      }
      return;
    }

    // 5. View-specific hotkeys: Radar
    if (activeView === "radar") {
      if (key.name === "tab") {
        const idx = RADAR_SECTIONS.indexOf(radarSection);
        const step = key.shift ? -1 : 1;
        const nextIdx = (idx + step + RADAR_SECTIONS.length) % RADAR_SECTIONS.length;
        const nextSection = RADAR_SECTIONS[nextIdx] ?? "milestones";
        setRadarSection(nextSection);
        return;
      }
      if (isNavDown(key, keymap)) {
        const len =
          radarSection === "milestones"
            ? radarData.milestones.length
            : radarSection === "watched"
              ? radarData.watched.length
              : radarData.agenda.length;
        setRadarIndices((prev) => ({
          ...prev,
          [radarSection]: clampSelection(safeRadarIndices[radarSection] + 1, len),
        }));
        return;
      }
      if (isNavUp(key, keymap)) {
        const len =
          radarSection === "milestones"
            ? radarData.milestones.length
            : radarSection === "watched"
              ? radarData.watched.length
              : radarData.agenda.length;
        setRadarIndices((prev) => ({
          ...prev,
          [radarSection]: clampSelection(safeRadarIndices[radarSection] - 1, len),
        }));
        return;
      }
      if (ch === "c") {
        setConfQuery("");
        setConfSubFilter("");
        setConfRankFilter("");
        setConfIndex(0);
        setConfSearchFocused(false);
        setOverlay("conf_browser");
        return;
      }
      if (ch === "s") {
        void triggerSync();
        return;
      }
      if (ch === "t") {
        void triggerDailyTriage(false);
        return;
      }
      if (matchesKeySpec(key, keymap.undo)) {
        const undone = undoLastActivity(db);
        bump();
        showToast(undone ? undone.message : "Nothing to undo");
        return;
      }
      if (radarSection === "milestones") {
        const row = radarData.milestones[safeRadarIndices.milestones];
        if (!row) return;
        if (isShiftedLetter(key, "l", "L")) {
          const updated = updateMilestone(db, row.primaryMilestoneId, { locked: !row.locked });
          bump();
          showToast(
            `${row.title} (${row.primaryPhaseLabel}): ${updated.locked ? "locked" : "unlocked"}`,
          );
          return;
        }
        if (isShiftedLetter(key, "r", "R") && row.project_id) {
          const proj = getNodeById(db, row.project_id);
          if (proj) {
            setProjectBindState({ kind: "retarget-conf", project: proj });
            setProjectBindIndex(0);
            setOverlay("project_bind");
          }
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          if (row.project_id) {
            setScope({
              kind: "node",
              nodeId: row.project_id,
              label: row.project_slug ? `@${row.project_slug}` : (row.project_title ?? row.title),
              areaKey: row.area_key,
            });
          } else {
            setScope({
              kind: "area",
              areaKey: row.area_key,
              label: areaLabel(config, row.area_key),
            });
          }
          setGroupMode("status");
          setActiveView("board");
          setFocusedCol(0);
          setFocusedRow(0);
          showToast(`Scope: ${row.title}`);
        }
        return;
      }
      if (radarSection === "watched") {
        const item = radarData.watched[safeRadarIndices.watched];
        if (!item) return;
        if (ch === "w") {
          unwatchConference(db, item.watch.conf_key);
          bump();
          showToast(`Unwatched ${item.watch.conf_key}`);
          return;
        }
        if (ch === "x") {
          const count = acknowledgeConferenceChanges(db, { confKey: item.watch.conf_key });
          bump();
          showToast(
            count > 0
              ? `Acknowledged ${count} change(s) for ${item.watch.conf_key}`
              : `No unread changes for ${item.watch.conf_key}`,
          );
          return;
        }
        if (ch === "b" && item.catalog) {
          setProjectBindState({ kind: "bind", catalog: item.catalog });
          setProjectBindIndex(0);
          setOverlay("project_bind");
          return;
        }
        if (isShiftedLetter(key, "r", "R") && item.catalog) {
          setProjectBindState({ kind: "retarget-project", catalog: item.catalog });
          setProjectBindIndex(0);
          setOverlay("project_bind");
          return;
        }
        if (ch === "o") {
          const url = item.catalog?.link;
          if (!url) {
            showToast("No URL for this conference", "error");
            return;
          }
          const opened = openExternalTarget(url);
          showToast(
            opened.ok ? `Opened ${item.watch.conf_key}` : `Open failed: ${opened.error ?? "error"}`,
            opened.ok ? "info" : "error",
          );
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          setConfQuery(item.watch.conf_key);
          setConfSubFilter("");
          setConfRankFilter("");
          setConfIndex(0);
          setConfSearchFocused(false);
          setOverlay("conf_browser");
        }
        return;
      }
      if (radarSection === "agenda") {
        const entry = radarData.agenda[safeRadarIndices.agenda];
        if (!entry) return;
        if (key.name === "return" || key.name === "enter") {
          setDetailNodeId(entry.task.id);
          setDetailChecklistIdx(0);
          setDetailLinkIdx(0);
          setDetailEditField(null);
          setDetailEditValue("");
          setOverlay("detail");
        }
      }
      return;
    }

    // 6. View-specific hotkeys: Inbox
    if (activeView === "inbox") {
      if (key.name === "escape" && inboxParsingId) {
        inboxParseAbortRef.current?.abort();
        inboxParseAbortRef.current = null;
        setInboxParsingId(null);
        showToast("Cancelled draft parsing");
        return;
      }
      if (isNavDown(key, keymap)) {
        setInboxSelectedIndex(clampSelection(safeInboxIndex + 1, inboxDrafts.length));
        return;
      }
      if (isNavUp(key, keymap)) {
        setInboxSelectedIndex(clampSelection(safeInboxIndex - 1, inboxDrafts.length));
        return;
      }
      if (key.name === "tab") {
        setInboxNarrowPane((p) => (p === "list" ? "preview" : "list"));
        return;
      }
      if (ch === "r") {
        if (width < 110 && inboxNarrowPane === "list") {
          setInboxNarrowPane("preview");
          setInboxShowRaw(true);
        } else {
          setInboxShowRaw((prev) => !prev);
        }
        return;
      }
      if (matchesKeySpec(key, keymap.undo)) {
        const undone = undoLastActivity(db);
        bump();
        showToast(undone ? undone.message : "Nothing to undo");
        return;
      }
      if (!selectedInboxDraft) return;
      if (ch === "v") {
        const proposalType = selectedInboxDraft.parsed_payload.proposal_type;
        if (proposalType === "update_task" || proposalType === "write_plan") return;
        const parsed = DecomposeDraftSchema.safeParse(selectedInboxDraft.parsed_payload);
        if (parsed.success && selectedInboxDraft.parse_state === "parsed") {
          setInboxNarrowPane("preview");
          setInboxShowRaw(false);
          setEditingDraft({ draft: parsed.data, source: selectedInboxDraft });
        }
        return;
      }
      if (
        width < 110 &&
        inboxNarrowPane === "list" &&
        (key.name === "return" || key.name === "enter")
      ) {
        setInboxShowRaw(false);
        setInboxNarrowPane("preview");
        return;
      }
      if (ch === "R") {
        if (inboxConflict?.draftId === selectedInboxDraft.id && inboxConflict.kind === "project") {
          const msg = "Project conflict: re-pick target or resubmit draft.";
          showToast(msg, "error");
          return;
        }
        const live = captureDraftTargetRevisions(selectedInboxDraft);
        inboxBaselinesRef.current.set(selectedInboxDraft.id, {
          revisions: live.revisions,
          refs: inboxBaselinesRef.current.get(selectedInboxDraft.id)?.refs ?? live.refs,
        });
        inboxReviewedRef.current.set(selectedInboxDraft.id, live.revisions);
        const details = formatCurrentTargetsSummary(live.revisions);
        const msg = "Refreshed — check Current vs proposal below, then press y:";
        setInboxConflict({
          draftId: selectedInboxDraft.id,
          message: msg,
          details,
          refreshed: true,
          kind: "card",
        });
        bump();
        showToast("Latest card loaded — press y to apply after review.");
        return;
      }
      if (ch === "y" || ch === "Y" || key.name === "return" || key.name === "enter") {
        if (selectedInboxDraft.parse_state !== "parsed") {
          showToast("Draft not parsed yet — press p to parse with AI first", "error");
          return;
        }
        try {
          const previewBaseline =
            inboxBaselinesRef.current.get(selectedInboxDraft.id) ??
            captureDraftTargetRevisions(selectedInboxDraft);
          const reviewedBaseline = inboxReviewedRef.current.get(selectedInboxDraft.id);
          const applied = acceptInboxDraft(db, selectedInboxDraft.id, config, {
            expectedDraft: selectedInboxDraft,
            expectedTargetRevisions: previewBaseline.revisions,
            expectedRefs: previewBaseline.refs,
            ...(reviewedBaseline ? { reviewedTargetRevisions: reviewedBaseline } : {}),
          });
          inboxBaselinesRef.current.delete(selectedInboxDraft.id);
          inboxReviewedRef.current.delete(selectedInboxDraft.id);
          setInboxConflict(null);
          setInboxNarrowPane("list");
          bump();
          showToast(
            `Accepted: ${applied.tasks.length} task(s), ${applied.milestones.length} milestone(s), ${applied.checklistCount} step(s)`,
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (error instanceof PlanConflictError) {
            if (error.kind === "project") {
              const pMsg = `Project conflict #${error.targetSeqId}: re-pick or resubmit draft.`;
              setInboxConflict({
                draftId: selectedInboxDraft.id,
                message: pMsg,
                details: [`Current: "${error.currentTitle}" [${error.currentAreaKey}]`],
                refreshed: false,
                kind: "project",
              });
              showToast(pMsg, "error");
            } else {
              const cMsg = `Conflict #${error.targetSeqId}: press R to load latest & review, then y.`;
              const detail = getNodeDetail(db, error.targetId);
              const steps = detail?.checklists.length ?? 0;
              setInboxConflict({
                draftId: selectedInboxDraft.id,
                message: cMsg,
                details: [
                  `Current #${error.targetSeqId}: "${error.currentTitle}" [${error.currentStatus}]${steps > 0 ? ` · ${steps} step(s)` : ""}`,
                ],
                refreshed: false,
                kind: "card",
              });
              showToast(cMsg, "error");
            }
          } else {
            showToast(msg, "error");
          }
        }
        return;
      }
      if (matchesKeySpec(key, keymap.delete)) {
        try {
          discardInboxDraft(db, selectedInboxDraft.id);
          bump();
          showToast("Discarded draft");
        } catch (error) {
          showToast(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      if (matchesKeySpec(key, keymap.edit)) {
        setInboxEditAreaText("");
        setInboxEditAreaOpen(true);
        return;
      }
      if (ch === "p") {
        void triggerInboxParse(selectedInboxDraft.id);
      }
      return;
    }

    // 7. Board hotkeys.
    if (activeView !== "board") {
      return;
    }

    if (matchesKeySpec(key, keymap.move_left) || matchesKeySpec(key, keymap.move_right)) {
      if (!focusedCard) return;
      const dir: -1 | 1 = matchesKeySpec(key, keymap.move_left) ? -1 : 1;

      if (groupMode === "status") {
        const nextStatus = getAdjacentStatus(focusedCard.status, dir);
        if (nextStatus === focusedCard.status) return;
        const result = moveNodeStatus(db, focusedCard.id, nextStatus);
        const pos = locateTaskOnBoard(focusedCard.id, {
          groupMode,
          scope,
          showDone: showDoneInArea,
          showDeferred,
        });
        if (pos) {
          setFocusedCol(pos.col);
          setFocusedRow(pos.row);
        }
        bump();
        showToast(
          result.spawnedNode
            ? `#${focusedCard.seq_id} -> ${nextStatus} (spawned #${result.spawnedNode.seq_id})`
            : `#${focusedCard.seq_id} -> ${nextStatus}`,
        );
      } else {
        const nextCol = clampSelection(safeFocusedCol + dir, columns.length);
        const targetAreaKey = columns[nextCol]?.key;
        if (!targetAreaKey || targetAreaKey === focusedCard.area_key) return;
        let nextParentId = focusedCard.parent_id;
        if (nextParentId) {
          const parentNode = getNodeById(db, nextParentId);
          if (parentNode && parentNode.area_key !== targetAreaKey) {
            nextParentId = null;
          }
        }
        updateNode(db, focusedCard.id, {
          parent_id: nextParentId,
          area_key: targetAreaKey,
        });
        const pos = locateTaskOnBoard(focusedCard.id, {
          groupMode,
          scope,
          showDone: showDoneInArea,
          showDeferred,
        });
        if (pos) {
          setFocusedCol(pos.col);
          setFocusedRow(pos.row);
        }
        bump();
        showToast(`#${focusedCard.seq_id} -> ${areaLabel(config, targetAreaKey)}`);
      }
      return;
    }

    if (isNavLeft(key, keymap)) {
      const nextCol = clampSelection(safeFocusedCol - 1, columns.length);
      setFocusedCol(nextCol);
      setFocusedRow(clampSelection(safeFocusedRow, columns[nextCol]?.cards.length ?? 0));
      return;
    }
    if (isNavRight(key, keymap)) {
      const nextCol = clampSelection(safeFocusedCol + 1, columns.length);
      setFocusedCol(nextCol);
      setFocusedRow(clampSelection(safeFocusedRow, columns[nextCol]?.cards.length ?? 0));
      return;
    }
    if (isNavDown(key, keymap)) {
      setFocusedRow(clampSelection(safeFocusedRow + 1, focusedColumn?.cards.length ?? 0));
      return;
    }
    if (isNavUp(key, keymap)) {
      setFocusedRow(clampSelection(safeFocusedRow - 1, focusedColumn?.cards.length ?? 0));
      return;
    }
    if (matchesKeySpec(key, keymap.group_toggle)) {
      const nextMode: BoardGroupMode = groupMode === "area" ? "status" : "area";
      setGroupMode(nextMode);
      if (scope.kind === "all") {
        setPreferredGlobalGroup(nextMode);
      }
      setFocusedCol(0);
      setFocusedRow(0);
      showToast(`Grouped by ${nextMode === "area" ? "Area" : "Status"}`);
      return;
    }
    if (matchesKeySpec(key, keymap.step_status) && focusedCard) {
      const nextStatus = getNextCycleStatus(focusedCard.status);
      const result = moveNodeStatus(db, focusedCard.id, nextStatus);
      const pos = locateTaskOnBoard(focusedCard.id, {
        groupMode,
        scope,
        showDone: showDoneInArea,
        showDeferred,
      });
      if (pos) {
        setFocusedCol(pos.col);
        setFocusedRow(pos.row);
      }
      bump();
      showToast(
        result.spawnedNode
          ? `#${focusedCard.seq_id} -> ${nextStatus} (spawned #${result.spawnedNode.seq_id})`
          : `#${focusedCard.seq_id} -> ${nextStatus}`,
      );
      return;
    }
    if (matchesKeySpec(key, keymap.add)) {
      setCaptureOverrideArea(null);
      setCaptureOverrideParentId(null);
      setCaptureText("");
      setCaptureOpen(true);
      return;
    }
    if (matchesKeySpec(key, keymap.edit) && focusedCard) {
      openInlineEditForNode(focusedCard);
      return;
    }
    if (matchesKeySpec(key, keymap.delete) && focusedCard) {
      archiveNodeWithToast(focusedCard);
      return;
    }
    if ((key.name === "return" || key.name === "enter") && focusedCard) {
      setDetailNodeId(focusedCard.id);
      setDetailChecklistIdx(0);
      setDetailLinkIdx(0);
      setDetailEditField(null);
      setDetailEditValue("");
      setOverlay("detail");
      return;
    }
    if (matchesKeySpec(key, keymap.scope)) {
      setScopeIndex(0);
      setOverlay("scope");
      return;
    }
    if (isShiftedLetter(key, "d", "D")) {
      setShowDoneInArea((prev) => {
        showToast(!prev ? "Showing Done cards" : "Hiding Done cards");
        return !prev;
      });
      return;
    }
    if (isShiftedLetter(key, "v", "V")) {
      setShowDeferred((prev) => {
        showToast(!prev ? "Showing deferred tasks" : "Hiding deferred tasks");
        return !prev;
      });
      return;
    }
    if (isShiftedLetter(key, "a", "A")) {
      const archived = archiveDoneTasks(db, {
        areaKey: scope.kind === "area" ? scope.areaKey : undefined,
        scopeNodeId: scope.kind === "node" ? scope.nodeId : undefined,
      });
      bump();
      showToast(
        archived.archivedCount > 0
          ? `Archived ${archived.archivedCount} Done task(s)`
          : "No Done tasks to archive",
      );
      return;
    }
    if (matchesKeySpec(key, keymap.undo)) {
      const undone = undoLastActivity(db);
      bump();
      showToast(undone ? undone.message : "Nothing to undo");
    }
  });

  const navLabel = `${formatKeyLabel(keymap.nav_up)}/${formatKeyLabel(keymap.nav_left)}/${formatKeyLabel(keymap.nav_down)}/${formatKeyLabel(keymap.nav_right)}`;
  const vertLabel = `${formatKeyLabel(keymap.nav_up)}/${formatKeyLabel(keymap.nav_down)}`;
  const cmdLabel = formatKeyLabel(keymap.command_palette);
  const addLabel = formatKeyLabel(keymap.add);
  const editLabel = formatKeyLabel(keymap.edit);
  const delLabel = formatKeyLabel(keymap.delete);
  const undoLabel = formatKeyLabel(keymap.undo);
  const groupLabel = formatKeyLabel(keymap.group_toggle);
  const stepLabel = formatKeyLabel(keymap.step_status);

  const bottomHints =
    overlay === "command_palette"
      ? "Palette: Up/Down select · Tab complete · Enter run · Esc close"
      : overlay === "config"
        ? configEditing
          ? "Config edit: Enter save · empty clears optional · Esc cancel"
          : `Config: Tab switch · ${vertLabel} move · Enter toggle/edit · Esc close`
        : overlay === "ai_decompose"
          ? decomposePhase === "input"
            ? "AI Decompose: Enter submit · Tab local/cloud · Esc close"
            : decomposePhase === "loading"
              ? "AI Decompose: running... Esc cancel"
              : decomposePhase === "error"
                ? "AI Decompose: Enter retry · Tab switch route · Esc back"
                : "AI Decompose: Enter/y apply · Ctrl+I/s Inbox · Esc edit"
          : overlay === "triage"
            ? `Triage: ${vertLabel} select · Enter jump · r refresh · Esc close`
            : overlay === "detail"
              ? detailSplitState.phase === "preview"
                ? "AI Split: Enter/y append · Esc/n cancel"
                : `Detail: ${vertLabel}/Space check · ${editLabel} title · t due · T at · ${delLabel} archive · Esc close`
              : overlay === "scope"
                ? `Scope: ${vertLabel} move · Enter apply · Esc close`
                : overlay === "fuzzy"
                  ? "Jump: type filter · Up/Down move · Enter jump · Esc close"
                  : overlay === "conf_browser"
                    ? confSearchFocused
                      ? "Browser search: type query · Enter done · Esc cancel"
                      : `Browser: / search · ${vertLabel} move · Tab sub · w watch · b bind · Esc close`
                    : overlay === "project_bind"
                      ? `Select: ${vertLabel} move · Enter confirm · Esc close`
                      : captureOpen
                        ? "Capture: Enter save · Esc cancel · #kind @area/proj !prio due:"
                        : editTitleOpen
                          ? "Rename: Enter save · Esc cancel"
                          : treeCreateOpen
                            ? "New node: Enter create · Esc cancel"
                            : inboxEditAreaOpen
                              ? "Draft Area: Enter save · empty clears · Esc cancel"
                              : activeView === "board"
                                ? `${navLabel}:nav ${addLabel}:add ${editLabel}:edit ${delLabel}:del ${stepLabel}:step ${groupLabel}:group ${cmdLabel}:cmd`
                                : activeView === "tree"
                                  ? `${navLabel}:nav n:child ${addLabel}:add ${editLabel}:edit ${delLabel}:del Enter:open ${cmdLabel}:cmd`
                                  : activeView === "radar"
                                    ? `Tab:pane ${vertLabel}:nav c:conf s:sync t:triage ${cmdLabel}:cmd`
                                    : `${vertLabel}:nav y:accept p:parse ${editLabel}:area ${delLabel}:del ${undoLabel}:undo ${cmdLabel}:cmd`;

  const bindTitle =
    projectBindState?.kind === "bind"
      ? `Bind Project → ${projectBindState.catalog.conf_key} ${projectBindState.catalog.year}`
      : projectBindState?.kind === "retarget-project"
        ? `Retarget Project → ${projectBindState.catalog.conf_key} ${projectBindState.catalog.year}`
        : projectBindState?.kind === "retarget-conf"
          ? `Retarget ${projectBindState.project.slug ? `@${projectBindState.project.slug}` : projectBindState.project.title}`
          : "";

  const bindSubtitle =
    projectBindState?.kind === "bind"
      ? "Choose a project to bind to this conference."
      : projectBindState?.kind === "retarget-project"
        ? "Choose an already-bound project to retarget here."
        : "Choose the target conference edition.";

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={surfaces.rootBg}>
      <TopBar
        activeView={activeView}
        groupMode={groupMode}
        scopeLabel={scopeLabel}
        inboxPendingCount={inboxPendingCount}
        upcomingDeadline={upcomingDeadline}
        width={width}
        surfaces={surfaces}
      />

      {activeView === "board" ? (
        <BoardView
          columns={columns}
          agenda={radarData.agenda}
          showSummary={height >= 22 && boardCards.length > 0}
          addKeyLabel={formatKeyLabel(keymap.add)}
          aiDraftKeyLabel={formatKeyLabel(keymap.ai_decompose)}
          isFirstBoard={
            scope.kind === "all" &&
            groupMode === "area" &&
            boardCards.length === 0 &&
            inboxPendingCount === 0 &&
            columns.every((col) => col.deferredCount === 0)
          }
          focusedCol={safeFocusedCol}
          focusedRow={safeFocusedRow}
          groupMode={groupMode}
          layoutMode={layoutMode}
          width={width}
          config={config}
          surfaces={surfaces}
          captureOpen={captureOpen}
          captureText={captureText}
          captureTargetLabel={captureTargetLabel}
          onCaptureInput={setCaptureText}
          onCaptureSubmit={applyCaptureSubmit}
        />
      ) : activeView === "tree" ? (
        <TreeView
          rows={treeRows}
          selectedIndex={safeTreeIndex}
          width={width}
          config={config}
          surfaces={surfaces}
          createChildOpen={treeCreateOpen}
          createChildText={treeCreateText}
          createChildLabel={treeCreateMeta?.label ?? "Node"}
          onCreateChildInput={setTreeCreateText}
          onCreateChildSubmit={applyTreeCreateSubmit}
        />
      ) : activeView === "radar" ? (
        <RadarView
          data={radarData}
          activeSection={radarSection}
          indices={safeRadarIndices}
          width={width}
          config={config}
          surfaces={surfaces}
          syncing={syncing}
        />
      ) : (
        <InboxView
          db={db}
          drafts={inboxDrafts}
          selectedIndex={safeInboxIndex}
          width={width}
          config={config}
          surfaces={surfaces}
          showRaw={inboxShowRaw}
          narrowPane={inboxNarrowPane}
          parsingDraftId={inboxParsingId}
          conflictMessage={
            selectedInboxDraft && inboxConflict?.draftId === selectedInboxDraft.id
              ? inboxConflict.message
              : null
          }
          conflictDetails={
            selectedInboxDraft && inboxConflict?.draftId === selectedInboxDraft.id
              ? inboxConflict.details
              : undefined
          }
          conflictRefreshed={
            selectedInboxDraft && inboxConflict?.draftId === selectedInboxDraft.id
              ? inboxConflict.refreshed
              : false
          }
          editAreaOpen={inboxEditAreaOpen}
          editAreaText={inboxEditAreaText}
          onEditAreaInput={setInboxEditAreaText}
          onEditAreaSubmit={applyInboxAreaEditSubmit}
        />
      )}

      {/* Allow Quick Capture opened from Tree to render cleanly while activeView === "tree" */}
      {captureOpen && activeView !== "board" ? (
        <box
          height={3}
          width="100%"
          border
          borderStyle="rounded"
          borderColor={PALETTE.green}
          backgroundColor={surfaces.overlayBg}
          title={` Quick Capture → ${captureTargetLabel} `}
          paddingLeft={1}
          paddingRight={1}
          justifyContent="center"
        >
          <input
            focused
            value={captureText}
            placeholder="e.g. Write notes !high due:3d"
            backgroundColor={surfaces.inputBg}
            textColor={PALETTE.text}
            onInput={setCaptureText}
            onSubmit={applyCaptureSubmit}
          />
        </box>
      ) : null}

      {editTitleOpen ? (
        <box
          height={3}
          width="100%"
          border
          borderStyle="rounded"
          borderColor={PALETTE.yellow}
          backgroundColor={surfaces.overlayBg}
          title={` Rename ${editTitleSeqLabel} (Enter save · Esc cancel) `}
          paddingLeft={1}
          paddingRight={1}
          justifyContent="center"
        >
          <input
            focused
            value={editTitleValue}
            backgroundColor={surfaces.inputBg}
            textColor={PALETTE.text}
            onInput={setEditTitleValue}
            onSubmit={applyEditTitleSubmit}
          />
        </box>
      ) : null}

      <BottomBar
        hints={bottomHints}
        toast={toast?.text ?? null}
        toastTone={toast?.tone ?? "info"}
        defaultPrivacy={config.ai.default_privacy}
        preset={keymap.preset}
        width={width}
        surfaces={surfaces}
      />

      {overlay === "detail" && detailData ? (
        <DetailOverlay
          detail={detailData}
          config={config}
          keymap={keymap}
          surfaces={surfaces}
          width={width}
          height={height}
          checklistIndex={clampSelection(detailChecklistIdx, detailData.checklists.length)}
          linkIndex={clampSelection(detailLinkIdx, detailData.node.links.length)}
          editField={detailEditField}
          editValue={detailEditValue}
          splitState={detailSplitState}
          onEditInput={setDetailEditValue}
          onEditSubmit={applyDetailEditSubmit}
        />
      ) : null}

      {overlay === "ai_decompose" ? (
        <AiDecomposeOverlay
          db={db}
          areaKey={scope.kind === "all" ? undefined : scope.areaKey}
          asking={asking}
          answer={answer}
          scopeLabel={scopeLabel}
          phase={decomposePhase}
          routeMode={decomposeRouteMode}
          inputText={decomposeText}
          draft={decomposeDraft}
          routeLabel={decomposeRouteLabel}
          errorMessage={decomposeError}
          isPrivacyError={decomposeIsPrivacyError}
          config={config}
          width={width}
          height={height}
          surfaces={surfaces}
          onInputChange={setDecomposeText}
          onInputSubmit={(val) => {
            void triggerAiDecompose(val);
          }}
        />
      ) : null}

      {overlay === "triage" ? (
        <TriageOverlay
          phase={triagePhase}
          triage={triageData}
          cached={triageCached}
          routeLabel={triageRouteLabel}
          errorMessage={triageError}
          selectedIndex={clampSelection(triageSelectedIndex, triageData?.top_focus.length ?? 0)}
          width={width}
          height={height}
          surfaces={surfaces}
        />
      ) : null}

      {overlay === "scope" ? (
        <ScopeOverlay
          options={scopeOptions}
          selectedIndex={clampSelection(scopeIndex, scopeOptions.length)}
          width={width}
          surfaces={surfaces}
        />
      ) : null}

      {overlay === "fuzzy" ? (
        <FuzzyJumpOverlay
          query={fuzzyQuery}
          results={fuzzyResults}
          selectedIndex={clampSelection(fuzzyIndex, fuzzyResults.length)}
          width={width}
          config={config}
          surfaces={surfaces}
          onQueryInput={(val) => {
            setFuzzyQuery(val);
            setFuzzyIndex(0);
          }}
          onQuerySubmit={applyFuzzyJump}
        />
      ) : null}

      {overlay === "conf_browser" ? (
        <ConfBrowserOverlay
          query={confQuery}
          searchFocused={confSearchFocused}
          subFilter={confSubFilter}
          rankFilter={confRankFilter}
          results={confBrowserResults}
          watchedKeys={watchedKeys}
          selectedIndex={safeConfIndex}
          width={width}
          height={height}
          surfaces={surfaces}
          onQueryInput={(val) => {
            setConfQuery(val);
            setConfIndex(0);
          }}
          onQuerySubmit={() => setConfSearchFocused(false)}
        />
      ) : null}

      {overlay === "project_bind" && projectBindState ? (
        <ProjectBindOverlay
          title={bindTitle}
          subtitle={bindSubtitle}
          options={projectBindOptions}
          selectedIndex={safeProjectBindIndex}
          width={width}
          height={height}
          surfaces={surfaces}
        />
      ) : null}

      {editingDraft ? (
        <DraftEditOverlay
          draft={editingDraft.draft}
          surfaces={surfaces}
          onCancel={() => setEditingDraft(null)}
          onSave={(draft) => {
            const original = editingDraft.source;
            if (original) {
              const saved = db.transaction(() => {
                if (JSON.stringify(getInboxDraftById(db, original.id)) !== JSON.stringify(original))
                  return false;
                updateInboxDraft(db, original.id, { parsed_payload: draft });
                return true;
              })();
              if (!saved) showToast("Draft changed elsewhere. Review again.", "error");
              bump();
            } else setDecomposeDraft(draft);
            setEditingDraft(null);
          }}
        />
      ) : null}
      {overlay === "command_palette" ? (
        <CommandPaletteOverlay
          query={paletteQuery}
          commands={filteredCommands}
          selectedIndex={safePaletteIndex}
          width={width}
          surfaces={surfaces}
          onQueryInput={(val) => {
            setPaletteQuery(val);
            setPaletteIndex(0);
          }}
          onQuerySubmit={executePaletteCommand}
        />
      ) : null}

      {overlay === "config" ? (
        <ConfigOverlay
          tab={configTab}
          selectedIndex={safeConfigIndex}
          config={config}
          keymap={keymap}
          configFile={configFile}
          editing={configEditing}
          editValue={configEditValue}
          width={width}
          height={height}
          surfaces={surfaces}
          onEditInput={setConfigEditValue}
          onEditSubmit={(val) => {
            const row = configRows[safeConfigIndex];
            if (!row) {
              setConfigEditing(false);
              return;
            }
            const ok = applyConfigMutation(row.path, val);
            if (ok) {
              setConfigEditing(false);
              setConfigEditValue("");
            }
          }}
        />
      ) : null}

      {overlay === "help" ? (
        <HelpOverlay width={width} height={height} surfaces={surfaces} keymap={keymap} />
      ) : null}
    </box>
  );
}
