// Reads RM amounts out of an agent's answer and works out which party (employee or employer) each
// one is attributed to, for the Layer 1 prose check in grading.ts (ADR 0004, ADR 0009).

export type AmountParty = "employee" | "employer";

export const AMOUNT_TOLERANCE = 1e-6;

const RM_PREFIXED_RE = /(?:RM|MYR)\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\d%]|\.\d)/gi;
const DECIMAL_MONEY_RE = /(?<![.\d-])(\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?![\d%]|\.\d)/g;
const ZERO_WORD_RE = /(?<!\bnot\s+)\b(?:nil|exempt(?:ed)?|zero|pays?\s+nothing)\b/gi;
/**
 * A party-column cell that says only "not covered" (EIS for a foreign worker) is a zero share. In a
 * sentence the same words are too common to count: "reliefs are not applicable" states no amount.
 */
const ZERO_CELL_RE = /^[\s*_]*not\s+(?:covered|applicable|payable)[\s*_]*$/i;

/**
 * Checks whether a statutory RM figure appears in natural-language prose, matching RM-prefixed
 * (`RM550.00`, `RM 3,000`) or 2-decimal (`550.00`) amounts without matching ages, years or rates.
 */
export function containsRmAmount(prose: string, amount: number): boolean {
  for (const regex of [RM_PREFIXED_RE, DECIMAL_MONEY_RE]) {
    for (const match of prose.matchAll(regex)) {
      const token = match[0].replace(/^(?:RM|MYR)\s*/i, "").replaceAll(",", "");
      if (Math.abs(Number(token) - amount) < AMOUNT_TOLERANCE) {
        return true;
      }
    }
  }
  return amount === 0 && prose.match(ZERO_WORD_RE) !== null;
}

const PARTY_WORD_RE = /\b(employee|employer)s?\b/gi;
/**
 * Semicolons, clause commas and sentence ends split a line into attribution scopes. A comma inside
 * a number (`RM 3,000`) is followed by a digit, so it does not split. Nor does a comma before an
 * "each" clause, which refers back to the parties just named.
 */
