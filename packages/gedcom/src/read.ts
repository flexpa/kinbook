import type { EventType, GenDate } from "@kinbook/core";
import type {
  GedCitation,
  GedEvent,
  GedFamily,
  GedIndividual,
  GedMedia,
  GedName,
  GedNode,
  GedRepository,
  GedSource,
  GedcomDocument,
} from "./model";
import { node } from "./model";

/**
 * Read a GEDCOM file (5.5, 5.5.1, 5.5.5 or 7.0, as exported by Ancestry,
 * FamilySearch, Gramps, and the like) into the dialect-agnostic document.
 *
 * This is the import side of the codec. Unlike `parse`, it is lenient: real
 * exports carry vendor tags, free-text dates, and the odd broken line, and a
 * reader that throws on them is no use for bringing an existing tree in.
 * Anything it cannot place is reported in `warnings` rather than dropped
 * silently.
 */
export interface ReadResult {
  doc: GedcomDocument;
  warnings: string[];
  /** count of level-1 tags on INDI/FAM records the reader does not map, by tag */
  ignoredTags: Record<string, number>;
}

export function readGedcom(text: string): ReadResult {
  const warnings: string[] = [];
  const roots = parseLenient(text, warnings);

  if (!roots.some((r) => r.tag === "HEAD")) {
    throw new Error("not a GEDCOM file: no HEAD record");
  }

  const ignoredTags: Record<string, number> = {};
  const ignore = (tag: string) => {
    ignoredTags[tag] = (ignoredTags[tag] ?? 0) + 1;
  };

  // shared NOTE records (`0 @N1@ NOTE ...`), resolved wherever they are cited
  const sharedNotes = new Map<string, string>();
  for (const r of roots) {
    if (r.tag === "NOTE" && r.xref) sharedNotes.set(r.xref, textOf(r));
  }

  const ctx: Ctx = { sharedNotes, inlineSources: [], warnings, ignore };

  const individuals: GedIndividual[] = [];
  const families: GedFamily[] = [];
  const sources: GedSource[] = [];
  const media: GedMedia[] = [];
  const repositories: GedRepository[] = [];
  let submitter: string | undefined;

  for (const r of roots) {
    switch (r.tag) {
      case "INDI":
        if (r.xref) individuals.push(readIndividual(r, ctx));
        else warnings.push(`line ${r.line}: INDI record without an xref, skipped`);
        break;
      case "FAM":
        if (r.xref) families.push(readFamily(r, ctx));
        else warnings.push(`line ${r.line}: FAM record without an xref, skipped`);
        break;
      case "SOUR":
        if (r.xref) sources.push(readSource(r, ctx));
        break;
      case "OBJE":
        if (r.xref) media.push(readMedia(r));
        break;
      case "REPO":
        if (r.xref) repositories.push({ xref: r.xref, name: valueOf(r, "NAME") });
        break;
      case "SUBM":
        submitter = valueOf(r, "NAME") ?? undefined;
        break;
    }
  }

  return {
    doc: {
      submitter,
      individuals,
      families,
      sources: [...sources, ...ctx.inlineSources],
      media,
      repositories,
    },
    warnings,
    ignoredTags,
  };
}

// ── Lines ────────────────────────────────────────────────────────────────────

const LINE = /^\s*(\d+)\s+(?:(@[^@\s]+@)\s+)?([A-Za-z0-9_]+)(?: (.*))?$/s;

/**
 * Build the node forest. Keeps value whitespace intact (CONC joins depend
 * on it) and treats a line that is not a GEDCOM line as a stray newline
 * inside the previous value, which is how most broken exports go wrong.
 */
function parseLenient(text: string, warnings: string[]): GedNode[] {
  const lines = text.replace(/^﻿/, "").split(/\r\n|\r|\n/);
  const roots: GedNode[] = [];
  const stack: GedNode[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (raw.trim() === "") continue;

    const m = LINE.exec(raw);
    if (!m) {
      const prev = stack[stack.length - 1];
      if (prev) {
        prev.value = (prev.value ?? "") + "\n" + raw;
        warnings.push(`line ${i + 1}: not a GEDCOM line, joined to the line before`);
        continue;
      }
      throw new Error(`line ${i + 1}: not a GEDCOM line: ${raw.slice(0, 80)}`);
    }

    const n = node(Number(m[1]), m[3]!.toUpperCase(), m[4] ?? null, m[2] ?? null);
    n.line = i + 1;

    while (stack.length && stack[stack.length - 1]!.level >= n.level) stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(n);
    else roots.push(n);
    stack.push(n);
  }
  return roots;
}

