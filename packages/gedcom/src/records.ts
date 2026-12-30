import type { GedCitation, GedEvent, GedMedia, GedNode, GedRepository, GedSource } from "./model";
import { child, node } from "./model";
import { eventTag, formatDate } from "./date";

/**
 * Structures shared by the 5.5.5 and 7.0 writers: events with their
 * citations, and the SOUR / OBJE / REPO records those point at.
 */

export type Dialect = "55" | "70";

/** Emit `tag` with multi-line text, continuing with CONT lines. */
export function addText(parent: GedNode, tag: string, text: string): GedNode {
  const lines = text.split(/\r\n|\r|\n/);
  const n = child(parent, tag, lines[0] || null);
  for (let i = 1; i < lines.length; i++) child(n, "CONT", lines[i]!);
  return n;
}

/** Event and attribute tags that `custom` events may carry back out in `value`. */
const CUSTOM_TAGS = new Set([
  "ADOP", "BAPM", "BARM", "BASM", "BLES", "CHR", "CHRA", "CONF", "CREM",
  "EMIG", "FCOM", "GRAD", "NATU", "ORDN", "PROB", "RETI", "WILL",
  "ANUL", "DIVF", "ENGA", "MARB", "MARC", "MARL", "MARS",
  "CAST", "DSCR", "EDUC", "IDNO", "NATI", "NCHI", "NMR", "PROP", "RELI", "SSN", "TITL",
]);

export function attachEvent(parent: GedNode, ev: GedEvent, dialect: Dialect): void {
  let e: GedNode;
  if (ev.type === "custom") {
    // the importer stores an unmapped tag as "BAPM" or "BAPM: text" — write it back as that tag
    const m = /^([A-Z]{3,5})(?:: (.*))?$/s.exec(ev.value ?? "");
    if (m && CUSTOM_TAGS.has(m[1]!)) {
      e = m[2] ? addText(parent, m[1]!, m[2]) : child(parent, m[1]!);
    } else {
      // anything else is a generic event; both dialects want its kind in TYPE
      e = child(parent, "EVEN");
      addText(e, "TYPE", ev.value || "Event");
    }
  } else if (ev.type === "occupation" && ev.value) {
    e = addText(parent, "OCCU", ev.value);
  } else {
    e = child(parent, eventTag(ev.type, dialect));
    if (ev.value) addText(e, "TYPE", ev.value);
  }

  const d = formatDate(ev.date);
  if (d) child(e, "DATE", d);
  if (ev.place) addText(e, "PLAC", ev.place);
  for (const c of ev.citations ?? []) attachCitation(e, c);
  for (const note of ev.notes ?? []) addText(e, "NOTE", note);
}

export function attachCitation(parent: GedNode, c: GedCitation): void {
  const s = child(parent, "SOUR", c.sourceXref);
  if (c.page) addText(s, "PAGE", c.page);
  if (c.quality && /^[0-3]$/.test(c.quality.trim())) child(s, "QUAY", c.quality.trim());
}

export function sourceRecord(s: GedSource): GedNode {
  const r = node(0, "SOUR", null, s.xref);
  if (s.author) addText(r, "AUTH", s.author);
  if (s.title) addText(r, "TITL", s.title);
  if (s.publication) addText(r, "PUBL", s.publication);
  if (s.text) addText(r, "TEXT", s.text);
  return r;
}

export function mediaRecord(m: GedMedia, dialect: Dialect): GedNode {
  const r = node(0, "OBJE", null, m.xref);
  const file = addText(r, "FILE", m.fileRef ?? "");
  // 5.5.x names a format ("jpg"); 7.0 wants a media type ("image/jpeg")
  const form = dialect === "70" ? m.mime ?? mimeFor(m.form) : m.form ?? formFor(m.mime);
  if (form) child(file, "FORM", form);
  if (m.title) addText(file, "TITL", m.title);
  return r;
}

export function repositoryRecord(r: GedRepository): GedNode {
  const n = node(0, "REPO", null, r.xref);
  addText(n, "NAME", r.name || "(unnamed repository)");
  return n;
}

const FORMS: Record<string, string> = {
  jpg: "image/jpeg", png: "image/png", gif: "image/gif", bmp: "image/bmp",
  tif: "image/tiff", webp: "image/webp", pdf: "application/pdf",
  txt: "text/plain", mp3: "audio/mpeg", mp4: "video/mp4",
};

function formFor(mime: string | null | undefined): string | null {
  if (!mime) return null;
  const hit = Object.entries(FORMS).find(([, m]) => m === mime);
  return hit ? hit[0] : mime.split("/").pop() ?? null;
}

function mimeFor(form: string | null | undefined): string | null {
  if (!form) return null;
  const f = form.toLowerCase();
  return f.includes("/") ? f : FORMS[f === "jpeg" ? "jpg" : f === "tiff" ? "tif" : f] ?? null;
}