import { test, expect } from "bun:test";
import { parseGedcomDate, readGedcom } from "../src/read";
import { toGedcom55 } from "../src/index";

const head = "0 HEAD\n1 GEDC\n2 VERS 5.5.1\n1 CHAR UTF-8\n";

test("standard and hand-typed dates parse to structured dates", () => {
  const d = (s: string) => {
    const g = parseGedcomDate(s)!;
    return [g.qualifier, g.year, g.month, g.day, g.text];
  };
  expect(d("5 FEB 1900")).toEqual(["exact", 1900, 2, 5, null]);
  expect(d("5 Feb.1900")).toEqual(["exact", 1900, 2, 5, null]);
  expect(d("June 5, 1920")).toEqual(["exact", 1920, 6, 5, null]);
  expect(d("Sept 1850")).toEqual(["exact", 1850, 9, null, null]);
  expect(d("1850")).toEqual(["exact", 1850, null, null, null]);
  expect(d("ABT 1850")).toEqual(["about", 1850, null, null, null]);
  expect(d("Abt. 1850")).toEqual(["about", 1850, null, null, null]);
  expect(d("CAL 1850")).toEqual(["about", 1850, null, null, null]);
  expect(d("EST 1850")).toEqual(["about", 1850, null, null, null]);
  expect(d("Bef. 3 Sep 1900")).toEqual(["before", 1900, 9, 3, null]);
  expect(d("Prior To 1910")).toEqual(["before", 1910, null, null, null]);
  expect(d("After 1900")).toEqual(["after", 1900, null, null, null]);
  expect(d("1900-02-05")).toEqual(["exact", 1900, 2, 5, null]);
  expect(d("09/28/1989")).toEqual(["exact", 1989, 9, 28, null]);
  expect(parseGedcomDate("")).toBeNull();
});

test("dates that do not parse keep their wording and a sortable year", () => {
  for (const [raw, year] of [
    ["2007-2020", 2007],
    ["BET 1900 AND 1910", 1900],
    ["Dec 1753 or Oct", 1753],
    ["06/07/1990", 1990], // day and month could be either way round
    ["9 Feb", null],
  ] as const) {
    const g = parseGedcomDate(raw)!;
    expect(g.text).toBe(raw);
    expect(g.year).toBe(year);
  }
});

test("a non-gregorian calendar escape is recorded", () => {
  expect(parseGedcomDate("@#DJULIAN@ 1 JAN 1700")?.calendar).toBe("julian");
});

