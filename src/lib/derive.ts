import { applyCollisionPenalty, scoreConfidence } from "./confidence";
import {
  hasNonAsciiLetters,
  isNonEnglishLang,
  normalizeParameterName,
  normalizeSemanticIdentity,
  normalizeToolName,
  nounFromLabel,
  pluralize,
  sanitizePageText,
  singularize,
  stableId,
} from "./dom-utils";
import {
  collectionNoun,
  collectionNounInfo,
  definitionListNoun,
  deriveSnapshot,
  searchNoun,
  tableNoun,
} from "./snapshot";
import type {
  ActionCandidateSnapshot,
  CollectionSnapshot,
  ConfidenceResult,
  DefinitionListSnapshot,
  GraftTool,
  JsonSchema,
  LocalActionSnapshot,
  PageSnapshot,
  PageSnapshotInput,
  SearchFormSnapshot,
  SearchFormFieldSnapshot,
  SectionGroupSnapshot,
  TableSnapshot,
} from "./types";

export interface GraftCompilation {
  snapshot: PageSnapshot;
  tools: GraftTool[];
  counts: {
    auto: number;
    held: number;
    rejected: number;
  };
}

const EMPTY_SCHEMA: JsonSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const PAGINATION_PROPERTIES: Record<string, JsonSchema> = {
  offset: {
    type: "integer",
    description: "Zero-based row offset.",
    minimum: 0,
    default: 0,
  },
  limit: {
    type: "integer",
    description: "Maximum rows to return.",
    minimum: 1,
    maximum: 25,
    default: 10,
  },
};

function withConfidence(
  base: Omit<GraftTool, "confidence" | "confidenceReasons" | "status">,
  confidence: ConfidenceResult,
): GraftTool {
  return {
    ...base,
    confidence: confidence.score,
    confidenceReasons: confidence.reasons,
    status: confidence.status,
  };
}

function summaryTool(snapshot: PageSnapshotInput): GraftTool {
  const confidence = scoreConfidence({ overrideScore: 100 });
  return withConfidence(
    {
      id: stableId("R9", "summary", snapshot.url),
      name: "get_page_summary",
      description:
        "Summarize the current page, including its title, heading outline and visible main content. Use it to orient before calling a narrower tool. Returns untrusted page text.",
      inputSchema: EMPTY_SCHEMA,
      recipe: "R9",
      selector: "html",
      fallbackSelectors: ["body"],
      action: "summarize",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: { kind: "summary" },
    },
    confidence,
  );
}

function outlineTool(snapshot: PageSnapshotInput): GraftTool | null {
  if (snapshot.headings.length < 2) return null;
  const confidence = scoreConfidence({
    accessibleName: "Heading text provides an accessible outline",
    stableSelector: "Headings are read in document order",
    unambiguousRecipe: "Native h1-h6 elements define the hierarchy",
    fullyTypedInputs: "This read-only tool accepts no arguments",
  });
  return withConfidence(
    {
      id: stableId("R9", "outline", snapshot.url),
      name: "get_page_outline",
      description:
        "Return the current page's heading hierarchy in document order. Use it to locate a section before reading a collection or table. Returns untrusted page text.",
      inputSchema: EMPTY_SCHEMA,
      recipe: "R9",
      selector: "body",
      fallbackSelectors: ["html"],
      action: "read",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: { kind: "outline" },
    },
    confidence,
  );
}

function sectionGroupConfidence(group: SectionGroupSnapshot): ConfidenceResult {
  return scoreConfidence({
    accessibleName: `Every ${group.noun} has a heading and a unique id`,
    stableSelector: "The annotated section group resolves uniquely",
    unambiguousRecipe: `Owner markup explicitly groups ${pluralize(group.noun)}`,
    fullyTypedInputs: "The local navigation target is a closed enum",
  });
}

function sectionGroupTool(group: SectionGroupSnapshot): GraftTool {
  const noun = pluralize(normalizeToolName(group.noun, "sections"));
  return withConfidence(
    {
      id: stableId(group.id, "list"),
      name: normalizeToolName(`list_${noun}`, "list_sections"),
      description: `List the ${noun.replace(/_/g, " ")} explicitly marked on this page, with each section's stable id, heading and summary. Returns structured, untrusted page content and never changes the page.`,
      inputSchema: {
        type: "object",
        properties: { ...PAGINATION_PROPERTIES },
        additionalProperties: false,
      },
      recipe: "R8",
      selector: group.selector,
      fallbackSelectors: [],
      action: "read",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: {
        kind: "section_group",
        marker: group.noun,
        sectionIds: group.sections.map((section) => section.id),
      },
    },
    sectionGroupConfidence(group),
  );
}

