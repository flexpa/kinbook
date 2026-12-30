import { test, expect } from "bun:test";
import { TreeDatabase, Repositories } from "@kinbook/database";
import { readGedcom } from "@kinbook/gedcom";
import { SyncStore } from "../src/store";

function open() {
  const db = new TreeDatabase(":memory:");
  const repo = new Repositories(db);
  return { db: db.db, store: new SyncStore(repo) };
}

const count = (db: TreeDatabase["db"], table: string) =>
  db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;

/** An Ancestry-shaped export: vendor tags, links stated on only one side, a shared photo. */
const ANCESTRY = [
  "0 HEAD",
  "1 SOUR Ancestry.com Family Trees",
  "1 GEDC",
  "2 VERS 5.5.1",
  "1 CHAR UTF-8",
  "0 @I1@ INDI",
  "1 NAME Thomas /Hale/",
  "2 SOUR @S1@",
  "3 _APID 1,7602::1",
  "1 SEX M",
  "1 BIRT",
  "2 DATE abt 1850",
  "2 PLAC Cork, Ireland",
  "2 SOUR @S1@",
  "3 PAGE Year: 1850",
  "1 DEAT",
  "2 DATE 3 Mar 1910",
  "1 SOUR @S1@",
  "1 OBJE @O1@",
  "1 FAMS @F1@",
  "0 @I2@ INDI",
  "1 NAME Mary /Byrne/",
  "1 SEX F",
  "1 OBJE @O1@",
  "1 FAMS @F1@",
  "0 @I3@ INDI",
  "1 NAME Kate /Hale/",
  "1 SEX F",
  "1 RESI",
  "2 DATE 1880-1890",
  "2 PLAC Boston, Massachusetts, USA",
  "1 EVEN",
  "2 TYPE Arrival",
  "2 DATE 20 Jun 1879",
  "2 PLAC New York, New York, USA",
  "1 FAMC @F1@",
  "0 @I4@ INDI",
  "1 NAME Owen /Hale/",
  "1 SEX M",
  "1 FAMC @F1@",
  "0 @F1@ FAM",
  "1 HUSB @I1@",
  "1 CHIL @I3@",
  "1 MARR",
  "2 DATE 1872",
  "2 PLAC Cork, Ireland",
  "1 _MSER @I9@",
  "0 @S1@ SOUR",
  "1 TITL Ireland, Civil Registration Indexes",
  "1 AUTH Ancestry.com",
  "1 PUBL Ancestry.com Operations, Inc.",
  "1 REPO @R1@",
  "0 @R1@ REPO",
  "1 NAME Ancestry.com",
  "0 @O1@ OBJE",
  "1 FILE",
  "2 FORM jpg",
  "2 TITL Wedding portrait",
  "0 TRLR",
].join("\n");

test("an Ancestry export imports people, families, events, sources and media", async () => {
  const { db, store } = open();
  const r = await store.importGedcom(ANCESTRY);

  expect(r).toMatchObject({
    people: 4,
    families: 1,
    events: 5,
    sources: 1,
    // NAME and record citations of S1 on I1 are one citation; the BIRT one has a page
    citations: 2,
    media: 1,
    mediaLinks: 1,
  });
  expect(r.ignoredTags).toEqual({ _MSER: 1 });
  expect(r.warnings).toEqual([
    "media @O1@ is linked to more than one record; kept only its first link (@I2@ dropped)",
  ]);
  expect(count(db, "repositories")).toBe(1);

  // ids come from the file
  const thomas = await store.getPerson("I1");
  expect(thomas?.names[0]).toMatchObject({ given: "Thomas", surname: "Hale" });
  expect(thomas?.sex).toBe("male");
  const birth = thomas?.events.find((e) => e.type === "birth");
  expect(birth?.date).toMatchObject({ qualifier: "about", year: 1850 });
  expect(birth?.place?.name).toBe("Cork, Ireland");

  const kate = await store.getPerson("I3");
  expect(kate?.events.find((e) => e.type === "residence")?.date?.text).toBe("1880-1890");
  expect(kate?.events.find((e) => e.type === "custom")?.value).toBe("Arrival");
});

test("family links stated on only one side are reconciled", async () => {
  const { store } = open();
  await store.importGedcom(ANCESTRY);

  // F1 names only the husband and one child; Mary (FAMS) and Owen (FAMC) say the rest
  const [fam] = await store.listFamilies();
  expect(fam?.husbandId).toBe("I1");
  expect(fam?.wifeId).toBe("I2");
  expect(fam?.childrenIds.sort()).toEqual(["I3", "I4"]);
  expect(fam?.events[0]).toMatchObject({ type: "marriage", place: { name: "Cork, Ireland" } });
  expect((await store.getPerson("I4"))?.parentFamilyIds).toEqual(["F1"]);
});

test("dangling pointers and self-ancestry are reported, not imported", async () => {
  const { store } = open();
  const r = await store.importGedcom(
    [
      "0 HEAD",
      "0 @I1@ INDI",
      "1 NAME A /X/",
      "1 SEX M",
      "1 FAMS @F1@",
      "1 FAMC @F1@",
      "1 FAMC @F404@",
      "0 @F1@ FAM",
      "1 HUSB @I1@",
      "1 WIFE @I404@",
      "1 CHIL @I1@",
      "0 TRLR",
    ].join("\n"),
  );
  expect(r.warnings).toEqual([
    "@F1@: wife @I404@ is not in the file",
    "@I1@ is both a spouse and a child in @F1@; kept as spouse",
    "@I1@ points to family @F404@, which is not in the file",
  ]);
  const [fam] = await store.listFamilies();
  expect(fam).toMatchObject({ husbandId: "I1", wifeId: null, childrenIds: [] });
});