test("names, events, notes, citations and media pointers are read", () => {
  const { doc, warnings, ignoredTags } = readGedcom(
    head +
      [
        "0 @N1@ NOTE Shared note,",
        "1 CONC  joined",
        "1 CONT second line",
        "0 @I1@ INDI",
        "1 NAME John Quincy /Smith/ Jr.",
        "2 GIVN John Quincy",
        "2 SURN Smith",
        "2 NSFX Jr.",
        "2 SOUR @S1@",
        "1 NAME Jack /Smith/",
        "1 SEX M",
        "1 BIRT",
        "2 DATE 12 OCT 1920",
        "2 PLAC London, England",
        "2 SOUR @S1@",
        "3 PAGE Entry 42",
        "3 DATA",
        "4 WWW https://example.org/rec/42",
        "1 OCCU Shipwright",
        "1 EVEN",
        "2 TYPE Arrival",
        "2 DATE 1939",
        "1 BAPM",
        "2 DATE 1920",
        "1 _FUN Likes boats",
        "1 _APID 1,2::3",
        "1 NOTE @N1@",
        "1 OBJE @O1@",
        "1 FAMS @F1@",
        "0 @S1@ SOUR",
        "1 TITL England Births",
        "1 AUTH Registrar",
        "0 @O1@ OBJE",
        "1 FILE photo.jpg",
        "2 FORM jpg",
        "2 TITL Portrait",
        "0 TRLR",
      ].join("\n"),
  );

  const [john] = doc.individuals;
  expect(john?.names[0]).toEqual({ given: "John Quincy", surname: "Smith", prefix: null, suffix: "Jr." });
  expect(john?.names[1]?.given).toBe("Jack");
  expect(john?.sex).toBe("M");
  expect(john?.notes).toEqual(["Shared note, joined\nsecond line"]);
  expect(john?.mediaXrefs).toEqual(["@O1@"]);
  expect(john?.spouseFamilyXrefs).toEqual(["@F1@"]);
  expect(john?.citations).toEqual([{ sourceXref: "@S1@", page: null, quality: null }]);

  const birth = john?.events.find((e) => e.type === "birth");
  expect(birth?.place).toBe("London, England");
  expect(birth?.date?.month).toBe(10);
  expect(birth?.citations).toEqual([
    { sourceXref: "@S1@", page: "Entry 42\nhttps://example.org/rec/42", quality: null },
  ]);
  expect(john?.events.find((e) => e.type === "occupation")?.value).toBe("Shipwright");
  expect(john?.events.filter((e) => e.type === "custom").map((e) => e.value)).toEqual(["Arrival", "BAPM"]);

  // vendor tags with no date or place are counted, not guessed at
  expect(ignoredTags).toEqual({ _FUN: 1, _APID: 1 });
  expect(warnings).toEqual([]);

  expect(doc.sources).toEqual([
    { xref: "@S1@", title: "England Births", author: "Registrar", publication: null, text: null },
  ]);
  expect(doc.media).toEqual([{ xref: "@O1@", fileRef: "photo.jpg", form: "jpg", title: "Portrait" }]);
});

test("CRLF line endings, a BOM, and a stray broken line are tolerated", () => {
  const text =
    "﻿" +
    head.replace(/\n/g, "\r\n") +
    "0 @I1@ INDI\r\n1 NAME Ann /Lee/\r\n1 NOTE first\r\nsecond, on a raw newline\r\n0 TRLR\r\n";
  const { doc, warnings } = readGedcom(text);
  expect(doc.individuals[0]?.names[0]?.surname).toBe("Lee");
  expect(doc.individuals[0]?.notes).toEqual(["first\nsecond, on a raw newline"]);
  expect(warnings).toHaveLength(1);
});

test("a file without a HEAD record is rejected", () => {
  expect(() => readGedcom("0 @I1@ INDI\n1 NAME A /B/\n")).toThrow(/no HEAD/);
});

test("what the writer emits, the reader reads back", () => {
  const original = {
    individuals: [
      {
        xref: "@I1@",
        names: [{ given: "Ada", surname: "Byron" }],
        sex: "F",
        events: [{ type: "birth" as const, date: { qualifier: "about" as const, calendar: "gregorian" as const, year: 1815, month: 12, day: 10 }, place: "London" }],
        childFamilyXrefs: [],
        spouseFamilyXrefs: [],
      },
    ],
    families: [],
  };
  const { doc } = readGedcom(toGedcom55(original));
  const ada = doc.individuals[0]!;
  expect(ada.names[0]).toMatchObject({ given: "Ada", surname: "Byron" });
  expect(ada.events[0]).toMatchObject({ type: "birth", place: "London" });
  expect(ada.events[0]?.date).toMatchObject({ qualifier: "about", year: 1815, month: 12, day: 10 });
});

test("a name with a very long run of spaces is read quickly", () => {
  const gap = " ".repeat(100_000);
  const { doc } = readGedcom(`${head}0 @I1@ INDI\n1 NAME Ann${gap}Marie /Lee\n0 @I2@ INDI\n1 NAME Ann${gap}/Lee/ Jr.\n0 TRLR`);
  expect(doc.individuals[0]?.names[0]).toMatchObject({ given: `Ann${gap}Marie /Lee`, surname: "" });
  expect(doc.individuals[1]?.names[0]).toMatchObject({ given: "Ann", surname: "Lee", suffix: "Jr." });
}, 1000);