function showSectionTool(group: SectionGroupSnapshot): GraftTool {
  const noun = singularize(normalizeToolName(group.noun, "section"));
  return withConfidence(
    {
      id: stableId(group.id, "show"),
      name: normalizeToolName(`show_${noun}`, "show_section"),
      description: `Move the current page to one explicitly marked ${noun.replace(/_/g, " ")} section. Graft does not directly click a control, navigate or fetch.`,
      inputSchema: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: `Exact ${noun.replace(/_/g, " ")} id returned by the matching list tool.`,
            enum: group.sections.map((section) => section.id),
          },
        },
        required: ["id"],
        additionalProperties: false,
      },
      recipe: "R8",
      selector: group.selector,
      fallbackSelectors: [],
      action: "local_navigation",
      readOnly: false,
      destructive: false,
      origin: "derived",
      binding: {
        kind: "show_section",
        marker: group.noun,
        sectionIds: group.sections.map((section) => section.id),
      },
    },
    sectionGroupConfidence(group),
  );
}

function shouldQuoteLabel(label: string, lang?: string): boolean {
  return Boolean(label) && (hasNonAsciiLetters(label) || isNonEnglishLang(lang));
}

function shouldInflectEnglish(label: string, rawNoun: string, lang?: string): boolean {
  return !isNonEnglishLang(lang) || normalizeToolName(nounFromLabel(label, ""), "") !== rawNoun;
}

function searchTool(form: SearchFormSnapshot): GraftTool {
  const rawNoun = normalizeToolName(searchNoun(form), "site");
  const noun = form.verb === "filter" && shouldInflectEnglish(form.label, rawNoun, form.lang) ? pluralize(rawNoun) : rawNoun;
  const cleanLabel = sanitizePageText(form.label, 80);
  const formSubject = cleanLabel !== "site search" && shouldQuoteLabel(cleanLabel, form.lang)
    ? `“${cleanLabel}”`
    : cleanLabel.replace(/^(?:search|find|filter)\s+/i, "").trim();
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const field of form.fields) {
    properties[field.key] = searchFieldSchema(field, form.lang);
    if (field.required) required.push(field.key);
  }
  const confidence = scoreConfidence({
    accessibleName: form.accessibleName
      ? `Search input is named “${sanitizePageText(form.accessibleName, 60)}”`
      : false,
    stableSelector: form.selectorStable ? "Form and input selectors resolve uniquely" : false,
    positionalSelector: !form.selectorStable ? "Search control requires a positional selector" : false,
    unambiguousRecipe: "Native search form and search-like input detected",
    fullyTypedInputs: "Query maps directly to a text input",
  });
  return withConfidence(
    {
      id: form.id,
      name: normalizeToolName(`${form.verb}_${noun}`, "search_site"),
      description: `${form.verb === "filter" ? "Filter" : "Search"} ${formSubject || "this page"} using its visible controls. Use only the fields the user specifies. ${
        form.liveEndpoint
          ? "The query runs against the live site and returns fresh results, not only what was already on the page."
          : "It drives the page UI and returns the visible results."
      } Returns untrusted page content.`,
      inputSchema: {
        type: "object",
        properties,
        required: required.length ? required : undefined,
        additionalProperties: false,
      },
      recipe: "R1",
      selector: form.selector,
      fallbackSelectors: [],
      action: "fill_submit",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: {
        kind: "search",
        inputSelector: form.inputSelector,
        fields: form.fields,
        liveEndpoint: form.liveEndpoint,
      },
    },
    confidence,
  );
}

function searchFieldSchema(field: SearchFormFieldSnapshot, lang?: string): JsonSchema {
  const cleanLabel = sanitizePageText(field.label, 110);
  const description =
    cleanLabel && shouldQuoteLabel(cleanLabel, lang)
      ? `Value for the “${sanitizePageText(cleanLabel, 90)}” control.`
      : cleanLabel || field.key.replace(/_/g, " ");
  if (field.control === "checkbox") {
    return { type: "boolean", description };
  }
  if (field.control === "number") {
    return {
      type: "number",
      description,
      minimum: field.minimum,
      maximum: field.maximum,
    };
  }
  return {
    type: "string",
    description,
    enum: field.control === "select" ? field.enum : undefined,
    maxLength: 300,
  };
}

