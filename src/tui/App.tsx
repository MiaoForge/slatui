import type { Database } from "bun:sqlite";
import type { KeyEvent } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseLinkSpec, parseQuickCapture } from "../cli/parser.ts";
import { getAreaConfig, resolveAreaPrivacy, type SlatuiConfig } from "../config/schema.ts";
import {
  addChecklistItem,
  deleteChecklistItem,
  toggleChecklistItem,
} from "../core/repos/checklists.ts";
import {
  archiveDoneTasks,
  countDeferredTasks,
  createNode,
  getNextUpcomingDeadlineSummary,
  getNodeById,
  getNodeDetail,
  listBoardTasks,
  listProjects,
  moveNodeStatus,
  resolveProjectRef,
  searchNodes,
  undoLastActivity,
  updateNode,
} from "../core/repos/nodes.ts";
import { parseTimeInput } from "../core/services/time.ts";
import type { BoardGroupMode, NodePriority } from "../core/types.ts";
import { openExternalTarget } from "../integrations/open.ts";
import { BottomBar } from "./components/BottomBar.tsx";
import { type AppView, TopBar } from "./components/TopBar.tsx";
import { type DetailEditField, DetailOverlay } from "./overlays/DetailOverlay.tsx";
import { FuzzyJumpOverlay } from "./overlays/FuzzyJumpOverlay.tsx";
import { HelpOverlay } from "./overlays/HelpOverlay.tsx";
import { type ScopeOption, ScopeOverlay } from "./overlays/ScopeOverlay.tsx";
import {
  buildAreaBoardColumns,
  buildStatusBoardColumns,
  clampSelection,
  getAdjacentStatus,
  getBoardLayoutMode,
  getNextCycleStatus,
} from "./state/board-model.ts";
import { useDbSync } from "./state/use-db-sync.ts";
import { areaLabel, areaShort, getThemeSurfaces, PALETTE } from "./theme.ts";
import { BoardView } from "./views/BoardView.tsx";

export interface AppProps {
  db: Database;
  dbPath: string;
  config: SlatuiConfig;
  onQuit: () => void;
}

type ActiveOverlay = null | "detail" | "scope" | "fuzzy" | "help";

type ScopeState =
  | { kind: "all" }
  | { kind: "area"; areaKey: string; label: string }
  | { kind: "node"; nodeId: string; label: string; areaKey: string };

const PRIORITY_CYCLE: readonly NodePriority[] = ["low", "med", "high", "urgent"];

function isShiftedLetter(key: KeyEvent, lower: string, upper: string): boolean {
  return (key.shift && key.name === lower) || key.name === upper || key.sequence === upper;
}

function getPlainChar(key: KeyEvent): string | null {
  if (key.ctrl || key.meta) return null;
  if (key.sequence && key.sequence.length === 1) return key.sequence;
  if (key.name && key.name.length === 1) return key.shift ? key.name.toUpperCase() : key.name;
  return null;
}

