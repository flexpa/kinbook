import type { ImportReport, Sex } from "@kinbook/core";
import { genId } from "@kinbook/database";
import type { Repositories } from "@kinbook/database";
import { readGedcom } from "@kinbook/gedcom";
import type { GedCitation, GedFamily, GedIndividual } from "@kinbook/gedcom";

/**
 * Load a GEDCOM file into the SQLite tree: people, families, events, places,
 * notes, sources and citations, and media records.
 *
 * Record ids are kept from the file (`@I12@` → `I12`) so a person can be
 * traced back to the export they came from. The import runs in one
 * transaction and refuses a tree that already has people: merging two trees
 * needs duplicate detection this does not attempt.
 */
export function importGedcom(repo: Repositories, text: string): ImportReport {
  const existing = repo.counts();
  if (existing.people > 0 || existing.families > 0) {
    throw new Error(
      `this tree already has ${existing.people} people and ${existing.families} families; ` +
        "import into a new, empty database (pass a new --db file)",
    );
  }

  const { doc, warnings, ignoredTags } = readGedcom(text);
  const report: ImportReport = {
    people: 0,
    families: 0,
    events: 0,
    sources: 0,
    citations: 0,
    media: 0,
    mediaLinks: 0,
    warnings,
    ignoredTags,
  };

  const id = (xref: string) => xref.replace(/^@|@$/g, "");
  const people = new Map<string, GedIndividual>(doc.individuals.map((i) => [i.xref, i]));
  const families = new Map<string, GedFamily>(doc.families.map((f) => [f.xref, f]));
  const sourceIds = new Set<string>();
  const mediaIds = new Set<string>();

  const cite = (c: GedCitation, owner: { eventId?: string; personId?: string }, seen?: Set<string>) => {
    if (!sourceIds.has(c.sourceXref)) {
      warnings.push(`citation of ${c.sourceXref}, which is not in the file`);
      return;
    }
    // Ancestry repeats the same citation on the NAME and on the record
    const key = `${c.sourceXref}\u0000${c.page ?? ""}`;
    if (seen?.has(key)) return;
    seen?.add(key);
    repo.addCitation({ sourceId: id(c.sourceXref), ...owner, page: c.page, quality: c.quality });
    report.citations++;
  };

  const addEvents = (
    events: GedIndividual["events"],
    attach: (ev: Parameters<Repositories["addEvent"]>[1]) => void,
  ) => {
    for (const e of events) {
      const eventId = genId("E");
      attach({
        id: eventId,
        type: e.type,
        date: e.date ?? null,
        place: e.place ? { name: e.place } : null,
        notes: e.notes?.length ? e.notes.join("\n\n") : null,
        value: e.value ?? null,
      });
      report.events++;
      const seen = new Set<string>();
      for (const c of e.citations ?? []) cite(c, { eventId }, seen);
    }
  };

  const linkMedia = (xrefs: string[] | undefined, to: { personId?: string; familyId?: string }, owner: string) => {
    for (const m of xrefs ?? []) {
      if (!mediaIds.has(m)) {
        warnings.push(`${owner} points to media ${m}, which is not in the file`);
      } else if (repo.linkMedia(id(m), to)) {
        report.mediaLinks++;
      } else {
        warnings.push(`media ${m} is linked to more than one record; kept only its first link (${owner} dropped)`);
      }
    }
  };

  repo.db.transaction(() => {
    for (const r of doc.repositories ?? []) repo.addRepository({ id: id(r.xref), name: r.name });

    for (const s of doc.sources ?? []) {
      repo.addSource({ id: id(s.xref), title: s.title, author: s.author, publication: s.publication, text: s.text });
      sourceIds.add(s.xref);
      report.sources++;
    }

    for (const m of doc.media ?? []) {
      repo.addMedia({ id: id(m.xref), fileRef: m.fileRef, mime: mimeOf(m.form), caption: m.title });
      mediaIds.add(m.xref);
      report.media++;
    }

    for (const p of doc.individuals) {
      const personId = id(p.xref);
      repo.addPerson({
        id: personId,
        names: p.names.map((n) => ({
          given: n.given,
          surname: n.surname,
          prefix: n.prefix ?? null,
          suffix: n.suffix ?? null,
        })),
        sex: sexOf(p.sex),
        notes: p.notes?.length ? p.notes.join("\n\n") : null,
      });
      report.people++;
      addEvents(p.events, (ev) => repo.addEvent(personId, ev));
      const seen = new Set<string>();
      for (const c of p.citations ?? []) cite(c, { personId }, seen);
      linkMedia(p.mediaXrefs, { personId }, p.xref);
    }

    for (const f of doc.families) {
      const { husband, wife, children } = membersOf(f, people, warnings);
      const familyId = id(f.xref);
      repo.addFamily({
        id: familyId,
        husbandId: husband ? id(husband) : null,
        wifeId: wife ? id(wife) : null,
        childrenIds: children.map(id),
        notes: f.notes?.length ? f.notes.join("\n\n") : null,
      });
      report.families++;
      addEvents(f.events, (ev) => repo.addFamilyEvent(familyId, ev));
      if (f.citations?.length) {
        // the schema cites events and people, not families
        warnings.push(`${f.xref}: ${f.citations.length} family-level citation(s) not kept (cite the marriage instead)`);
      }
      linkMedia(f.mediaXrefs, { familyId }, f.xref);
    }

    // pointers on people to families that do not exist
    for (const p of doc.individuals) {
      for (const ref of [...p.childFamilyXrefs, ...p.spouseFamilyXrefs]) {
        if (!families.has(ref)) warnings.push(`${p.xref} points to family ${ref}, which is not in the file`);
      }
    }
  })();

  return report;
}