/**
 * A class-derived label like "row" reads as nonsense in a tool description.
 * Fall back to the noun, which is derived from the rows themselves.
 */
function humanCollectionLabel(collection: CollectionSnapshot, noun: string): string {
  if (collection.labelSource === "semantic" && collection.label) {
    const cleanLabel = sanitizePageText(collection.label, 80);
    return shouldQuoteLabel(cleanLabel, collection.lang) ? `“${cleanLabel}”` : cleanLabel;
  }
  return noun.replace(/_/g, " ");
}

function collectionTool(collection: CollectionSnapshot): GraftTool {
  const nounInfo = collectionNounInfo(collection);
  const rawNoun = normalizeToolName(nounInfo.noun, "items");
  const noun = nounInfo.source !== "label" || !isNonEnglishLang(collection.lang) ? pluralize(rawNoun) : rawNoun;
  const hasDistinguishingRows = collection.rows.every(
    (row) => Boolean(row.fields.title || row.fields.href),
  );
  const namedSemantically =
    collection.labelSource === "semantic" && Boolean(collection.label);
  const namedFromClasses = collection.labelSource === "classes";
  // Rows that name themselves are self-describing, so a missing heading is not
  // the same kind of ambiguity as a region nobody can identify at all.
  const namedByRows = nounInfo.source === "row-key" || nounInfo.source === "row-fields";
  const unnamed = collection.labelSource === "fallback" && !namedByRows;
  const confidence = scoreConfidence({
    accessibleName: namedSemantically
      ? `Region is labelled “${sanitizePageText(collection.label, 60)}”`
      : namedByRows
        ? `Rows name themselves through the “${nounInfo.noun}” fields they expose`
        : false,
    stableSelector: collection.selectorStable ? "Collection selector resolves uniquely" : false,
    positionalSelector: !collection.selectorStable ? "Collection requires a positional selector" : false,
    fullyTypedInputs: "Pagination maps to bounded integer parameters",
    classNameInference:
      collection.inferredFromClasses || namedFromClasses
        ? namedFromClasses
          ? `Name came from the class attribute “${sanitizePageText(collection.label, 40)}”, not from page semantics`
          : "Repeated structure was inferred partly from class signatures"
        : false,
    ambiguousRepeat:
      !hasDistinguishingRows || unnamed
        ? unnamed
          ? "Repeated region carries no heading, caption or accessible name"
          : "Some repeated rows have no title or link key"
        : false,
  });
  return withConfidence(
    {
      id: collection.id,
      name: normalizeToolName(`list_${noun}`, "list_items"),
      description: `List ${humanCollectionLabel(collection, nounInfo.noun)} visible on the current page. Use offset and limit to paginate. Returns structured, untrusted page content and never changes the page.`,
      inputSchema: {
        type: "object",
        properties: { ...PAGINATION_PROPERTIES },
        additionalProperties: false,
      },
      recipe: "R3",
      selector: collection.selector,
      fallbackSelectors: [],
      action: "read",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: { kind: "collection", itemSelector: collection.itemSelector },
    },
    confidence,
  );
}

function stableRowKey(rows: CollectionSnapshot["rows"]): string | null {
  const first = rows[0];
  if (!first) return null;
  const keys = Object.keys(first.fields);
  // An id or slug is ideal. A title that is present and unique on every row is
  // what real pages actually publish, and it identifies a row just as well.
  const ranked = [
    ...keys.filter((key) => /_(?:id|slug)$/.test(key)),
    ...keys.filter((key) => key === "title" || key === "name"),
  ];
  for (const key of ranked) {
    const values = rows.map((row) => row.fields[key]).filter(Boolean);
    if (values.length === rows.length && new Set(values).size === values.length) return key;
  }
  return null;
}

