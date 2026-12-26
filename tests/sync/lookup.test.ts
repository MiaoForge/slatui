import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import type { VerifiedConferenceEntry } from "../../src/core/repos/conferences.ts";
import {
  filterWatchedConferences,
  listCatalog,
  listWatchedConferences,
  resolveCatalogRef,
  setSyncMeta,
  upsertCatalogEntry,
  watchConference,
} from "../../src/core/repos/conferences.ts";
import { parseCcfddlYaml } from "../../src/sync/ccfddl.ts";
import { lookupConferences } from "../../src/sync/lookup.ts";

const NOW = new Date("2026-12-26T10:00:00.000Z");

const SAMPLE_CCF_YAML = `
- title: ISSTA
  description: ACM SIGSOFT International Symposium on Software Testing and Analysis
  sub: SE
  rank:
    ccf: A
  confs:
    - year: 2026
      id: issta26
      link: https://conf.researchr.org/home/issta-2026
      timeline:
        - deadline: '2026-01-29 23:59:59'
      timezone: AoE
      date: October 7-9, 2026
      place: Oakland, United States
    - year: 2027
      id: issta27
      link: https://conf.researchr.org/home/issta-2027
      timeline:
        - abstract_deadline: '2027-01-08 23:59:59'
          deadline: '2027-01-11 23:59:59'
          rebuttal_deadline: '2027-03-25 23:59:59'
          decision_deadline: '2027-06-17 23:59:59'
      timezone: AoE
      date: September 7-10, 2027
      place: Singapore
- title: NISSTA
  description: Non-matching substring fixture
  sub: SE
  rank:
    ccf: B
  confs:
    - year: 2027
      id: nissta27
      link: https://example.org/nissta-2027
      timeline:
        - deadline: '2027-02-01 23:59:59'
      timezone: AoE
      date: October 1-2, 2027
      place: Test City
`;

const NISSTA_ONLY_YAML = `
- title: NISSTA
  description: Non-matching substring fixture
  sub: SE
  rank:
    ccf: B
  confs:
    - year: 2027
      id: nissta27
      link: https://example.org/nissta-2027
      timeline:
        - deadline: '2027-02-01 23:59:59'
      timezone: AoE
      date: October 1-2, 2027
      place: Test City
`;

const MULTI_ROUND_ISSTA_YAML = `
- title: ISSTA
  description: Multi-round fixture
  sub: SE
  rank:
    ccf: A
  confs:
    - year: 2027
      id: issta27
      timeline:
        - deadline: '2027-01-11 23:59:59'
          comment: Round 1
        - deadline: '2027-04-12 23:59:59'
          comment: Round 2
      timezone: AoE
`;

const RESEARCHR_INDEX_HTML = `
<html><body><table>
<tr href="https://conf.researchr.org/home/issta-2027" class="clickable-row edition-row">
  <td><strong>Tue 7 - Fri 10 September 2027 Singapore</strong>
  <h3><a href="https://conf.researchr.org/home/issta-2027" class="navigate">ISSTA 2027</a></h3></td>
</tr>
</table></body></html>
`;

function makeResearchrHome(opts: {
  abstractDate?: string;
  fullDate?: string;
  includeExtraPhases?: boolean;
}) {
  const abs = opts.abstractDate ?? "Fri 8 Jan 2027";
  const full = opts.fullDate ?? "Mon 11 Jan 2027";
  const extras =
    opts.includeExtraPhases === false
      ? ""
      : `<tr class="clickable-row"><td><strong>Mon 22 Mar - Thu 25 Mar 2027</strong> <span title="Timezone: AoE (UTC-12h)"></span><br/><em>Research Papers</em> <strong>Author Response Period</strong></td></tr>
<tr class="clickable-row"><td><strong>Thu 17 Jun 2027</strong> <span title="Timezone: AoE (UTC-12h)"></span><br/><em>Research Papers</em> <strong>Final Notification</strong></td></tr>
<tr class="clickable-row"><td><strong>Thu 22 Jul 2027</strong> <span title="Timezone: AoE (UTC-12h)"></span><br/><em>Research Papers</em> <strong>Camera Ready</strong></td></tr>`;
  return `<html><head><title>ISSTA 2027</title></head><body>
<div class="place">Tue 7 - Fri 10 September 2027 Singapore</div>
<h1>ISSTA 2027</h1>
<table class="table important-dates-in-sidebar">
<tr class="clickable-row"><td><strong>${abs}</strong> <span title="Timezone: AoE (UTC-12h)"></span><br/><em>Research Papers</em> <strong>Mandatory Abstract submission</strong></td></tr>
<tr class="clickable-row"><td><strong>${full}</strong> <span title="Timezone: AoE (UTC-12h)"></span><br/><em>Research Papers</em> <strong>Full paper submission</strong></td></tr>
${extras}
</table></body></html>`;
}

