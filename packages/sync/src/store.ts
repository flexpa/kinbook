import type {
  AddFamilyInput,
  AddPersonInput,
  ExportFormat,
  Family,
  ImportReport,
  Person,
  SearchResult,
  TreeStore,
  UpdatePersonInput,
} from "@kinbook/core";
import { genId } from "@kinbook/database";
import type { Repositories } from "@kinbook/database";
import { toFhir5 } from "@kinbook/fhir";
import type { GedCitation, GedcomDocument } from "@kinbook/gedcom";
import { toGedcom55 } from "@kinbook/gedcom";
import { toGedcom70 } from "@kinbook/gedcom";
import { importGedcom } from "./import";

/**
 * The bridge between the SQLite source of truth (@kinbook/database) and the
 * native GEDCOM format (@kinbook/gedcom). Implements the shared core actions
 * (TreeStore) used by both the CLI and the MCP server.
 */
export class SyncStore implements TreeStore {
  constructor(private readonly repo: Repositories) {}

  async addPerson(input: AddPersonInput): Promise<Person> {
    const sex = input.sex ?? "unknown";
    const person = this.repo.addPerson({
      names: [{ given: input.given, surname: input.surnames.join(" "), prefix: input.prefix, suffix: input.suffix }],
      sex,
      notes: input.notes,
      birth: input.birth,
      death: input.death,
      burial: input.burial,
    });

    if (input.familyId && input.role) {
      const fam = this.repo.getFamily(input.familyId);
      if (!fam) throw new Error(`family not found: ${input.familyId}`);
      const role = input.role === "spouse" ? (sex === "male" ? "husband" : "wife") : "child";
      this.repo.db
        .query("INSERT OR IGNORE INTO family_members (family_id, person_id, role) VALUES (?, ?, ?)")
        .run(input.familyId, person.id, role);
      // re-read so the returned person includes the new family link
      return this.repo.getPerson(person.id)!;
    }

    return person;
  }

  async addFamily(input: AddFamilyInput): Promise<Family> {
    return this.repo.addFamily({
      id: genId("F"),
      husbandId: input.husbandId,
      wifeId: input.wifeId,
      childrenIds: input.childrenIds,
      marriage: input.marriage,
    });
  }

  async updatePerson(id: string, input: UpdatePersonInput): Promise<Person> {
    this.repo.updatePerson(id, {
      names: input.names,
      sex: input.sex,
      notes: input.notes,
      birth: input.birth,
      death: input.death,
      burial: input.burial,
    });
    const p = this.repo.getPerson(id);
    if (!p) throw new Error(`person not found: ${id}`);
    return p;
  }

  async search(query: string): Promise<SearchResult[]> {
    const all = this.repo.listPeople();
    const q = query.toLowerCase();
    const scored: SearchResult[] = [];
    for (const p of all) {
      const nameStrs = p.names.flatMap((n) => [n.given, n.surname].filter(Boolean));
      let score = 0;
      for (const name of nameStrs) {
        if (name.toLowerCase().includes(q)) score += 10;
        if (name.toLowerCase().startsWith(q)) score += 5;
      }
      if (score > 0) scored.push({ person: p, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  async exportTree(format: ExportFormat = "gedcom55", patientId?: string): Promise<string> {
    const people = this.repo.listPeople();
    const families = this.repo.listFamilies();
    if (format === "fhir5") {
      if (!patientId) throw new Error("fhir5 export requires a patient: pass the person's node id");
      return toFhir5({ people, families, patientId });
    }
    const x = (id: string) => `@${id}@`;

    // citations hang off events and people; media off people and families
    const citations = this.repo.listCitations();
    const media = this.repo.listMedia();
    const byEvent = new Map<string, GedCitation[]>();
    const byPerson = new Map<string, GedCitation[]>();
    for (const c of citations) {
      const cite: GedCitation = { sourceXref: x(c.sourceId), page: c.page, quality: c.quality };
      const [map, key] = c.eventId ? [byEvent, c.eventId] : [byPerson, c.personId];
      if (!key) continue;
      map.set(key, [...(map.get(key) ?? []), cite]);
    }
    const mediaOf = new Map<string, string[]>();
    for (const m of media) {
      const owner = m.personId ?? m.familyId;
      if (owner) mediaOf.set(owner, [...(mediaOf.get(owner) ?? []), x(m.id)]);
    }

    const event = (e: Person["events"][number]) => ({
      type: e.type,
      date: e.date,
      place: e.place?.name ?? null,
      notes: e.notes ? [e.notes] : undefined,
      value: e.value ?? null,
      citations: byEvent.get(e.id),
    });

    const doc: GedcomDocument = {
      individuals: people.map((p) => ({
        xref: x(p.id),
        names: p.names.map((n) => ({
          given: n.given,
          surname: n.surname,
          prefix: n.prefix,
          suffix: n.suffix,
        })),
        sex: p.sex,
        events: p.events.map(event),
        notes: p.notes ? [p.notes] : undefined,
        childFamilyXrefs: p.parentFamilyIds.map(x),
        spouseFamilyXrefs: p.families.filter((f) => f.role !== "child").map((f) => x(f.familyId)),
        citations: byPerson.get(p.id),
        mediaXrefs: mediaOf.get(p.id),
      })),
      families: families.map((g) => ({
        xref: x(g.id),
        husbandXref: g.husbandId ? x(g.husbandId) : null,
        wifeXref: g.wifeId ? x(g.wifeId) : null,
        childXrefs: g.childrenIds.map(x),
        events: g.events.map(event),
        notes: g.notes ? [g.notes] : undefined,
        mediaXrefs: mediaOf.get(g.id),
      })),
      sources: this.repo.listSources().map((s) => ({
        xref: x(s.id),
        title: s.title,
        author: s.author,
        publication: s.publication,
        text: s.text,
      })),
      media: media.map((m) => ({ xref: x(m.id), fileRef: m.fileRef, mime: m.mime, title: m.caption })),
      repositories: this.repo.listRepositories().map((r) => ({ xref: x(r.id), name: r.name })),
    };
    return format === "gedcom70" ? toGedcom70(doc) : toGedcom55(doc);
  }

  async listPeople(): Promise<Person[]> {
    return this.repo.listPeople();
  }

  async listFamilies(): Promise<Family[]> {
    return this.repo.listFamilies();
  }

  async getPerson(id: string): Promise<Person | null> {
    return this.repo.getPerson(id);
  }

  async importGedcom(text: string): Promise<ImportReport> {
    return importGedcom(this.repo, text);
  }
}