import type { EventType, GenDate } from "@kinbook/core";

/**
 * Low-level GEDCOM node. A single line of a .ged file:
 *   `level xref? tag value?`
 * with child nodes forming the hierarchy.
 */
export interface GedNode {
  level: number;
  xref: string | null;
  tag: string;
  value: string | null;
  children: GedNode[];
  /** 1-based source line (set by parse; absent on hand-built nodes). */
  line?: number;
}

export function node(
  level: number,
  tag: string,
  value: string | null = null,
  xref: string | null = null,
): GedNode {
  return { level, tag, value, xref, children: [] };
}

export function child(parent: GedNode, tag: string, value: string | null = null): GedNode {
  const c = node(parent.level + 1, tag, value);
  parent.children.push(c);
  return c;
}

/** High-level, dialect-agnostic GEDCOM document. */
export interface GedName {
  given: string;
  surname: string;
  prefix?: string | null;
  suffix?: string | null;
}

export interface GedEvent {
  type: EventType;
  date?: GenDate | null;
  /** display form of the place */
  place?: string | null;
  notes?: string[];
  /**
   * Descriptive detail the type alone does not carry: the text of an
   * attribute (`OCCU Farmer`), the `TYPE` of a generic `EVEN`, or the
   * original tag of an event read as "custom" (e.g. `BAPM`).
   */
  value?: string | null;
  /** source citations attached to this event */
  citations?: GedCitation[];
}

/** A pointer from a record or event to a source, with its detail. */
export interface GedCitation {
  sourceXref: string;
  /** where in the source: GEDCOM `PAGE`, plus any `DATA.WWW` link */
  page?: string | null;
  /** GEDCOM `QUAY` (0-3), kept as written */
  quality?: string | null;
}

export interface GedSource {
  xref: string; // "@S1@"
  title?: string | null;
  author?: string | null;
  publication?: string | null;
  /** `TEXT` and `NOTE` content */
  text?: string | null;
}

export interface GedMedia {
  xref: string; // "@O1@"
  fileRef?: string | null;
  /** media type from `FORM` / `FILE.FORM` (e.g. "jpg") */
  form?: string | null;
  /** MIME type ("image/jpeg"); writers derive whichever of form/mime is missing */
  mime?: string | null;
  title?: string | null;
}

export interface GedRepository {
  xref: string;
  name?: string | null;
}

export interface GedIndividual {
  xref: string; // "@I1@"
  names: GedName[];
  sex?: string;
  events: GedEvent[];
  notes?: string[];
  /** family xrefs where this person is a child */
  childFamilyXrefs: string[];
  /** family xrefs where this person is a spouse */
  spouseFamilyXrefs: string[];
  /** record-level and name-level source citations */
  citations?: GedCitation[];
  /** `OBJE` pointers */
  mediaXrefs?: string[];
}

export interface GedFamily {
  xref: string; // "@F1@"
  husbandXref?: string | null;
  wifeXref?: string | null;
  childXrefs: string[];
  events: GedEvent[];
  notes?: string[];
  /** record-level source citations */
  citations?: GedCitation[];
  /** `OBJE` pointers */
  mediaXrefs?: string[];
}

export interface GedcomDocument {
  submitter?: string;
  individuals: GedIndividual[];
  families: GedFamily[];
  /** SOUR, OBJE and REPO records */
  sources?: GedSource[];
  media?: GedMedia[];
  repositories?: GedRepository[];
}