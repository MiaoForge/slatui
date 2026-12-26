import { expect, test } from "bun:test";
import { parseResearchrEditionHome } from "../../src/sync/researchr.ts";

function dates(rows: string, heading = "<title>CONF 2027</title>") {
  return parseResearchrEditionHome(
    `${heading}<table class="table important-dates-in-sidebar">${rows}</table>`,
    {
      confKey: "CONF",
      year: 2027,
      editionSlug: "conf-2027",
      editionUrl: "https://conf.researchr.org/home/conf-2027",
    },
  ).entries;
}

function row(date: string, label: string, track = "Research Papers") {
  return `<tr><td>${date} <span title="Timezone: AoE (UTC-12h)"></span>
    <br/><em>${track}</em> ${label}</td></tr>`;
}

test("Researchr reads both emphasized and plain rows in the same research track", () => {
  const records = dates(
    row("<strong>Thu 4 Mar 2027</strong>", "<strong>Abstract submission</strong>") +
      row("Wed 10 Mar 2027", "Paper submission") +
      row("Wed 19 - Mon 24 May 2027", "Author response period") +
      row("Thu 10 Jun 2027", "Initial notification") +
      row("Wed 11 Aug 2027", "Camera Ready") +
      row("Fri 12 Mar 2027", "Paper submission", "Industry Papers"),
  );
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    abstract_at: "2027-03-05T11:59:59.000Z",
    deadline_at: "2027-03-11T11:59:59.000Z",
    rebuttal_at: "2027-05-25T11:59:59.000Z",
    decision_at: null,
    camera_ready_at: "2027-08-12T11:59:59.000Z",
  });
});

test("Research Papers Track keeps paper deadlines separate from early decisions", () => {
  const track = "Research Papers Track";
  const records = dates(
    row("Fri 26 Feb 2027", "Paper Submission", track) +
      row("Mon 26 Apr 2027", "Early Decisions Notification", track) +
      row("Tue 27 - Fri 30 Apr 2027", "Author Response Period", track) +
      row("Mon 3 May 2027", "Paper Submission", "Student Research Competition"),
  );
  expect(records[0]).toMatchObject({
    track,
    deadline_at: "2027-02-27T11:59:59.000Z",
    decision_at: null,
    rebuttal_at: "2027-05-01T11:59:59.000Z",
  });
});

test("Researchr isolates rounds and skips dates with no reliable timezone", () => {
  const records = dates(
    row("2027-01-10", "Round 1: Full paper submission") +
      row("Fri 16 Apr 2027", "Round 2: Full paper submission") +
      row("Fri 23 Apr 2027", "Round 2: Rebuttal").replace("AoE (UTC-12h)", "unknown"),
  );
  expect(records.map((r) => [r.round_key, r.deadline_at, r.rebuttal_at])).toEqual([
    ["round-1", "2027-01-11T11:59:59.000Z", null],
    ["round-2", "2027-04-17T11:59:59.000Z", null],
  ]);
});

test("unrelated years and duplicate dates are not evidence for a single deadline", () => {
  const full = row("Fri 26 Feb 2027", "Full paper submission");
  expect(dates(full + row("Fri 5 Mar 2027", "Full paper submission"))).toEqual([]);
  expect(dates(full, "<title>CONF 2026</title><h1>Other events in 2027</h1>")).toEqual([]);
});
