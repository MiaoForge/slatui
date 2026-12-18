import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/core/db.ts";
import {
  listCatalog,
  listConferenceChanges,
  watchConference,
} from "../../src/core/repos/conferences.ts";
import { parseCcfddlYaml } from "../../src/sync/ccfddl.ts";
import { syncConferences } from "../../src/sync/engine.ts";

const INITIAL_YAML = `
- title: CVPR
  description: IEEE/CVF Conference on Computer Vision and Pattern Recognition
  sub: CV
  rank:
    ccf: A
    core: A*
  confs:
    - year: 2026
      id: cvpr26
      link: https://cvpr.thecvf.com/2026
      timeline:
        - abstract_deadline: "2025-11-08 23:59:59"
          deadline: "2025-11-15 23:59:59"
      timezone: AoE
      date: June 2026
      place: Denver, USA
    - year: 2027
      id: cvpr27
      link: https://cvpr.thecvf.com/2027
      timeline:
        - deadline: "2026-11-15 23:59:59"
      timezone: AoE
      date: June 2027
      place: Seattle, USA

- title: SIGMOD
  description: ACM SIGMOD
  sub: DB
  rank:
    ccf: A
    core: A*
  confs:
    - year: 2027
      id: sigmod27
      link: https://2027.sigmod.org
      timeline:
        - deadline: "2026-04-17 23:59:59"
          comment: Round 1
        - deadline: "2026-07-17 23:59:59"
          comment: Round 2
      timezone: AoE
      date: June 2027
      place: USA

- title: NeurIPS
  description: Conference on Neural Information Processing Systems
  sub: AI
  rank:
    ccf: A
    core: A*
  confs:
    - year: 2027
      id: neurips27
      link: https://neurips.cc
      timeline:
        - deadline: TBD
      timezone: AoE
      date: Dec 2027
      place: TBD
`;

const UPDATED_YAML = `
- title: CVPR
  description: IEEE/CVF Conference on Computer Vision and Pattern Recognition
  sub: CV
  rank:
    ccf: A
    core: A*
  confs:
    - year: 2026
      id: cvpr26
      link: https://cvpr.thecvf.com/2026
      timeline:
        - abstract_deadline: "2025-11-08 23:59:59"
          deadline: "2025-11-15 23:59:59"
      timezone: AoE
      date: June 2026
      place: Denver, USA
    - year: 2027
      id: cvpr27
      link: https://cvpr.thecvf.com/2027
      timeline:
        - deadline: "2026-11-18 23:59:59"
          rebuttal_deadline: "2027-01-20 23:59:59"
      timezone: AoE
      date: June 2027
      place: Seattle, USA
    - year: 2028
      id: cvpr28
      link: https://cvpr.thecvf.com/2028
      timeline:
        - deadline: "2027-11-15 23:59:59"
      timezone: AoE
      date: June 2028
      place: TBD

- title: NeurIPS
  description: Conference on Neural Information Processing Systems
  sub: AI
  rank:
    ccf: A
    core: A*
  confs:
    - year: 2027
      id: neurips27
      link: https://neurips.cc
      timeline:
        - deadline: "2027-05-20 23:59:59"
      timezone: AoE
      date: Dec 2027
      place: San Diego, USA
`;