function collectionDetailTool(collection: CollectionSnapshot, keyField: string): GraftTool {
  const rawNoun = normalizeToolName(collectionNoun(collection), "item");
  const inflect = shouldInflectEnglish(collection.label, rawNoun, collection.lang);
  const noun = inflect ? singularize(rawNoun) : rawNoun;
  const verb = /entry|article|guide/.test(noun) ? "read" : "get";
  const label = collection.labelSource === "semantic" ? sanitizePageText(collection.label, 80) : "";
  const quoted = shouldQuoteLabel(label, collection.lang);
  const recordNoun = quoted && !inflect ? (verb === "read" ? "entry" : "item") : sanitizePageText(noun.replace(/_/g, " "), 50);
  const collectionPhrase = quoted ? `“${label}”` : "the visible collection";
  const confidence = scoreConfidence({
    accessibleName: `Rows expose the stable key “${keyField}”`,
    stableSelector: collection.selectorStable ? "Collection selector resolves uniquely" : false,
    positionalSelector: !collection.selectorStable ? "Collection requires a positional selector" : false,
    fullyTypedInputs: "The row key maps to one required string parameter",
  });
  return withConfidence(
    {
      id: stableId(collection.id, "detail", keyField),
      name: normalizeToolName(`${verb}_${noun}`, "get_item"),
      description: `${verb === "read" ? "Read" : "Return"} one ${recordNoun} from ${collectionPhrase} by its exact ${keyField}. Use the identifier returned by the matching list tool. Returns untrusted page content.`,
      inputSchema: {
        type: "object",
        properties: {
          [keyField]: {
            type: "string",
            description: `Exact ${keyField} returned by the list tool.`,
            enum: collection.rows
              .map((row) => row.fields[keyField])
              .filter((value): value is string => Boolean(value)),
          },
        },
        required: [keyField],
        additionalProperties: false,
      },
      recipe: "R3",
      selector: collection.selector,
      fallbackSelectors: [],
      action: "read",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: { kind: "collection_item", itemSelector: collection.itemSelector, keyField },
    },
    confidence,
  );
}

function tableTool(table: TableSnapshot): GraftTool {
  const rawNoun = normalizeToolName(tableNoun(table), "table");
  const noun = shouldInflectEnglish(table.label, rawNoun, table.lang) ? pluralize(rawNoun) : rawNoun;
  const properties: Record<string, JsonSchema> = { ...PAGINATION_PROPERTIES };
  for (const column of table.columns) {
    const key = normalizeParameterName(column.key, `column_${column.index + 1}`);
    properties[key] = {
      type: "string",
      description: `Case-insensitive text filter for the “${sanitizePageText(column.label, 60)}” column.`,
      maxLength: 200,
    };
  }
  const cleanLabel = sanitizePageText(table.label, 80);
  const tableSubject =
    table.label !== "table" && shouldQuoteLabel(cleanLabel, table.lang)
      ? `“${cleanLabel}”`
      : cleanLabel || "the table";
  const confidence = scoreConfidence({
    accessibleName:
      table.label !== "table" ? `Table is labelled “${sanitizePageText(table.label, 60)}”` : false,
    stableSelector: table.selectorStable ? "Table selector resolves uniquely" : false,
    positionalSelector: !table.selectorStable ? "Table requires a positional selector" : false,
    unambiguousRecipe: "Native table headers map columns deterministically",
    fullyTypedInputs: "Every header maps to an optional string filter",
  });
  return withConfidence(
    {
      id: table.id,
      name: normalizeToolName(`list_${noun}`, "list_table"),
      description: `Query ${tableSubject} by its visible columns. Use optional column filters plus offset and limit. Returns structured, untrusted rows and never changes the page.`,
      inputSchema: {
        type: "object",
        properties,
        additionalProperties: false,
      },
      recipe: "R4",
      selector: table.selector,
      fallbackSelectors: [],
      action: "read",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: { kind: "table", columns: table.columns },
    },
    confidence,
  );
}