const SENTENCE_BREAK_RE = /;|,\s+(?!(?:with\s+)?each\b)(?=\D)|\.\s+(?=[A-Z])/;
/** A line that introduces what follows: a Markdown heading, a line ending in a colon, or all bold. */
const LABEL_LINE_RE = /^\s*#|:[\s*_]*$|^[\s\d.*_-]*\*\*[^*]+\*\*[\s*_]*$/;
/** A line that is only a "Deductions" heading: deductions come off the employee's pay. */
const DEDUCTIONS_HEADING_RE = /^[\s#*_-]*(?:\w+\s+)?deductions?[\s:*_#-]*$/i;

interface Span {
  readonly index: number;
  readonly end: number;
}

interface AmountMention extends Span {
  readonly kind: "amount";
  readonly value: number;
}

interface PartyMention extends Span {
  readonly kind: "party";
  readonly party: AmountParty;
}

interface ScopeMentions {
  readonly amounts: readonly AmountMention[];
  readonly parties: readonly PartyMention[];
}

export interface AttributedAmount {
  readonly value: number;
  /** Parties the amount is attributed to. Empty when the prose names no party for it. */
  readonly parties: readonly AmountParty[];
}

function amountValueOf(token: string): number {
  return Number(token.replace(/^(?:RM|MYR)\s*/i, "").replaceAll(",", ""));
}

function spanOf(match: RegExpExecArray): Span {
  return { index: match.index, end: match.index + match[0].length };
}

function amountMentionsOf(scope: string): AmountMention[] {
  const prefixed = [...scope.matchAll(RM_PREFIXED_RE)];
  // A bare 2-decimal amount inside an RM-prefixed match is the same figure, so it is not counted twice.
  const bare = [...scope.matchAll(DECIMAL_MONEY_RE)].filter((match) => {
    const { index } = spanOf(match);
    return !prefixed.some((p) => index >= spanOf(p).index && index < spanOf(p).end);
  });
  const numeric = [...prefixed, ...bare].map(
    (match): AmountMention => ({
      kind: "amount",
      value: amountValueOf(match[0]),
      ...spanOf(match),
    }),
  );
  const zeros = [...scope.matchAll(ZERO_WORD_RE)].map(
    (match): AmountMention => ({ kind: "amount", value: 0, ...spanOf(match) }),
  );
  return [...numeric, ...zeros];
}

function partyMentionsOf(scope: string): PartyMention[] {
  return [...scope.matchAll(PARTY_WORD_RE)].map(
    (match): PartyMention => ({
      kind: "party",
      party: match[1]?.toLowerCase() === "employer" ? "employer" : "employee",
      ...spanOf(match),
    }),
  );
}

/** Characters between two spans, or 0 when they touch. */
function gapBetween(a: Span, b: Span): number {
  return a.index >= b.end ? a.index - b.end : Math.max(0, b.index - a.end);
}

/** The party of the party word nearest this amount in its scope; the earlier word wins a tie. */
function nearestParty(amount: AmountMention, parties: readonly PartyMention[]): AmountParty {
  return parties.reduce((best, party) =>
    gapBetween(amount, party) < gapBetween(amount, best) ? party : best,
  ).party;
}

/**
 * Parties for one amount. A scope that names no party inherits the last party named before it,
 * which covers an answer that lists figures under an "Employee Deductions" heading. A scope with
 * one amount that names both parties means both pay it. Otherwise the nearest party word wins, so
 * "employer RM330 and employee RM390" attributes RM330 to the employer.
 */
function partiesFor(
  scope: ScopeMentions,
  amount: AmountMention,
  lastParty: AmountParty | null,
): readonly AmountParty[] {
  if (scope.parties.length === 0) return lastParty === null ? [] : [lastParty];
  const namedParties = new Set(scope.parties.map((party) => party.party));
  if (scope.amounts.length === 1 && namedParties.size === 2) return ["employee", "employer"];
  return [nearestParty(amount, scope.parties)];
}

/**
 * Splits a scope at "and" when every part has an amount and a party of its own, so "RM 5.90 from
 * the employee and RM 5.90 from the employer" gives each amount the party in its own part. A part
 * with no amount ("both employee and employer pay RM 5.90") keeps the scope whole. So does a part
 * with no party ("RM 14.75 and RM 22.15 are deducted from the employee"): the one party named
 * covers every amount.
 */
function splitAtAnd(scope: string): string[] {
  const parts = scope.split(/\s+and\s+/i);
  if (parts.length < 2) return [scope];
  const hasOwnAmountAndParty = (part: string): boolean =>
    amountMentionsOf(part).length > 0 && partyMentionsOf(part).length > 0;
  return parts.every(hasOwnAmountAndParty) ? parts : [scope];
}

interface AttributionState {
  readonly lastParty: AmountParty | null;
  readonly attributed: readonly AttributedAmount[];
}

/**
 * Attributes one line's amounts. The party carries between scopes within the line. It carries to
 * later lines only from a label with no amount, so a note on one figure ("employer pays") or a
 * rule quoted under it does not relabel the figures listed after it.
 */
function attributeLine(state: AttributionState, line: string): AttributionState {
  const scopes: ScopeMentions[] = line
    .split(SENTENCE_BREAK_RE)
    .flatMap(splitAtAnd)
    .map((scope) => ({
      amounts: amountMentionsOf(scope),
      parties: partyMentionsOf(scope),
    }));
  const withinLine = scopes.reduce<AttributionState>(
    (current, scope) => ({
      lastParty: scope.parties.at(-1)?.party ?? current.lastParty,
      attributed: [
        ...current.attributed,
        ...scope.amounts.map((amount) => ({
          value: amount.value,
          parties: partiesFor(scope, amount, current.lastParty),
        })),
      ],
    }),
    { lastParty: state.lastParty, attributed: [] },
  );
  return {
    lastParty: carriedParty(state.lastParty, line, scopes, withinLine),
    attributed: [...state.attributed, ...withinLine.attributed],
  };
}

function carriedParty(
  previous: AmountParty | null,
  line: string,
  scopes: readonly ScopeMentions[],
  withinLine: AttributionState,
): AmountParty | null {
  if (withinLine.attributed.length > 0 || !LABEL_LINE_RE.test(line)) return previous;
  if (scopes.some((scope) => scope.parties.length > 0)) return withinLine.lastParty;
  return DEDUCTIONS_HEADING_RE.test(line) ? "employee" : previous;
}

/** A Markdown table row, and the separator row under a table's header. */
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_SEPARATOR_RE = /^\s*\|[\s:|-]+\|\s*$/;
/** A header cell that names a party column: "Employee", "**Employer**", "Employee (RM)". */
const PARTY_COLUMN_RE = /^[\s*_]*(employee|employer)s?\b/i;

type PartyColumns = readonly (AmountParty | null)[];

/** The one party a table's first header cell names anywhere ("Deductions from the employee"). */
function tableTitleParty(cell: string): AmountParty | null {
  const parties = [...new Set(partyMentionsOf(cell).map((mention) => mention.party))];
  return parties.length === 1 ? (parties[0] as AmountParty) : null;
}

/** The party a cell starts with ("Employer EPF", "**Employee**"), or null. */
function leadingPartyOf(cell: string): AmountParty | null {
  const party = PARTY_COLUMN_RE.exec(cell)?.[1]?.toLowerCase();
  return party === "employee" || party === "employer" ? party : null;
}

interface TableAttributionState extends AttributionState {
  /** Party of each column of the table being read, or null outside a table with party columns. */
  readonly columns: PartyColumns | null;
  /** Whether the line before was a table row, so the next row is not the table's first. */
  readonly isInTable: boolean;
}

function tableCells(line: string): string[] {
  return line.trim().slice(1, -1).split("|");
}

function firstCellOf(line: string): string {
  return tableCells(line).slice(0, 1).join("");
}

/**
 * The party each header cell names, or null when the row is not a header with a party column. When
 * only the first cell can name a party, it titles the whole table ("| Employee deductions | RM |",
 * "| Deductions from the employee | RM |"), so every column belongs to that party. Only a table's
 * first row can be a title: a later row that names a party is a row.
 */
function partyColumnsOf(line: string, isFirstRow: boolean): PartyColumns | null {
  if (amountMentionsOf(line).length > 0) return null;
  const columns = tableCells(line).map(leadingPartyOf);
  if (columns.slice(1).some((party) => party !== null)) return columns;
  const title = isFirstRow ? tableTitleParty(firstCellOf(line)) : null;
  return title === null ? null : columns.map(() => title);
}

/** Whether the header titled the whole table as one party's, rather than naming party columns. */
function isTitled(columns: PartyColumns): boolean {
  return columns.every((party) => party !== null && party === columns[0]);
}

/**
 * Attributes a row under Employee/Employer columns: an amount belongs to its column's party. A cell
 * outside the party columns, such as the row label, is read as prose of its own. In a table titled
 * with one party, a row whose label starts with a party ("Employer EPF") is that party's instead.
 */
function attributeTableRow(
  state: TableAttributionState,
  line: string,
  columns: PartyColumns,
): TableAttributionState {
  const rowParty = isTitled(columns) ? leadingPartyOf(firstCellOf(line)) : null;
  const rowAmounts = tableCells(line).flatMap((cell, index): AttributedAmount[] => {
    const party = rowParty ?? columns[index] ?? null;
    if (party === null)
      return [...attributeLine({ lastParty: null, attributed: [] }, cell).attributed];
    if (ZERO_CELL_RE.test(cell)) return [{ value: 0, parties: [party] }];
    return amountMentionsOf(cell).map((amount) => ({ value: amount.value, parties: [party] }));
  });
  return { ...state, attributed: [...state.attributed, ...rowAmounts] };
}

function attributeLineOrRow(state: TableAttributionState, line: string): TableAttributionState {
  if (!TABLE_ROW_RE.test(line)) {
    return { ...attributeLine(state, line), columns: null, isInTable: false };
  }
  if (TABLE_SEPARATOR_RE.test(line)) return state;
  const inTable = { ...state, isInTable: true };
  const header = partyColumnsOf(line, !state.isInTable);
  if (header !== null) return { ...inTable, columns: header };
  if (state.columns !== null) return attributeTableRow(inTable, line, state.columns);
  return { ...attributeLine(state, line), columns: null, isInTable: true };
}

/**
 * Attributes each RM amount in the prose to one or more parties, line by line. In a Markdown table
 * whose header names Employee and Employer columns, each amount belongs to its column's party.
 */
export function attributeAmounts(prose: string): readonly AttributedAmount[] {
  return prose.split("\n").reduce<TableAttributionState>(attributeLineOrRow, {
    lastParty: null,
    attributed: [],
    columns: null,
    isInTable: false,
  }).attributed;
}

/** Whether the prose states any RM amount at all. */
export function containsAnyRmAmount(prose: string): boolean {
  return [RM_PREFIXED_RE, DECIMAL_MONEY_RE].some((regex) => prose.match(regex) !== null);
}