export function App({ db, dbPath, config, onQuit }: AppProps) {
  const { width, height } = useTerminalDimensions();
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

  const [overlay, setOverlay] = useState<ActiveOverlay>(null);
  const [detailNodeId, setDetailNodeId] = useState<string | null>(null);
  const [detailChecklistIdx, setDetailChecklistIdx] = useState(0);
  const [detailLinkIdx, setDetailLinkIdx] = useState(0);
  const [detailEditField, setDetailEditField] = useState<DetailEditField | null>(null);
  const [detailEditValue, setDetailEditValue] = useState("");

  const [scopeIndex, setScopeIndex] = useState(0);
  const [fuzzyQuery, setFuzzyQuery] = useState("");
  const [fuzzyIndex, setFuzzyIndex] = useState(0);

  const [toast, setToast] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
    return () => {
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

  const inboxPendingCount = useMemo(() => {
    void revision;
    const row = db
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM inbox_drafts WHERE status = 'pending'",
      )
      .get();
    return row?.count ?? 0;
  }, [db, revision]);

  const milestoneCount = useMemo(() => {
    void revision;
    const row = db
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM milestones WHERE status = 'upcoming'",
      )
      .get();
    return row?.count ?? 0;
  }, [db, revision]);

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

  const fuzzyResults = useMemo(() => {
    void revision;
    if (overlay !== "fuzzy") return [];
    return searchNodes(db, fuzzyQuery, { limit: 15 });
  }, [db, revision, overlay, fuzzyQuery]);

  const detailData = useMemo(() => {
    void revision;
    if (overlay !== "detail" || !detailNodeId) return null;
    return getNodeDetail(db, detailNodeId);
  }, [db, revision, overlay, detailNodeId]);

  const scopeLabel =
    scope.kind === "all" ? "All" : scope.kind === "area" ? scope.label : scope.label;

  const captureDefaultArea =
    groupMode === "area" && focusedColumn
      ? focusedColumn.key
      : scope.kind === "area" || scope.kind === "node"
        ? scope.areaKey
        : config.general.default_area;
  const captureTargetLabel =
    scope.kind === "node"
      ? scope.label
      : `${areaLabel(config, captureDefaultArea)} (${areaShort(config, captureDefaultArea)})`;

  const applyCaptureSubmit = useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        setCaptureOpen(false);
        setCaptureText("");
        return;
      }

      try {
        const parsed = parseQuickCapture(trimmed, Object.keys(config.kinds));
        if (!parsed.title) {
          showToast("Task title cannot be empty", "error");
          return;
        }

        let parentId: string | null = scope.kind === "node" ? scope.nodeId : null;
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

        const created = createNode(db, {
          area_key: areaKey,
          parent_id: parentId,
          node_type: "task",
          title: parsed.title,
          kind: parsed.kind ?? "misc",
          status: parsed.status ?? "backlog",
          priority: parsed.priority ?? "med",
          privacy: resolveAreaPrivacy(config, areaKey),
          external_ref: parsed.externalRef,
          defer_until: parsed.deferUntil,
          due_at: parsed.dueAt,
          scheduled_at: parsed.scheduledAt,
          recurrence: parsed.recurrence,
          tags: parsed.tags,
        });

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
        setCaptureOpen(false);
        setCaptureText("");
        bump();
        showToast(`Added #${created.seq_id} ${created.title}`);
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [
      bump,
      captureDefaultArea,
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

  const applyDetailEditSubmit = useCallback(
    (raw: string) => {
      if (!detailData || !detailEditField) return;
      const node = detailData.node;
      const trimmed = raw.trim();

      try {
        switch (detailEditField) {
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
    const target = fuzzyResults[clampSelection(fuzzyIndex, fuzzyResults.length)];
    if (!target) {
      setOverlay(null);
      return;
    }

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

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      onQuit();
      return;
    }

    const ch = getPlainChar(key);

    // 1. Overlays own keyboard input.
    if (overlay === "help") {
      if (key.name === "escape" || ch === "?") {
        setOverlay(null);
      }
      return;
    }

    if (overlay === "scope") {
      if (key.name === "escape") {
        setOverlay(null);
        return;
      }
      if (ch === "j" || key.name === "down") {
        setScopeIndex((idx) => clampSelection(idx + 1, scopeOptions.length));
        return;
      }
      if (ch === "k" || key.name === "up") {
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
      if (detailEditField !== null) {
        if (key.name === "escape") {
          setDetailEditField(null);
          setDetailEditValue("");
        }
        return;
      }

      if (key.name === "escape") {
        setOverlay(null);
        setDetailNodeId(null);
        return;
      }
      if (!detailData) return;

      const checklistCount = detailData.checklists.length;
      const safeCheckIdx = clampSelection(detailChecklistIdx, checklistCount);
      const selectedCheck = detailData.checklists[safeCheckIdx];

      if (ch === "j" || key.name === "down") {
        setDetailChecklistIdx(clampSelection(safeCheckIdx + 1, checklistCount));
        return;
      }
      if (ch === "k" || key.name === "up") {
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
      if (ch === "l") {
        setDetailEditField("link");
        setDetailEditValue("");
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
      if (ch === "d") {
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
        if (opened.ok) {
          showToast(`Opened ${link.label}`);
        } else {
          showToast(`Open failed: ${opened.error ?? "unknown error"}`, "error");
        }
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

    // 2. Quick capture input owns typing keys.
    if (captureOpen) {
      if (key.name === "escape") {
        setCaptureOpen(false);
        setCaptureText("");
      }
      return;
    }

    // 3. Global hotkeys.
    if (ch === "q") {
      onQuit();
      return;
    }
    if (ch === "1") {
      setActiveView("board");
      return;
    }
    if (ch === "2") {
      setActiveView("tree");
      return;
    }
    if (ch === "3") {
      setActiveView("radar");
      return;
    }
    if (ch === "4") {
      setActiveView("inbox");
      return;
    }
    if (ch === "?") {
      setOverlay("help");
      return;
    }
    if (ch === "/" || (key.ctrl && key.name === "p")) {
      setFuzzyQuery("");
      setFuzzyIndex(0);
      setOverlay("fuzzy");
      return;
    }

    // 4. Board hotkeys.
    if (activeView !== "board") {
      return;
    }

    if (isShiftedLetter(key, "h", "H") || isShiftedLetter(key, "l", "L")) {
      if (!focusedCard) return;
      const dir: -1 | 1 = isShiftedLetter(key, "h", "H") ? -1 : 1;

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

    if (ch === "h" || key.name === "left") {
      const nextCol = clampSelection(safeFocusedCol - 1, columns.length);
      setFocusedCol(nextCol);
      setFocusedRow(clampSelection(safeFocusedRow, columns[nextCol]?.cards.length ?? 0));
      return;
    }
    if (ch === "l" || key.name === "right") {
      const nextCol = clampSelection(safeFocusedCol + 1, columns.length);
      setFocusedCol(nextCol);
      setFocusedRow(clampSelection(safeFocusedRow, columns[nextCol]?.cards.length ?? 0));
      return;
    }
    if (ch === "j" || key.name === "down") {
      setFocusedRow(clampSelection(safeFocusedRow + 1, focusedColumn?.cards.length ?? 0));
      return;
    }
    if (ch === "k" || key.name === "up") {
      setFocusedRow(clampSelection(safeFocusedRow - 1, focusedColumn?.cards.length ?? 0));
      return;
    }
    if (ch === "g") {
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
    if (key.name === "space" && focusedCard) {
      const nextStatus = getNextCycleStatus(focusedCard.status);
      const result = moveNodeStatus(db, focusedCard.id, nextStatus);
      bump();
      showToast(
        result.spawnedNode
          ? `#${focusedCard.seq_id} -> ${nextStatus} (spawned #${result.spawnedNode.seq_id})`
          : `#${focusedCard.seq_id} -> ${nextStatus}`,
      );
      return;
    }
    if (ch === "a") {
      setCaptureText("");
      setCaptureOpen(true);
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
    if (ch === "f") {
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
    if (ch === "u") {
      const undone = undoLastActivity(db);
      bump();
      showToast(undone ? undone.message : "Nothing to undo");
    }
  });

  const bottomHints =
    overlay === "detail"
      ? "Detail: j/k/Space checklist · c/l/n/b/d/f/r edit · s status · p prio · o open · Esc close"
      : overlay === "scope"
        ? "Scope: j/k move · Enter apply · Esc close"
        : overlay === "fuzzy"
          ? "Jump: type to filter · Up/Down move · Enter jump · Esc close"
          : captureOpen
            ? "Capture: Enter save · Esc cancel · #kind @area/proj !prio due: defer: +weekly"
            : activeView === "board"
              ? "h/j/k/l:nav  g:group  Space:step  H/L:move  a:add  Enter:detail  f:scope  D:done  V:defer  u:undo  /:jump  ?:help  q:quit"
              : "1-4:views  /:jump  ?:help  q:quit";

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
      ) : (
        <box
          flexGrow={1}
          flexDirection="column"
          justifyContent="center"
          alignItems="center"
          padding={2}
          backgroundColor={surfaces.panelBg}
        >
          <box
            border
            borderStyle="rounded"
            borderColor={PALETTE.surface2}
            backgroundColor={surfaces.overlayBg}
            padding={1}
            flexDirection="column"
            gap={1}
            title={` ${activeView.toUpperCase()} — Coming Next `}
          >
            {activeView === "tree" ? (
              <text fg={PALETTE.text}>
                {`Tree view lands in Phase 2. Active projects: ${projects.length}, visible tasks: ${boardCards.length}.`}
              </text>
            ) : null}
            {activeView === "radar" ? (
              <text fg={PALETTE.text}>
                {`Radar & ccf-ddl sync land in Phase 2. Upcoming milestones: ${milestoneCount}.`}
              </text>
            ) : null}
            {activeView === "inbox" ? (
              <text fg={PALETTE.text}>
                {`AI Inbox lands in Phase 4. Pending drafts: ${inboxPendingCount}.`}
              </text>
            ) : null}
            <text fg={PALETTE.subtext0}>Press 1 to return to [1] Board.</text>
          </box>
        </box>
      )}

      <BottomBar
        hints={bottomHints}
        toast={toast?.text ?? null}
        toastTone={toast?.tone ?? "info"}
        defaultPrivacy={config.ai.default_privacy}
        width={width}
        height={height}
        layoutMode={layoutMode}
        surfaces={surfaces}
      />

      {overlay === "detail" && detailData ? (
        <DetailOverlay
          detail={detailData}
          config={config}
          surfaces={surfaces}
          width={width}
          height={height}
          checklistIndex={clampSelection(detailChecklistIdx, detailData.checklists.length)}
          linkIndex={clampSelection(detailLinkIdx, detailData.node.links.length)}
          editField={detailEditField}
          editValue={detailEditValue}
          onEditInput={setDetailEditValue}
          onEditSubmit={applyDetailEditSubmit}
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

      {overlay === "help" ? <HelpOverlay width={width} surfaces={surfaces} /> : null}
    </box>
  );
}