function makeConfig(
  overrides: Partial<{ ai_conference_lookup: boolean; ccfddl_url: string }> = {},
) {
  return ConfigSchema.parse({
    sync: {
      ccfddl_url: overrides.ccfddl_url ?? "https://ccfddl.invalid/allconf.yml?token=secret-token",
      ai_conference_lookup: overrides.ai_conference_lookup ?? true,
      auto_sync_interval_hours: 24,
    },
  });
}

describe("core conference search & sync/lookup", () => {
  test("supports <ABBR> <YEAR>, explicit year, resolveCatalogRef, and watched filtering parity", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      for (const entry of parseCcfddlYaml(SAMPLE_CCF_YAML)) {
        upsertCatalogEntry(db, entry, NOW.toISOString());
      }

      const byCombined = listCatalog(db, {
        query: "ISSTA 2027",
        upcomingOnly: true,
        nowIso: NOW.toISOString(),
      });
      expect(byCombined.map((c) => c.edition_id)).toEqual(["issta27", "nissta27"]);

      const byExplicitYear = listCatalog(db, { query: "ISSTA", year: 2026 });
      expect(byExplicitYear.map((c) => c.edition_id)).toEqual(["issta26"]);

      // Conflicting years return empty rather than wrong edition.
      expect(listCatalog(db, { query: "ISSTA 2027", year: 2026 })).toEqual([]);

      expect(resolveCatalogRef(db, "ISSTA 2027", NOW.toISOString())?.edition_id).toBe("issta27");
      expect(resolveCatalogRef(db, "ISSTA 2026", NOW.toISOString())?.edition_id).toBe("issta26");

      watchConference(db, "ISSTA");
      watchConference(db, "NISSTA");
      const watched = listWatchedConferences(db, NOW.toISOString());
      expect(
        filterWatchedConferences(watched, { query: "ISSTA 2027", nowIso: NOW.toISOString() }).map(
          (w) => w.watch.conf_key,
        ),
      ).toEqual(["ISSTA", "NISSTA"]);
      expect(filterWatchedConferences(watched, { year: 2026, nowIso: NOW.toISOString() })).toEqual(
        [],
      );
      expect(
        filterWatchedConferences(watched, { rankCcf: "B", nowIso: NOW.toISOString() }).map(
          (w) => w.watch.conf_key,
        ),
      ).toEqual(["NISSTA"]);
    } finally {
      db.close();
    }
  });

  test("local empty triggers read-only ccf-ddl live lookup without writing DB and sanitizes errors/URLs", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const config = makeConfig();
      const verified = new Map<string, VerifiedConferenceEntry>();
      const seenUrls: string[] = [];

      const res = await lookupConferences(
        db,
        config,
        { query: "ISSTA 2027" },
        {
          now: NOW,
          verifiedConferences: verified,
          fetchImpl: async (url) => {
            seenUrls.push(String(url));
            return new Response(SAMPLE_CCF_YAML, { status: 200 });
          },
        },
      );
      expect(res.status).toBe("found");
      expect(res.sources_checked).toEqual(["local", "ccfddl_live"]);
      expect(seenUrls).toEqual([config.sync.ccfddl_url]);
      // Only exact ISSTA 2027 is registered for plan binding — NISSTA 2027 is excluded.
      expect(verified.has("ccfddl:issta27:main")).toBe(true);
      expect(verified.has("ccfddl:nissta27:main")).toBe(false);
      // Read-only lookup never writes SQLite.
      expect(db.query("SELECT COUNT(*) AS n FROM conference_catalog").get()).toEqual({ n: 0 });
      expect(db.query("SELECT COUNT(*) AS n FROM sync_meta").get()).toEqual({ n: 0 });

      // Failed live fetch never leaks private URL tokens or raw error text.
      const failed = await lookupConferences(
        db,
        config,
        { query: "FOOCONF 2027" },
        {
          now: NOW,
          fetchImpl: async () => {
            throw new Error("boom secret-token https://internal.host/secret");
          },
        },
      );
      expect(failed.status).toBe("unavailable");
      expect(failed.note).not.toContain("secret-token");
      expect(failed.note).not.toContain("internal.host");
      expect(failed.note).not.toContain("boom");
    } finally {
      db.close();
    }
  });

  test("NISSTA substring does not block Researchr; rank_ccf=B does not return Researchr; abstract conflict and partial official preserve ccf-ddl", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const config = makeConfig();
      const nisstaOnly = parseCcfddlYaml(SAMPLE_CCF_YAML).filter((e) => e.conf_key === "NISSTA");
      for (const entry of nisstaOnly) upsertCatalogEntry(db, entry, NOW.toISOString());
      setSyncMeta(db, "ccfddl_last_sync_at", NOW.toISOString());

      // 1) NISSTA substring must NOT satisfy ISSTA 2027 or register into verifiedConferences.
      const verified = new Map<string, VerifiedConferenceEntry>();
      const hits: string[] = [];
      const res = await lookupConferences(
        db,
        config,
        { query: "ISSTA 2027" },
        {
          now: NOW,
          verifiedConferences: verified,
          fetchImpl: async (url) => {
            const s = String(url);
            hits.push(s);
            if (s === config.sync.ccfddl_url) {
              return new Response(NISSTA_ONLY_YAML, { status: 200 });
            }
            if (s === "https://conf.researchr.org/")
              return new Response(RESEARCHR_INDEX_HTML, { status: 200 });
            if (s === "https://conf.researchr.org/home/issta-2027") {
              return new Response(makeResearchrHome({}), { status: 200 });
            }
            throw new Error(`unexpected URL ${s}`);
          },
        },
      );
      expect(res.sources_checked).toEqual(["local", "ccfddl_live", "researchr"]);
      expect(res.conferences[0]?.id).toBe("researchr:issta-2027:research-papers");
      expect(verified.has("researchr:issta-2027:research-papers")).toBe(true);
      expect(verified.has("ccfddl:nissta27:main")).toBe(false);

      // 2) Filtering by rank_ccf=B must NOT consult Researchr and return ISSTA (CCF-A).
      const rankHits: string[] = [];
      const rankRes = await lookupConferences(
        db,
        config,
        { query: "ISSTA 2027", rankCcf: "B" },
        {
          now: NOW,
          fetchImpl: async (url) => {
            rankHits.push(String(url));
            return new Response(SAMPLE_CCF_YAML, { status: 200 });
          },
        },
      );
      expect(rankRes.sources_checked).not.toContain("researchr");
      expect(rankRes.conferences.every((c) => c.rank_ccf === "B")).toBe(true);

      // 3) Abstract conflict between Researchr and ccf-ddl flags has_conflict and keeps both sources.
      const db2 = openDatabase({ dbPath: ":memory:" });
      try {
        for (const entry of parseCcfddlYaml(SAMPLE_CCF_YAML)) {
          upsertCatalogEntry(db2, entry, NOW.toISOString());
        }
        setSyncMeta(db2, "ccfddl_last_sync_at", NOW.toISOString());
        const conflictVerified = new Map<string, VerifiedConferenceEntry>();
        // A later official check must also invalidate the first turn's cached evidence.
        await lookupConferences(
          db2,
          config,
          { query: "ISSTA 2027" },
          {
            now: NOW,
            verifiedConferences: conflictVerified,
            fetchImpl: async () => new Response(SAMPLE_CCF_YAML),
          },
        );
        expect(conflictVerified.has("ccfddl:issta27:main")).toBe(true);
        const conflictRes = await lookupConferences(
          db2,
          config,
          { query: "ISSTA 2027", verifyOfficial: true },
          {
            now: NOW,
            verifiedConferences: conflictVerified,
            fetchImpl: async (url) => {
              const s = String(url);
              if (s === config.sync.ccfddl_url)
                return new Response(SAMPLE_CCF_YAML, { status: 200 });
              if (s === "https://conf.researchr.org/")
                return new Response(RESEARCHR_INDEX_HTML, { status: 200 });
              return new Response(makeResearchrHome({ abstractDate: "Sat 9 Jan 2027" }), {
                status: 200,
              });
            },
          },
        );
        expect(conflictRes.has_conflict).toBe(true);
        expect(conflictRes.conflict_fields).toContain("abstract");
        expect(conflictRes.conferences.some((c) => c.source === "researchr")).toBe(true);
        expect(conflictRes.conferences.some((c) => c.source === "ccfddl_live")).toBe(true);
        // Conflicting records must NOT be registered for automatic binding.
        expect(conflictVerified.size).toBe(0);

        // 4) Partial official page (missing rebuttal/decision) keeps fuller ccf-ddl record too.
        const partialRes = await lookupConferences(
          db2,
          config,
          { query: "ISSTA 2027", verifyOfficial: true },
          {
            now: NOW,
            fetchImpl: async (url) => {
              const s = String(url);
              if (s === config.sync.ccfddl_url)
                return new Response(SAMPLE_CCF_YAML, { status: 200 });
              if (s === "https://conf.researchr.org/")
                return new Response(RESEARCHR_INDEX_HTML, { status: 200 });
              return new Response(makeResearchrHome({ includeExtraPhases: false }), {
                status: 200,
              });
            },
          },
        );
        expect(partialRes.conferences.some((c) => c.source === "researchr")).toBe(true);
        expect(partialRes.conferences.some((c) => c.source === "ccfddl_live")).toBe(true);
      } finally {
        db2.close();
      }
    } finally {
      db.close();
    }
  });

  test("honors ai_conference_lookup=false, restricted scope, redirects, and size limits", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      let called = 0;
      const disabled = await lookupConferences(
        db,
        makeConfig({ ai_conference_lookup: false }),
        { query: "ISSTA 2027" },
        {
          now: NOW,
          fetchImpl: async () => {
            called += 1;
            return new Response(SAMPLE_CCF_YAML, { status: 200 });
          },
        },
      );
      expect(called).toBe(0);
      expect(disabled.online_lookup_enabled).toBe(false);
      expect(disabled.status).toBe("not_found");

      const restricted = await lookupConferences(
        db,
        makeConfig(),
        { query: "ISSTA 2027" },
        {
          now: NOW,
          restricted: true,
          fetchImpl: async () => {
            called += 1;
            return new Response(SAMPLE_CCF_YAML, { status: 200 });
          },
        },
      );
      expect(called).toBe(0);
      expect(restricted.online_lookup_enabled).toBe(false);

      const redirected = await lookupConferences(
        db,
        makeConfig(),
        { query: "ISSTA 2027" },
        {
          now: NOW,
          fetchImpl: async () =>
            new Response("", { status: 302, headers: { location: "https://evil.example" } }),
        },
      );
      expect(redirected.status).toBe("unavailable");
      expect(redirected.note).toContain("redirect rejected");

      const oversized = await lookupConferences(
        db,
        makeConfig(),
        { query: "ISSTA 2027" },
        {
          now: NOW,
          fetchImpl: async () =>
            new Response("x".repeat(10), {
              status: 200,
              headers: { "content-length": String(10 * 1024 * 1024) },
            }),
        },
      );
      expect(oversized.status).toBe("unavailable");
      expect(oversized.note).toContain("size limit");

      // Pre-aborted signal makes zero outbound network requests.
      const ctrl = new AbortController();
      ctrl.abort();
      let abortedCalls = 0;
      const abortedRes = await lookupConferences(
        db,
        makeConfig(),
        { query: "ISSTA 2027" },
        {
          now: NOW,
          abortSignal: ctrl.signal,
          fetchImpl: async () => {
            abortedCalls += 1;
            return new Response(SAMPLE_CCF_YAML, { status: 200 });
          },
        },
      );
      expect(abortedCalls).toBe(0);
      expect(abortedRes.status).toBe("unavailable");
      expect(abortedRes.note).toContain("cancelled");
    } finally {
      db.close();
    }
  });

  test("handles fresh local zero-network, stale refresh/failure fallback, custom entries, multi-round official partial, and include_past", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const config = makeConfig();
      for (const entry of parseCcfddlYaml(SAMPLE_CCF_YAML)) {
        upsertCatalogEntry(db, entry, NOW.toISOString());
      }
      // Fresh local cache: zero network calls.
      setSyncMeta(db, "ccfddl_last_sync_at", NOW.toISOString());
      let freshCalls = 0;
      const freshRes = await lookupConferences(
        db,
        config,
        { query: "ISSTA 2027" },
        {
          now: NOW,
          fetchImpl: async () => {
            freshCalls += 1;
            return new Response("", { status: 500 });
          },
        },
      );
      expect(freshCalls).toBe(0);
      expect(freshRes.sources_checked).toEqual(["local"]);

      // include_past returns expired 2026 edition without registering it for binding.
      const pastVerified = new Map<string, VerifiedConferenceEntry>();
      const pastRes = await lookupConferences(
        db,
        config,
        { query: "ISSTA 2026", includePast: true },
        { now: NOW, verifiedConferences: pastVerified },
      );
      expect(pastRes.conferences.map((c) => c.edition_id)).toEqual(["issta26"]);
      expect(pastVerified.size).toBe(0);

      // Stale local cache + failed ccf-ddl still checks official Researchr and notes staleness.
      setSyncMeta(db, "ccfddl_last_sync_at", "2020-01-01T00:00:00.000Z");
      const staleFail = await lookupConferences(
        db,
        config,
        { query: "ISSTA 2027" },
        {
          now: NOW,
          fetchImpl: async (url) => {
            const s = String(url);
            if (s === config.sync.ccfddl_url) return new Response("boom", { status: 500 });
            if (s === "https://conf.researchr.org/")
              return new Response(RESEARCHR_INDEX_HTML, { status: 200 });
            return new Response(makeResearchrHome({}), { status: 200 });
          },
        },
      );
      expect(staleFail.sources_checked).toEqual(["local", "ccfddl_live", "researchr"]);
      expect(staleFail.note).toContain("stale");
      expect(staleFail.conferences[0]?.source).toBe("researchr");

      // Stale local cache + successful refresh updates candidates cleanly.
      const staleOk = await lookupConferences(
        db,
        config,
        { query: "ISSTA 2027" },
        {
          now: NOW,
          fetchImpl: async () => new Response(SAMPLE_CCF_YAML, { status: 200 }),
        },
      );
      expect(staleOk.sources_checked).toEqual(["local", "ccfddl_live"]);
      expect(staleOk.conferences[0]?.source).toBe("ccfddl_live");

      // Linkless custom entry keeps source_url="custom" and survives live refresh.
      upsertCatalogEntry(
        db,
        {
          id: "custom:issta27:internal",
          source: "custom",
          conf_key: "ISSTA",
          title: "ISSTA",
          description: "Custom internal note",
          sub: "SE",
          rank_ccf: "A",
          rank_core: null,
          rank_thcpl: null,
          year: 2027,
          edition_id: "issta27",
          round_key: "custom-round",
          round_label: "Internal",
          timezone: "AoE",
          abstract_at: null,
          deadline_at: "2027-01-15T11:59:59.000Z",
          rebuttal_at: null,
          decision_at: null,
          is_tbd: false,
          date_text: "",
          place: "",
          link: "",
          raw_hash: "h-custom",
        },
        NOW.toISOString(),
      );
      const customRes = await lookupConferences(
        db,
        config,
        { query: "ISSTA 2027" },
        {
          now: NOW,
          fetchImpl: async () => new Response(SAMPLE_CCF_YAML, { status: 200 }),
        },
      );
      const customHit = customRes.conferences.find((c) => c.id === "custom:issta27:internal");
      expect(customHit?.source_url).toBe("custom");

      // Multi-round feed vs single-round official keeps both rounds instead of dropping Round 2.
      const dbMulti = openDatabase({ dbPath: ":memory:" });
      try {
        for (const entry of parseCcfddlYaml(MULTI_ROUND_ISSTA_YAML)) {
          upsertCatalogEntry(dbMulti, entry, NOW.toISOString());
        }
        setSyncMeta(dbMulti, "ccfddl_last_sync_at", NOW.toISOString());
        const multiRes = await lookupConferences(
          dbMulti,
          config,
          { query: "ISSTA 2027", verifyOfficial: true },
          {
            now: NOW,
            fetchImpl: async (url) => {
              const s = String(url);
              if (s === config.sync.ccfddl_url)
                return new Response(MULTI_ROUND_ISSTA_YAML, { status: 200 });
              if (s === "https://conf.researchr.org/")
                return new Response(RESEARCHR_INDEX_HTML, { status: 200 });
              return new Response(makeResearchrHome({}), { status: 200 });
            },
          },
        );
        expect(multiRes.conferences.some((c) => c.round_key === "round-2")).toBe(true);
        expect(multiRes.conferences.some((c) => c.source === "researchr")).toBe(true);
      } finally {
        dbMulti.close();
      }
    } finally {
      db.close();
    }
  });
});
