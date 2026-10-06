// Test helper: the seeded catalogue, read by applying the real migration 0001 to an in-memory SQLite database
// (recheck N3c: the catalogue comes from the DDL seed before the store adapter exists).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { CatalogueMapping, CatalogueType } from "../../src/domain/planner/index.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3") as typeof import("better-sqlite3");
const MIGRATION = path.resolve(import.meta.dirname, "../../src/adapters/sqlite/migrations/0001_init.sql");

export interface SeededCatalogue {
  types: CatalogueType[];
  mappings: CatalogueMapping[];
  sources: { id: string; enabled: boolean; optIn: boolean; precedence: number; title: string }[];
}

export function seededCatalogue(): SeededCatalogue {
  const db = new Database(":memory:");
  try {
    db.exec(readFileSync(MIGRATION, "utf8"));
    const types = db
      .prepare(
        "SELECT id, label, plural_label, sort_order, enabled, coverage_note FROM org_types ORDER BY sort_order, id",
      )
      .all() as {
      id: string;
      label: string;
      plural_label: string;
      sort_order: number;
      enabled: number;
      coverage_note: string | null;
    }[];
    const tpls = db
      .prepare(
        "SELECT org_type_id, template, sort_order, enabled FROM query_templates ORDER BY org_type_id, sort_order, id",
      )
      .all() as { org_type_id: string; template: string; sort_order: number; enabled: number }[];
    const maps = db
      .prepare(
        "SELECT org_type_id, source_id, selector_json, enabled, sort_order FROM type_source_mappings ORDER BY id",
      )
      .all() as {
      org_type_id: string;
      source_id: string;
      selector_json: string;
      enabled: number;
      sort_order: number;
    }[];
    const sources = db
      .prepare("SELECT id, enabled, opt_in, precedence, title FROM sources ORDER BY sort_order")
      .all() as {
      id: string;
      enabled: number;
      opt_in: number;
      precedence: number;
      title: string;
    }[];
    return {
      types: types.map((t) => ({
        id: t.id,
        label: t.label,
        pluralLabel: t.plural_label,
        sortOrder: t.sort_order,
        enabled: t.enabled === 1,
        coverageNote: t.coverage_note,
        templates: tpls
          .filter((x) => x.org_type_id === t.id)
          .map((x) => ({ template: x.template, sortOrder: x.sort_order, enabled: x.enabled === 1 })),
      })),
      mappings: maps.map((m) => ({
        orgTypeId: m.org_type_id,
        sourceId: m.source_id,
        selector: JSON.parse(m.selector_json) as Record<string, unknown>,
        enabled: m.enabled === 1,
        sortOrder: m.sort_order,
      })),
      sources: sources.map((s) => ({
        id: s.id,
        enabled: s.enabled === 1,
        optIn: s.opt_in === 1,
        precedence: s.precedence,
        title: s.title,
      })),
    };
  } finally {
    db.close();
  }
}