function tableDetailTool(table: TableSnapshot): GraftTool | null {
  const keyColumn = table.columns.find((column) => /_id$/.test(column.key));
  if (!keyColumn) return null;
  const values = table.rows
    .map((row) => row.fields[keyColumn.key])
    .filter((value): value is string => Boolean(value));
  if (values.length !== table.rows.length || new Set(values).size !== values.length) return null;
  const noun = singularize(tableNoun(table));
  const cleanTableLabel = table.label !== "table" ? sanitizePageText(table.label, 80) : "";
  const tablePhrase = shouldQuoteLabel(cleanTableLabel, table.lang) ? `“${cleanTableLabel}”` : "the visible table";
  const cleanKeyLabel = sanitizePageText(keyColumn.label, 60);
  const keyDescription = shouldQuoteLabel(cleanKeyLabel, table.lang)
    ? `Exact “${cleanKeyLabel}” value shown in the table.`
    : `Exact ${keyColumn.label} shown in the table.`;
  const confidence = scoreConfidence({
    accessibleName: `Table exposes the stable key “${keyColumn.label}”`,
    stableSelector: table.selectorStable ? "Table selector resolves uniquely" : false,
    positionalSelector: !table.selectorStable ? "Table requires a positional selector" : false,
    unambiguousRecipe: "Native table headers map the selected row deterministically",
    fullyTypedInputs: "The row key maps to one required string parameter",
  });
  return withConfidence(
    {
      id: stableId(table.id, "detail", keyColumn.key),
      name: normalizeToolName(`get_${noun}`, "get_row"),
      description: `Return one ${sanitizePageText(noun.replace(/_/g, " "), 50)} from ${tablePhrase} by its exact ${keyColumn.key}. Use an identifier returned by the matching list tool. Returns untrusted page content.`,
      inputSchema: {
        type: "object",
        properties: {
          [keyColumn.key]: {
            type: "string",
            description: keyDescription,
            enum: values,
          },
        },
        required: [keyColumn.key],
        additionalProperties: false,
      },
      recipe: "R4",
      selector: table.selector,
      fallbackSelectors: [],
      action: "read",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: { kind: "table_item", columns: table.columns, keyField: keyColumn.key },
    },
    confidence,
  );
}

function humanDefinitionLabel(list: DefinitionListSnapshot, noun: string): string {
  if (list.labelSource === "semantic" && list.label) {
    return sanitizePageText(list.label, 80);
  }
  return noun.replace(/_/g, " ");
}

function definitionListTool(list: DefinitionListSnapshot): GraftTool {
  const noun = normalizeToolName(definitionListNoun(list), "definitions");
  const confidence = scoreConfidence({
    accessibleName:
      list.labelSource === "semantic"
        ? `Definition list is labelled “${sanitizePageText(list.label, 60)}”`
        : false,
    stableSelector: list.selectorStable ? "Definition list selector resolves uniquely" : false,
    positionalSelector: !list.selectorStable
      ? "Definition list requires a positional selector"
      : false,
    unambiguousRecipe: "Native definition list pairs terms with descriptions",
    fullyTypedInputs: "Lookup term and pagination map to typed parameters",
    classNameInference:
      list.labelSource === "classes"
        ? `Name came from the class attribute “${sanitizePageText(list.label, 40)}”, not from page semantics`
        : false,
    ambiguousRepeat: list.hasDuplicateTerms
      ? list.labelSource === "fallback"
        ? "Definition list carries no heading or accessible name and repeats one or more terms"
        : "One or more terms are repeated in this definition list"
      : list.labelSource === "fallback"
        ? "Definition list carries no heading or accessible name"
        : false,
  });
  return withConfidence(
    {
      id: list.id,
      name: normalizeToolName(`lookup_${noun}`, "lookup_definitions"),
      description: `Look up terms and definitions in ${humanDefinitionLabel(list, noun)} on the current page. Pass an optional term for a case-insensitive lookup, or omit term and use offset and limit to list visible entries. Returns structured, untrusted page content and never changes the page.`,
      inputSchema: {
        type: "object",
        properties: {
          term: {
            type: "string",
            description:
              "Optional term or question to look up (case-insensitive). Omit to list visible entries.",
            minLength: 1,
            maxLength: 200,
          },
          ...PAGINATION_PROPERTIES,
        },
        additionalProperties: false,
      },
      recipe: "R5",
      selector: list.selector,
      fallbackSelectors: [],
      action: "read",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: { kind: "definition_list" },
    },
    confidence,
  );
}