/** A value with its CONC / CONT continuation lines joined. */
export function textOf(n: GedNode): string {
  let s = n.value ?? "";
  for (const c of n.children) {
    if (c.tag === "CONC") s += c.value ?? "";
    else if (c.tag === "CONT") s += "\n" + (c.value ?? "");
  }
  return s;
}

function first(n: GedNode, tag: string): GedNode | undefined {
  return n.children.find((c) => c.tag === tag);
}

function valueOf(n: GedNode, tag: string): string | null {
  const c = first(n, tag);
  if (!c) return null;
  const v = textOf(c).trim();
  return v === "" ? null : v;
}

function isPointer(v: string | null): v is string {
  return v != null && /^@[^@\s]+@$/.test(v.trim());
}

// ── Records ──────────────────────────────────────────────────────────────────

interface Ctx {
  sharedNotes: Map<string, string>;
  inlineSources: GedSource[];
  warnings: string[];
  ignore: (tag: string) => void;
}

/** Event tags with a direct Kinbook type. */
const EVENT_TYPES: Record<string, EventType> = {
  BIRT: "birth",
  DEAT: "death",
  BURI: "burial",
  MARR: "marriage",
  DIV: "divorce",
  RESI: "residence",
  CENS: "census",
  IMMI: "immigration",
  OCCU: "occupation",
};

/**
 * Event and attribute tags kept as type "custom", with the tag in `value`
 * so nothing is lost. EVEN uses its TYPE instead.
 */
const CUSTOM_EVENT_TAGS = new Set([
  "ADOP", "BAPM", "BARM", "BASM", "BLES", "CHR", "CHRA", "CONF", "CREM",
  "EMIG", "FCOM", "GRAD", "NATU", "ORDN", "PROB", "RETI", "WILL", "EVEN",
  "ANUL", "DIVF", "ENGA", "MARB", "MARC", "MARL", "MARS",
  "CAST", "DSCR", "EDUC", "IDNO", "NATI", "NCHI", "NMR", "PROP", "RELI",
  "SSN", "TITL", "FACT",
]);

function readIndividual(r: GedNode, ctx: Ctx): GedIndividual {
  const indi: GedIndividual = {
    xref: r.xref!,
    names: [],
    events: [],
    notes: [],
    childFamilyXrefs: [],
    spouseFamilyXrefs: [],
    citations: [],
    mediaXrefs: [],
  };

  for (const c of r.children) {
    switch (c.tag) {
      case "NAME":
        indi.names.push(readName(c));
        // a citation on the NAME is evidence for the person
        for (const s of c.children) if (s.tag === "SOUR") indi.citations!.push(readCitation(s, ctx));
        break;
      case "SEX":
        indi.sex = (c.value ?? "").trim().toUpperCase() || undefined;
        break;
      case "FAMC":
        if (isPointer(c.value)) indi.childFamilyXrefs.push(c.value.trim());
        break;
      case "FAMS":
        if (isPointer(c.value)) indi.spouseFamilyXrefs.push(c.value.trim());
        break;
      case "NOTE":
        pushNote(indi.notes!, c, ctx);
        break;
      case "SOUR":
        indi.citations!.push(readCitation(c, ctx));
        break;
      case "OBJE":
        if (isPointer(c.value)) indi.mediaXrefs!.push(c.value.trim());
        else ctx.ignore(c.tag);
        break;
      default: {
        const ev = readEvent(c, ctx);
        if (ev) indi.events.push(ev);
        else ctx.ignore(c.tag);
      }
    }
  }
  return indi;
}

function readFamily(r: GedNode, ctx: Ctx): GedFamily {
  const fam: GedFamily = {
    xref: r.xref!,
    husbandXref: null,
    wifeXref: null,
    childXrefs: [],
    events: [],
    notes: [],
    citations: [],
    mediaXrefs: [],
  };

  for (const c of r.children) {
    switch (c.tag) {
      case "HUSB":
        if (isPointer(c.value)) fam.husbandXref = c.value.trim();
        break;
      case "WIFE":
        if (isPointer(c.value)) fam.wifeXref = c.value.trim();
        break;
      case "CHIL":
        if (isPointer(c.value)) fam.childXrefs.push(c.value.trim());
        break;
      case "NOTE":
        pushNote(fam.notes!, c, ctx);
        break;
      case "SOUR":
        fam.citations!.push(readCitation(c, ctx));
        break;
      case "OBJE":
        if (isPointer(c.value)) fam.mediaXrefs!.push(c.value.trim());
        else ctx.ignore(c.tag);
        break;
      default: {
        const ev = readEvent(c, ctx);
        if (ev) fam.events.push(ev);
        else ctx.ignore(c.tag);
      }
    }
  }
  return fam;
}