describe("sync/ccfddl", () => {
  test("parses multi-round, AoE, and TBD entries into stable primary keys", () => {
    const entries = parseCcfddlYaml(INITIAL_YAML);
    expect(entries.map((e) => e.id)).toEqual([
      "ccfddl:cvpr26:main",
      "ccfddl:cvpr27:main",
      "ccfddl:sigmod27:round-1",
      "ccfddl:sigmod27:round-2",
      "ccfddl:neurips27:main",
    ]);

    const cvpr27 = entries.find((e) => e.id === "ccfddl:cvpr27:main");
    expect(cvpr27?.deadline_at).toBe("2026-11-16T11:59:59.000Z");
    expect(cvpr27?.is_tbd).toBe(false);

    const neurips = entries.find((e) => e.id === "ccfddl:neurips27:main");
    expect(neurips?.deadline_at).toBeNull();
    expect(neurips?.is_tbd).toBe(true);
  });

  test("handles cold sync, 304 Not Modified, custom TOML, and exact diff detection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-sync-test-"));
    const customPath = join(dir, "conferences.toml");
    writeFileSync(
      customPath,
      `
[[conferences]]
conf_key = "MYWS"
title = "My Workshop"
sub = "AI"
year = 2027
edition_id = "myws27"
timezone = "AoE"
deadline = "2027-02-01"

[[conferences]]
key = "NESTWS"
title = "Nested Workshop"
sub = "CG"

[[conferences.editions]]
year = 2027
id = "nestws27"
timezone = "AoE"

[[conferences.editions.timeline]]
comment = "Round 1"
abstract_deadline = "2027-03-01"
deadline = "2027-03-08"

[[conferences.editions.timeline]]
comment = "Round 2"
deadline = "2027-06-08"
`,
    );

    const db = openDatabase({ dbPath: ":memory:" });
    try {
      watchConference(db, "cvpr");
      watchConference(db, "neurips");

      // 1. Cold sync: no NEW_EDITION spam even with cvpr26 + cvpr27 in initial feed
      const report1 = await syncConferences(db, {
        ccfddlUrl: "https://example.test/allconf.yml",
        customConferencesFile: customPath,
        nowIso: "2026-01-01T00:00:00.000Z",
        fetchImpl: async () =>
          new Response(INITIAL_YAML, {
            status: 200,
            headers: { etag: '"etag-v1"' },
          }),
      });
      expect(report1.notModified).toBe(false);
      expect(report1.customCount).toBe(3);
      expect(report1.changes).toEqual([]);
      expect(
        listCatalog(db, { source: "custom" })
          .map((c) => c.id)
          .sort(),
      ).toEqual(["custom:myws27:main", "custom:nestws27:round-1", "custom:nestws27:round-2"]);

      // 2. 304 Not Modified skips YAML parse while still reading custom conferences
      let sentIfNoneMatch: string | undefined;
      const report304 = await syncConferences(db, {
        ccfddlUrl: "https://example.test/allconf.yml",
        customConferencesFile: customPath,
        nowIso: "2026-01-02T00:00:00.000Z",
        fetchImpl: async (_url, init) => {
          const headers = new Headers(init?.headers);
          sentIfNoneMatch = headers.get("If-None-Match") ?? undefined;
          return new Response(null, { status: 304, headers: { etag: '"etag-v1"' } });
        },
      });
      expect(sentIfNoneMatch).toEqual('"etag-v1"');
      expect(report304.notModified).toBe(true);
      expect(report304.customCount).toBe(3);
      expect(report304.changes).toEqual([]);

      // 3. Updated feed emits DEADLINE_MOVED (+3d), MILESTONE_ADDED, NEW_EDITION, TBD_RESOLVED
      const report3 = await syncConferences(db, {
        ccfddlUrl: "https://example.test/allconf.yml",
        customConferencesFile: customPath,
        nowIso: "2026-01-03T00:00:00.000Z",
        fetchImpl: async () =>
          new Response(UPDATED_YAML, {
            status: 200,
            headers: { etag: '"etag-v2"' },
          }),
      });
      expect(report3.notModified).toBe(false);

      const allChanges = listConferenceChanges(db, { onlyUnacknowledged: true });
      const types = allChanges.map((c) => c.change_type);
      expect(types).toContain("DEADLINE_MOVED");
      expect(types).toContain("MILESTONE_ADDED");
      expect(types).toContain("NEW_EDITION");
      expect(types).toContain("TBD_RESOLVED");

      const moved = allChanges.find((c) => c.change_type === "DEADLINE_MOVED");
      expect(moved?.summary).toContain("+3d");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