function localActionTool(action: LocalActionSnapshot): GraftTool {
  const confidence = scoreConfidence({ overrideScore: 55 });
  confidence.reasons.push(
    "Explicit local-fixture markers found",
    "Product choices are allowlisted from the owned fixture",
    "Held for human review because this tool mutates visible local state",
  );
  confidence.status = "held";
  return withConfidence(
    {
      id: action.id,
      name: normalizeToolName(action.toolName, "add_to_demo_cart"),
      description:
        "Add one allowlisted fixture product to the local demo cart. Use only after the user chooses a product and quantity. Requires human confirmation, changes in-memory demo state only and never submits a purchase.",
      inputSchema: {
        type: "object",
        properties: {
          product_id: {
            type: "string",
            description: "Exact fixture product identifier.",
            enum: action.allowedProductIds,
          },
          quantity: {
            type: "integer",
            description: "Quantity to add, from 1 to 3.",
            minimum: 1,
            maximum: 3,
            default: 1,
          },
        },
        required: ["product_id", "quantity"],
        additionalProperties: false,
      },
      recipe: "R7",
      selector: action.selector,
      fallbackSelectors: [],
      action: "local_mutation",
      readOnly: false,
      destructive: true,
      origin: "derived",
      binding: {
        kind: "local_cart",
        productSelector: action.productSelector,
        quantitySelector: action.quantitySelector,
        outputSelector: action.outputSelector,
        allowedProductIds: action.allowedProductIds,
      },
    },
    confidence,
  );
}

function uniqueNames(tools: GraftTool[]): GraftTool[] {
  const totals = tools.reduce((map, tool) => map.set(tool.name, (map.get(tool.name) ?? 0) + 1), new Map<string, number>());
  const assigned = new Set([...totals].filter(([, total]) => total === 1).map(([name]) => name));
  const counts = new Map<string, number>();
  return tools.map((tool) => {
    const count = (counts.get(tool.name) ?? 0) + 1;
    counts.set(tool.name, count);
    if ((totals.get(tool.name) ?? 0) === 1) return tool;

    let name = tool.name;
    if (count > 1 || assigned.has(name)) {
      let next = Math.max(2, count);
      do {
        const suffix = `_${next++}`;
        name = `${tool.name.slice(0, 30 - suffix.length).replace(/_+$/g, "")}${suffix}`;
      } while (assigned.has(name));
    }
    assigned.add(name);

    const confidence = applyCollisionPenalty(
      {
        score: tool.confidence,
        reasons: tool.confidenceReasons,
        status: tool.status === "published" ? "auto" : tool.status,
      },
      count === 1
        ? `“${tool.name}” collides with another normalized tool name`
        : `“${tool.name}” collides after normalization; renamed to “${name}”`,
    );
    return {
      ...tool,
      name,
      confidence: confidence.score,
      confidenceReasons: confidence.reasons,
      status: confidence.status,
    };
  });
}

/**
 * Navigation is not content, but where a site can take you is genuinely useful
 * to an agent. It gets one read tool of its own rather than being mistaken for
 * a product list.
 */
function navigationTool(collection: CollectionSnapshot): GraftTool {
  const named = collection.rows.filter((row) => Boolean(row.fields.title || row.text)).length;
  const confidence = scoreConfidence({
    accessibleName: "Navigation links carry their own link text",
    stableSelector: collection.selectorStable ? "Navigation region resolves uniquely" : false,
    positionalSelector: !collection.selectorStable
      ? "Navigation region requires a positional selector"
      : false,
    fullyTypedInputs: "Pagination maps to bounded integer parameters",
    ambiguousRepeat:
      named < collection.rows.length ? "Some navigation entries have no link text" : false,
  });
  return withConfidence(
    {
      id: collection.id,
      name: "list_navigation",
      description:
        "List the navigation destinations offered by this page, with their link text and target. Use it to discover where the site can go before asking for a specific page. Returns untrusted page content and never changes the page.",
      inputSchema: {
        type: "object",
        properties: {
          offset: { type: "integer", description: "Zero-based row offset.", minimum: 0, default: 0 },
          limit: {
            type: "integer",
            description: "Maximum rows to return.",
            minimum: 1,
            maximum: 25,
            default: 15,
          },
        },
        additionalProperties: false,
      },
      recipe: "R6",
      selector: collection.selector,
      fallbackSelectors: [],
      action: "read",
      readOnly: true,
      destructive: false,
      origin: "derived",
      binding: { kind: "collection", itemSelector: collection.itemSelector },
    },
    confidence,
  );
}