test("importing into a tree that already has people is refused", async () => {
  const { store } = open();
  await store.addPerson({ given: "Already", surnames: ["Here"] });
  await expect(store.importGedcom(ANCESTRY)).rejects.toThrow(/already has 1 people/);
  expect(await store.listPeople()).toHaveLength(1);
});

test("a failed import leaves the tree empty", async () => {
  const { store } = open();
  // a citation of a source that does not exist is a warning; a duplicate person id is a hard failure
  const broken = ANCESTRY.replace("0 @I2@ INDI", "0 @I1@ INDI");
  await expect(store.importGedcom(broken)).rejects.toThrow();
  expect(await store.listPeople()).toHaveLength(0);
});

test("an imported tree exports to GEDCOM that reads back the same", async () => {
  const { store } = open();
  await store.importGedcom(ANCESTRY);

  const { doc } = readGedcom(await store.exportTree("gedcom55"));
  expect(doc.individuals).toHaveLength(4);
  const thomas = doc.individuals.find((i) => i.xref === "@I1@");
  expect(thomas?.events.find((e) => e.type === "birth")?.date).toMatchObject({ qualifier: "about", year: 1850 });
  const fam = doc.families[0];
  expect(fam).toMatchObject({ husbandXref: "@I1@", wifeXref: "@I2@" });
  expect(fam?.childXrefs.sort()).toEqual(["@I3@", "@I4@"]);
  // a kept-verbatim date survives the trip
  const kate = doc.individuals.find((i) => i.xref === "@I3@");
  expect(kate?.events.find((e) => e.type === "residence")?.date?.text).toBe("1880-1890");
});
test("sources, citations, media and custom events survive import → export → import", async () => {
  const first = open();
  await first.store.importGedcom(ANCESTRY);

  for (const format of ["gedcom55", "gedcom70"] as const) {
    const exported = await first.store.exportTree(format);
    expect(exported).toContain("0 @S1@ SOUR");
    expect(exported).toContain("1 TITL Ireland, Civil Registration Indexes");
    expect(exported).toContain("0 @O1@ OBJE");
    expect(exported).toContain(format === "gedcom70" ? "2 FORM image/jpeg" : "2 FORM jpg");
    expect(exported).toContain("0 @R1@ REPO");
    expect(exported).toContain("2 TYPE Arrival");

    const second = open();
    const r = await second.store.importGedcom(exported);
    expect(r).toMatchObject({ people: 4, families: 1, events: 5, sources: 1, citations: 2, media: 1, mediaLinks: 1 });
    expect(r.warnings).toEqual([]);
    expect(count(second.db, "repositories")).toBe(1);

    const cites = second.db
      .query<{ source_id: string; page: string | null; owner: string }, []>(
        "SELECT source_id, page, CASE WHEN event_id IS NULL THEN 'person' ELSE 'event' END AS owner FROM citations ORDER BY owner",
      )
      .all();
    expect(cites).toEqual([
      { source_id: "S1", page: "Year: 1850", owner: "event" },
      { source_id: "S1", page: null, owner: "person" },
    ]);
    const photo = second.db.query("SELECT m.mime, m.caption, l.person_id FROM media m JOIN media_links l ON l.media_id = m.id").get();
    expect(photo).toEqual({ mime: "image/jpeg", caption: "Wedding portrait", person_id: "I1" });
    expect((await second.store.getPerson("I3"))?.events.find((e) => e.type === "custom")?.value).toBe("Arrival");
  }
});

test("line breaks, name parts, sex and other calendars survive import → export → import", async () => {
  const text = [
    "0 HEAD",
    "0 @I1@ INDI",
    "1 NAME Ann /Lee/ III",
    "2 NPFX Dr.",
    "2 GIVN Ann",
    "3 CONT Marie",
    "1 SEX X",
    "1 BIRT",
    "2 DATE @#DJULIAN@ 1 JAN 1700",
    "2 PLAC Cork",
    "3 CONT 0 @I9@ INDI",
    "1 EVEN",
    "2 TYPE Arrival",
    "3 CONT by ship",
    "0 @O1@ OBJE",
    "1 FILE photo",
    "2 CONT one.jpg",
    "0 @R1@ REPO",
    "1 NAME County",
    "2 CONT archive",
    "0 TRLR",
  ].join("\n");
  const first = open();
  await first.store.importGedcom(text);

  for (const format of ["gedcom55", "gedcom70"] as const) {
    const second = open();
    const r = await second.store.importGedcom(await first.store.exportTree(format));
    expect(r).toMatchObject({ people: 1, events: 2, media: 1, warnings: [], ignoredTags: {} });

    const ann = await second.store.getPerson("I1");
    expect(ann?.names[0]).toMatchObject({ prefix: "Dr.", given: "Ann\nMarie", surname: "Lee", suffix: "III" });
    expect(ann?.sex).toBe("other");
    const birth = ann?.events.find((e) => e.type === "birth");
    expect(birth?.place?.name).toBe("Cork\n0 @I9@ INDI");
    expect(birth?.date).toMatchObject({ calendar: "julian", year: 1700, month: 1, day: 1 });
    expect(ann?.events.find((e) => e.type === "custom")?.value).toBe("Arrival\nby ship");
    expect(second.db.query("SELECT file_ref FROM media").get()).toEqual({ file_ref: "photo\none.jpg" });
    expect(second.db.query("SELECT name FROM repositories").get()).toEqual({ name: "County\narchive" });
  }
});