/**
 * A family's members, reconciled from both sides of the GEDCOM links: the
 * FAM record's HUSB/WIFE/CHIL and the people's FAMS/FAMC. Exports disagree
 * with themselves more often than you would hope; a link stated on either
 * side is kept. A person who would be both spouse and child of one family —
 * their own ancestor — keeps only the spouse role.
 */
function membersOf(
  f: GedFamily,
  people: Map<string, GedIndividual>,
  warnings: string[],
): { husband: string | null; wife: string | null; children: string[] } {
  const known = (xref: string | null | undefined, role: string): string | null => {
    if (!xref) return null;
    if (people.has(xref)) return xref;
    warnings.push(`${f.xref}: ${role} ${xref} is not in the file`);
    return null;
  };

  let husband = known(f.husbandXref, "husband");
  let wife = known(f.wifeXref, "wife");
  const children = new Set<string>();
  for (const c of f.childXrefs) {
    const k = known(c, "child");
    if (k) children.add(k);
  }

  for (const p of people.values()) {
    if (p.spouseFamilyXrefs.includes(f.xref) && p.xref !== husband && p.xref !== wife) {
      const sex = sexOf(p.sex);
      if (!husband && sex !== "female") husband = p.xref;
      else if (!wife && sex !== "male") wife = p.xref;
      else warnings.push(`${p.xref} names ${f.xref} as a spouse family, but it already has two spouses`);
    }
    if (p.childFamilyXrefs.includes(f.xref)) children.add(p.xref);
  }

  for (const spouse of [husband, wife]) {
    if (spouse && children.delete(spouse)) {
      warnings.push(`${spouse} is both a spouse and a child in ${f.xref}; kept as spouse`);
    }
  }
  return { husband, wife, children: [...children] };
}

function sexOf(s: string | undefined): Sex {
  switch ((s ?? "").toUpperCase().slice(0, 1)) {
    case "M": return "male";
    case "F": return "female";
    case "X":
    case "O": return "other"; // "O" is what our own export writes
    default: return "unknown";
  }
}

const MIME: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
  bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff", webp: "image/webp",
  pdf: "application/pdf", txt: "text/plain", mp3: "audio/mpeg", mp4: "video/mp4",
};

function mimeOf(form: string | null | undefined): string | null {
  if (!form) return null;
  const f = form.trim().toLowerCase();
  return f.includes("/") ? f : MIME[f] ?? f;
}