function actionCandidateTool(candidate: ActionCandidateSnapshot): GraftTool {
  const noun = normalizeToolName(candidate.label, "submit_action");
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  if (candidate.targets.length > 0) {
    properties.target = {
      type: "string",
      description: "Which item the action applies to, exactly as shown on the page.",
      enum: candidate.targets,
    };
    required.push("target");
  }

  const confidence = scoreConfidence({
    overrideScore: 55,
    accessibleName: `Control is labelled “${candidate.label}”`,
    ambiguousRepeat:
      candidate.count > 1 && candidate.targets.length === 0
        ? `${candidate.count} identical controls with no distinguishing text`
        : false,
  });

  // An unbound destructive contract must never register itself. Whatever the
  // evidence says, this one waits for a human.
  const held: ConfidenceResult = {
    score: Math.min(confidence.score, 55),
    reasons: [
      ...confidence.reasons,
      "Held: a write contract with no bound handler is never registered automatically",
    ],
    status: "held",
  };

  return withConfidence(
    {
      id: candidate.id,
      name: normalizeToolName(noun, "submit_action"),
      description: `Request "${candidate.label}" for one item on this page. Graft derived this consequential contract from ${candidate.count === 1 ? "one control" : `${candidate.count} repeated controls`}. The deployed owner handler must enforce approval and effects; Graft's inert preview never performs the write.`,
      inputSchema: { type: "object", properties, required, additionalProperties: false },
      recipe: "R7",
      selector: candidate.selector,
      fallbackSelectors: [],
      action: "unbound_write",
      readOnly: false,
      destructive: true,
      origin: "derived",
      binding: {
        kind: "action_candidate",
        controlSelector: candidate.selector,
        targets: candidate.targets,
      },
    },
    held,
  );
}

function rowSignature(rows: readonly { fields: Record<string, string>; text: string }[], field?: string): string {
  return rows
    .slice(0, 10)
    .map((row) => normalizeSemanticIdentity(field ? row.fields[field] ?? "" : row.fields.title || row.text.slice(0, 80)))
    .join("||");
}

export function deriveToolsFromSnapshot(snapshot: PageSnapshotInput): GraftTool[] {
  const tools: GraftTool[] = [summaryTool(snapshot)];
  const identities = new Map<GraftTool, string>();
  const add = (tool: GraftTool, ...parts: Array<string | number>) => {
    if (parts.length) identities.set(tool, parts.join("|"));
    tools.push(tool);
  };
  const outline = outlineTool(snapshot);
  if (outline) tools.push(outline);
  for (const group of snapshot.sectionGroups) {
    tools.push(sectionGroupTool(group), showSectionTool(group));
  }
  for (const form of snapshot.searchForms) {
    if (!form.fields.length) continue; // Older snapshots can include a form with no usable controls.
    const fields = form.fields
      .map((f) => `${f.key}:${f.name}:${f.control}:${normalizeSemanticIdentity(f.label)}:${(f.enum ?? []).join(",")}`)
      .sort()
      .join(",");
    // Labels can be case-folded, but URL paths and query values can be case-sensitive.
    add(
      searchTool(form),
      form.verb,
      normalizeSemanticIdentity(form.label),
      form.formAction ?? "",
      form.formActionId ?? "",
      fields,
    );
  }
  const collectionDetails = new Map<GraftTool, GraftTool>();
  let navigationEmitted = false;
  for (const collection of snapshot.collections) {
    if (collection.chrome) {
      // One navigation tool is useful. Six are noise.
      if (navigationEmitted || collection.rows.length < 3) continue;
      navigationEmitted = true;
      tools.push(navigationTool(collection));
      continue;
    }
    const labelKey = normalizeSemanticIdentity(collection.labelSource === "semantic" ? collection.label : "");
    const list = collectionTool(collection);
    const keyField = stableRowKey(collection.rows);
    // Identical row text can hide distinct records. Keep exact lookup keys in the list identity.
    const keys = keyField ? JSON.stringify(collection.rows.map((row) => row.fields[keyField])) : "";
    add(list, labelKey, collection.count, rowSignature(collection.rows), keyField ?? "", keys);
    if (keyField) collectionDetails.set(list, collectionDetailTool(collection, keyField));
  }
  for (const table of snapshot.tables) {
    const labelKey = normalizeSemanticIdentity(table.label);
    const cols = table.columns.map((column) => normalizeSemanticIdentity(column.label)).join(",");
    add(tableTool(table), labelKey, cols, table.rows.length, rowSignature(table.rows));
    const detail = tableDetailTool(table);
    if (detail) {
      const keyField = detail.binding.kind === "table_item" ? detail.binding.keyField : "";
      add(detail, labelKey, rowSignature(table.rows, keyField));
    }
  }
  for (const list of snapshot.definitionLists ?? []) {
    tools.push(definitionListTool(list));
  }
  tools.push(...snapshot.localActions.map(localActionTool));
  for (const candidate of snapshot.actionCandidates) {
    add(actionCandidateTool(candidate), normalizeSemanticIdentity(candidate.label));
  }
  // Pick one responsive copy of each list, then attach only its own detail before publication gating.
  const candidates = dedupeEquivalentTools(tools, identities).flatMap((tool) => {
    const detail = collectionDetails.get(tool);
    return detail ? [tool, detail] : [tool];
  });
  return gateCollectionDetailDependencies(uniqueNames(candidates));
}