function readName(n: GedNode): GedName {
  const raw = textOf(n).trim();
  // "Given Names /Surname/ Suffix"; without both slashes it is all given name
  const parts = raw.split("/");
  const hasSurname = parts.length > 2;
  const given = valueOf(n, "GIVN") ?? (hasSurname ? parts[0]! : raw).trim();
  const surname = valueOf(n, "SURN") ?? (hasSurname ? parts[1]! : "").trim();
  const suffix = valueOf(n, "NSFX") ?? (parts.slice(2).join("/").trim() || null);
  const prefix = valueOf(n, "NPFX");
  return { given, surname, prefix, suffix };
}

function readEvent(n: GedNode, ctx: Ctx): GedEvent | null {
  const mapped = EVENT_TYPES[n.tag];
  if (!mapped && !CUSTOM_EVENT_TAGS.has(n.tag) && !n.tag.startsWith("_")) return null;
  // vendor `_TAG` facts only count when they look like events
  if (!mapped && n.tag.startsWith("_") && !first(n, "DATE") && !first(n, "PLAC")) return null;

  const lineValue = textOf(n).trim();
  let value: string | null;
  if (mapped) {
    // "Y" just asserts the event happened (`1 DEAT Y`)
    value = lineValue && lineValue !== "Y" ? lineValue : null;
  } else if (n.tag === "EVEN" || n.tag === "FACT") {
    const type = valueOf(n, "TYPE");
    value = [type, lineValue].filter(Boolean).join(": ") || n.tag;
  } else {
    value = lineValue && lineValue !== "Y" ? `${n.tag}: ${lineValue}` : n.tag;
  }

  const ev: GedEvent = {
    type: mapped ?? "custom",
    date: null,
    place: null,
    notes: [],
    value,
    citations: [],
  };

  for (const c of n.children) {
    switch (c.tag) {
      case "DATE":
        ev.date = parseGedcomDate(textOf(c));
        break;
      case "PLAC": {
        const p = textOf(c).trim();
        if (p) ev.place = p;
        break;
      }
      case "NOTE":
        pushNote(ev.notes!, c, ctx);
        break;
      case "SOUR":
        ev.citations!.push(readCitation(c, ctx));
        break;
      case "TYPE":
        // a typed MARR/RESI keeps its type alongside any value
        if (mapped) ev.value = [ev.value, textOf(c).trim()].filter(Boolean).join(" — ") || null;
        break;
    }
  }
  if (ev.notes!.length === 0) delete ev.notes;
  return ev;
}

function pushNote(into: string[], n: GedNode, ctx: Ctx): void {
  const v = (n.value ?? "").trim();
  if (isPointer(v)) {
    const shared = ctx.sharedNotes.get(v);
    if (shared != null) into.push(shared);
    else ctx.warnings.push(`line ${n.line}: NOTE ${v} points to no NOTE record`);
    return;
  }
  const t = textOf(n);
  if (t.trim()) into.push(t);
}

function readCitation(n: GedNode, ctx: Ctx): GedCitation {
  const v = (n.value ?? "").trim();
  let sourceXref: string;
  if (isPointer(v)) {
    sourceXref = v;
  } else {
    // GEDCOM 5.5 inline source: the text is the source itself
    sourceXref = `@SINLINE${ctx.inlineSources.length + 1}@`; // letters and digits only, per the xref grammar
    ctx.inlineSources.push({ xref: sourceXref, title: textOf(n).trim() || "(untitled source)", text: valueOf(n, "TEXT") });
  }

  const parts: string[] = [];
  const page = valueOf(n, "PAGE");
  if (page) parts.push(page);
  const data = first(n, "DATA");
  if (data) {
    for (const d of data.children) {
      if (d.tag === "WWW") {
        const url = textOf(d).trim();
        if (url && !page?.includes(url)) parts.push(url);
      } else if (d.tag === "TEXT") {
        const t = textOf(d).trim();
        if (t) parts.push(t);
      }
    }
  }
  return {
    sourceXref,
    page: parts.length ? parts.join("\n") : null,
    quality: valueOf(n, "QUAY"),
  };
}

function readSource(r: GedNode, ctx: Ctx): GedSource {
  const notes: string[] = [];
  for (const c of r.children) if (c.tag === "NOTE") pushNote(notes, c, ctx);
  const text = [valueOf(r, "TEXT"), ...notes].filter(Boolean).join("\n\n");
  return {
    xref: r.xref!,
    title: valueOf(r, "TITL") ?? valueOf(r, "ABBR"),
    author: valueOf(r, "AUTH"),
    publication: valueOf(r, "PUBL"),
    text: text || null,
  };
}

