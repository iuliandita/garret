import { describe, expect, test } from "bun:test";
import { t } from "../src/i18n";
import { craftReportCsv, createCraftReport, knowledgeConsistency, type ReportOptions } from "../src/craft-report";

const options = (over: Partial<ReportOptions> = {}): ReportOptions => ({
  scope: "book", language: "en", quote_convention: "curly_double", watchlist: [],
  max_documents: 20, max_words: 20_000, max_findings: 100, ...over,
});

const body = (...paragraphs: { text: string; mark?: string }[][]): string => JSON.stringify({
  type: "doc", content: paragraphs.map((runs) => ({ type: "paragraph", content: runs.map((run) => ({
    type: "text", text: run.text, ...(run.mark ? { marks: [{ type: run.mark }] } : {}),
  })) })),
});

describe("bounded craft reports", () => {
  test("dialogue is counted in time that grows with the text", () => {
    const count = (times: number): [number, number] => {
      const run = createCraftReport(options({ quote_convention: "ascii_double", max_words: 200_000, max_findings: 1 }));
      const began = performance.now();
      run.add({ item_id: "s1", title: "Scene", rev: 1, body: body([{ text: '"hi," she said. "No one'.concat(' two" ').repeat(times) }]) });
      return [run.finish().metrics.dialogue_words, performance.now() - began];
    };
    expect(count(3)[0]).toBe(12);
    const [words, took] = count(16_000);
    expect(words).toBe(64_000);
    expect(took).toBeLessThan(2_000);
  });

  test("reports adjacent words, nearby repeated phrases and exact UTF-16 positions across marks", () => {
    const run = createCraftReport(options());
    expect(run.add({ item_id: "s1", title: "Scene", rev: 7, body: body([
      { text: "😀 one one ", mark: "em" },
      { text: "blue dark sea, blue dark sea." },
    ]) })).toBe(true);
    const report = run.finish();
    expect(report.findings.map((finding) => finding.kind)).toContain("adjacent_word");
    const repeated = report.findings.find((finding) => finding.kind === "repeated_phrase");
    expect(repeated?.matched).toBe("blue dark sea");
    expect(repeated?.from).toBe(27);
    expect(repeated?.rev).toBe(7);
    expect(report.metrics.paragraph_words).toEqual([8]);
    expect(report.metrics.english_readability).not.toBeNull();
  });

  test("atom boundaries preserve prose metrics without inventing repeated phrases or positions", () => {
    const report = createCraftReport(options({ watchlist: [{ text: "witched", mode: "literal" }] }));
    const content = JSON.stringify({ type: "doc", content: [
      { type: "paragraph", content: [
        { type: "text", text: "😀be" },
        { type: "endnote", attrs: { id: "0199ed16-8c00-7000-8000-000000000001", fmt: "text", body: "hidden words" } },
        { type: "text", text: "witched tail be witched tail" },
      ] }, { type: "scene_break" },
    ] });
    report.add({ item_id: "s", title: "Scene", rev: 1, body: content });
    const result = report.finish();
    expect(result.coverage.words).toBe(5);
    expect(result.metrics.paragraph_words).toEqual([5]);
    expect(result.findings.filter(finding => finding.kind === "repeated_phrase")).toEqual([]);
    expect(result.findings.filter(finding => finding.kind === "watchlist").map(finding => finding.from)).toEqual([6, 22]);
  });

  test("distinguishes literal and folded watchlist terms without cutting a surrogate or expanded fold", () => {
    const run = createCraftReport(options({ watchlist: [
      { text: "İ", mode: "folded" }, { text: "İ", mode: "literal" },
    ] }));
    run.add({ item_id: "s1", title: "Scene", rev: 1, body: body([{ text: "😀 İ and i̇" }]) });
    const matches = run.finish().findings.filter((finding) => finding.kind === "watchlist");
    expect(matches.filter((finding) => finding.term === "İ").length).toBe(3);
    expect(matches.map((finding) => finding.from)).toContain(4);
    expect(matches.every((finding) => finding.to > finding.from)).toBe(true);
    const partial = createCraftReport(options({ watchlist: [{ text: "i", mode: "folded" }] }));
    partial.add({ item_id: "s2", title: "Partial", rev: 1, body: body([{ text: "İ" }]) });
    expect(partial.finish().findings).toEqual([]);
  });

  test.each([
    ["“outside “inside words” end” “real words”", 2, 1],
    ["“one” “two", 1, 1],
    ["“a “b” c “d” e” then “f”", 1, 2],
    ["„Guten Morgen“, sagte sie. „Ja.“", 3, 0],
    ["„Dzień dobry” i „tak", 2, 1],
    ["»Guten Morgen«, sagte sie. «Oui», dit-il.", 3, 0],
    ["„Er sagte »nein« dazu.“", 4, 0],
    ["„a „b“ c“ dann „d“", 1, 1],
  ])("nested quotations are uncertain, not dialogue: %s", (text, words, uncertain) => {
    const run = createCraftReport(options({ quote_convention: "curly_double" }));
    run.add({ item_id: "s1", title: "Scene", rev: 1, body: body([{ text }]) });
    const { dialogue_words, unmatched_quotes } = run.finish().metrics;
    expect([dialogue_words, unmatched_quotes]).toEqual([words, uncertain]);
  });

  test("states quotation ambiguity and refuses English readability for another manuscript language", () => {
    const run = createCraftReport(options({ language: "de", quote_convention: "ascii_double" }));
    run.add({ item_id: "s1", title: "Szene", rev: 1, body: body([{ text: '"Hallo" hier "offen. Dr. X.' }]) });
    const report = run.finish();
    expect(report.metrics.dialogue_words).toBe(1);
    expect(report.metrics.unmatched_quotes).toBe(1);
    expect(report.metrics.english_readability).toBeNull();
    expect(report.definitions.sentences).toContain("abbreviations can be miscounted");
  });

  test("caps work and quotes formula-leading CSV cells while JSON values stay exact", () => {
    const run = createCraftReport(options({ max_documents: 1, max_words: 5, max_findings: 1,
      watchlist: [{ text: "=SUM(1)", mode: "literal" }] }));
    expect(run.add({ item_id: "=scene", title: "=Title", rev: 1,
      body: body([{ text: "=SUM(1) one one." }]) })).toBe(false);
    expect(run.add({ item_id: "s2", title: "Other", rev: 1, body: body([{ text: "other" }]) })).toBe(false);
    const report = run.finish();
    expect(report.sources[0]?.title).toBe("=Title");
    expect(craftReportCsv(report)).toContain("'=scene");
    expect(craftReportCsv(report)).toContain("'=SUM(1)");
    expect(JSON.stringify(report)).toContain('"title":"=Title"');
  });

  test("reports retained unavailable links, missing originals, alias collisions and untagged entries", () => {
    expect(knowledgeConsistency({ links: [], cast: [], appearances: {}, resources: [
      { title: "a", available: false, removed_at: 1 }, { title: "b", available: false, removed_at: null }, { title: "c", available: true, removed_at: 1 },
    ] }).map((row) => [row.caption, row.detail])).toEqual([["a", t("craft.removed-missing")], ["b", t("craft.missing")]]);
    const found = knowledgeConsistency({
      links: [{ source_caption: "Ada", target_caption: "Old note", source_available: true, target_available: false }],
      resources: [{ title: "Map", available: false, removed_at: null }],
      cast: [
        { id: "a", name: "Ada", aliases: ["Captain"] },
        { id: "b", name: "Bela", aliases: ["captain"] },
      ],
      appearances: { scene: ["a"] },
    });
    const accents = knowledgeConsistency({ links: [], resources: [], appearances: { scene: ["a", "b"] },
      cast: [{ id: "a", name: "Ada", aliases: ["Jos\u00e9", "O'Neil"] }, { id: "b", name: "Bela", aliases: ["Jose\u0301", "O\u2019Neil"] }] });
    expect(accents.map((finding) => finding.kind)).toEqual(["alias_collision", "alias_collision"]);
    expect(found.map((finding) => finding.kind)).toEqual([
      "unavailable_link", "missing_resource", "unused_entry", "alias_collision",
    ]);
    expect(found[0]?.detail).toBe("Old note");
    expect(found.every((finding) => finding.caption.length > 0)).toBe(true);
  });
});

test("an excerpt never ends or begins in the middle of a character", () => {
  const report = createCraftReport(options());
  // The emoji straddle both ends of the 35 units kept around the second word.
  report.add({ item_id: "s1", title: "Scene", rev: 1, body: body([{ text: "😀" + ".".repeat(30) + "one one" + ".".repeat(34) + "😀" }]) });
  const excerpt = report.finish().findings[0]!.excerpt;
  expect(excerpt).not.toMatch(/\p{Surrogate}/u);
  expect(excerpt.startsWith("😀") && excerpt.endsWith("😀")).toBe(true);
});

test.each(["‘yes yes’", "'yes yes'", "yes yes-", "well-read well-read", "O'Neil O'Neil"])("the repeat in %s is found", (text) => {
  const report = createCraftReport(options());
  report.add({ item_id: "s1", title: "Scene", rev: 1, body: body([{ text }]) });
  const found = report.finish();
  expect(found.findings.map((finding) => finding.kind)).toEqual(["adjacent_word"]);
  expect(found.coverage.words).toBe(2);
});