/**
 * Responsive markup ships the same control twice, once for mobile and once for
 * desktop. Emitting search_products and search_products_2 hands the agent a
 * coin flip, so identical contracts collapse to the most confident one without
 * collapsing distinct non-Latin or colliding controls that only share an ASCII
 * fallback name.
 */
function dedupeEquivalentTools(
  tools: GraftTool[],
  identities: Map<GraftTool, string>,
): GraftTool[] {
  const byShape = new Map<string, GraftTool>();
  const ordered: GraftTool[] = [];

  for (const tool of tools) {
    const shape = [
      tool.name,
      tool.recipe,
      tool.action,
      Object.keys(tool.inputSchema?.properties ?? {}).sort().join(","),
      identities.get(tool) ?? "",
      tool.recipe === "R8" ? tool.selector : "",
      tool.recipe === "R8" ? JSON.stringify(tool.binding) : "",
      tool.recipe === "R5" ? tool.selector : "",
    ].join("|");
    const existing = byShape.get(shape);
    if (!existing) {
      byShape.set(shape, tool);
      ordered.push(tool);
      continue;
    }
    if (tool.confidence > existing.confidence) {
      byShape.set(shape, tool);
      ordered[ordered.indexOf(existing)] = tool;
    }
  }

  return ordered;
}

/**
 * A detail contract tells callers to obtain its key from the matching list
 * contract. If the list is held or rejected, exporting the detail alone creates
 * an unusable public API. Keep both sides behind the same publication gate.
 */
function gateCollectionDetailDependencies(tools: GraftTool[]): GraftTool[] {
  const listsBySelector = new Map(
    tools
      .filter((tool) => tool.binding.kind === "collection")
      .map((tool) => [tool.selector, tool]),
  );

  return tools.map((tool) => {
    if (tool.binding.kind !== "collection_item") return tool;
    const list = listsBySelector.get(tool.selector);
    if (!list || list.status === "auto" || list.status === "published") return tool;
    if (tool.status !== "auto" && tool.status !== "published") return tool;

    return {
      ...tool,
      confidence: Math.min(tool.confidence, list.confidence),
      confidenceReasons: [
        ...tool.confidenceReasons,
        `Dependency gate: the matching list contract is ${list.status}`,
      ],
      status: list.status,
    };
  });
}

export function deriveTools(root: ParentNode = document): GraftTool[] {
  return deriveToolsFromSnapshot(deriveSnapshot(root));
}

export function compileDocument(root: ParentNode = document): GraftCompilation {
  const snapshot = deriveSnapshot(root);
  const tools = deriveToolsFromSnapshot(snapshot);
  return {
    snapshot,
    tools,
    counts: {
      auto: tools.filter((tool) => tool.status === "auto").length,
      held: tools.filter((tool) => tool.status === "held").length,
      rejected: tools.filter((tool) => tool.status === "rejected").length,
    },
  };
}

export function toolSetFingerprint(tools: GraftTool[]): string {
  return stableId(
    ...tools.map((tool) =>
      [
        tool.id,
        tool.name,
        tool.status,
        tool.selector,
        tool.confidence,
        JSON.stringify(tool.inputSchema),
      ].join(":"),
    ),
  );
}