function readMedia(r: GedNode): GedMedia {
  const file = first(r, "FILE");
  const fileRef = file ? textOf(file).trim() || null : null;
  const form = (file && valueOf(file, "FORM")) ?? valueOf(r, "FORM");
  const title = (file && valueOf(file, "TITL")) ?? valueOf(r, "TITL");
  const description = valueOf(r, "_DSCR");
  return {
    xref: r.xref!,
    fileRef,
    form,
    title: [title, description].filter(Boolean).join("\n") || null,
  };
}

// ── Dates ────────────────────────────────────────────────────────────────────

const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

function monthOf(word: string): number | null {
  const w = word.toLowerCase().replace(/\.$/, "");
  if (w.length < 3) return null;
  const i = MONTH_NAMES.findIndex((m) => m.startsWith(w) || (w === "sept" && m === "september"));
  return i === -1 ? null : i + 1;
}

const QUALIFIERS: Array<[RegExp, GenDate["qualifier"]]> = [
  // longest spelling first, and a "." or space must follow, so "cal" is not read as "ca"
  [/^(?:about|abt|circa|calculated|cal|ca|c|estimated|est)(?:\.\s*|\s+)/i, "about"],
  [/^(?:before|bef|prior to)(?:\.\s*|\s+)/i, "before"],
  [/^(?:after|aft)(?:\.\s*|\s+)/i, "after"],
];

/**
 * Parse a GEDCOM DATE value, strictly or as people actually type them
 * ("June 5, 1920", "Abt. 1850", "5 Feb.1900"). A date that parses fully is
 * stored structured and re-exported in canonical form. Anything else —
 * ranges, periods, "1900 or 1901" — keeps its original wording in `text`
 * (which the writers emit verbatim) with the first year pulled out for
 * sorting and display.
 */
export function parseGedcomDate(raw: string): GenDate | null {
  let s = raw.trim().replace(/\s+/g, " ");
  if (!s) return null;

  let calendar: GenDate["calendar"] = "gregorian";
  const esc = /^@#D([A-Z ]+)@\s*/.exec(s);
  if (esc) {
    const cal = esc[1]!.trim();
    calendar =
      cal === "JULIAN" ? "julian"
      : cal === "HEBREW" ? "hebrew"
      : cal === "FRENCH R" ? "french-republican"
      : cal === "GREGORIAN" ? "gregorian"
      : "unknown";
    s = s.slice(esc[0].length);
  }

  let qualifier: GenDate["qualifier"] = "exact";
  for (const [re, q] of QUALIFIERS) {
    const m = re.exec(s);
    if (m) {
      qualifier = q;
      s = s.slice(m[0].length);
      break;
    }
  }

  const structured = (year: number, month: number | null, day: number | null): GenDate | null => {
    if (month != null && (month < 1 || month > 12)) return null;
    if (day != null && (day < 1 || day > 31)) return null;
    // the writers emit no calendar, so other calendars keep their wording
    const text = calendar === "gregorian" ? null : raw.trim().replace(/\s+/g, " ");
    return { qualifier, calendar, year, month, day, text };
  };

  let m: RegExpExecArray | null;
  let out: GenDate | null = null;
  // 5 FEB 1900 · 5 Feb. 1900 · 5 Feb.1900 · 5-Feb-1900
  if ((m = /^(\d{1,2})[ \-]?([A-Za-z]+)\.?[ ,\-]*(\d{3,4})$/.exec(s))) {
    const month = monthOf(m[2]!);
    if (month) out = structured(Number(m[3]), month, Number(m[1]));
  }
  // February 5, 1900 · Feb 5 1900
  else if ((m = /^([A-Za-z]+)\.? (\d{1,2}),? (\d{3,4})$/.exec(s))) {
    const month = monthOf(m[1]!);
    if (month) out = structured(Number(m[3]), month, Number(m[2]));
  }
  // FEB 1900 · February, 1900
  else if ((m = /^([A-Za-z]+)\.?,? (\d{3,4})$/.exec(s))) {
    const month = monthOf(m[1]!);
    if (month) out = structured(Number(m[2]), month, null);
  }
  // 1900
  else if ((m = /^(\d{3,4})$/.exec(s))) {
    out = structured(Number(m[1]), null, null);
  }
  // 1900-02-05 · 1900-02
  else if ((m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(s))) {
    out = structured(Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : null);
  }
  // 09/28/1989 — only when one side is over 12, so day and month cannot be swapped
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a <= 12 && b > 12) out = structured(Number(m[3]), a, b);
    else if (a > 12 && b <= 12) out = structured(Number(m[3]), b, a);
  }
  if (out) return out;

  // keep the wording; pull a year out for sorting
  const year = /\b(\d{4})\b/.exec(s) ?? /\b(\d{3})\b/.exec(s);
  return {
    qualifier,
    calendar,
    year: year ? Number(year[1]) : null,
    month: null,
    day: null,
    text: raw.trim().replace(/\s+/g, " "),
  };
}