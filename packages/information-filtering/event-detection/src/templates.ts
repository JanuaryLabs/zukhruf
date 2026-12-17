import { hash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import type { SqliteDatabase } from '@zukhruf/database/sqlite';

import type { Design } from './design.ts';
import type { Report } from './event-detector.ts';
import { type IsTemplate, LeadRule } from './lead.ts';

const none: IsTemplate = () => false;

// The segments of the reports of each publisher. The rows derive from the
// reports, so the database provisions the table with rows 'replace', as the
// tables of the detector.
const SEGMENTS = {
  name: '@zukhruf/event-detection/templates',
  statements: [
    `CREATE TABLE event_segment (
  publisher TEXT NOT NULL,
  -- A hash of the segment in lower case, with one space between words.
  segment TEXT NOT NULL,
  report TEXT NOT NULL,
  PRIMARY KEY (publisher, segment, report)
) STRICT, WITHOUT ROWID`,
  ],
};

// The segments that a publisher repeats in its reports: banners, promotions,
// player widgets and other text of the site template. A segment is a
// template when at least templateReports reports of one publisher hold it.
// This is site-level template detection (Bar-Yossef and Rajagopalan, WWW
// 2002): text that many pages of one site share is not the content of a
// page. It keeps the key of each segment of each report with a publisher in
// event_segment. Each call provisions the table first.
export class Templates {
  readonly #root: SqliteDatabase;
  readonly #database: DatabaseSync;
  readonly #rule: Design['lead'];
  readonly #lead: LeadRule;

  constructor(database: SqliteDatabase, rule: Design['lead']) {
    this.#root = database;
    this.#database = database.connection;
    this.#rule = rule;
    this.#lead = new LeadRule(rule);
  }

  // Keeps the segments of each report with a publisher. Call it for all the
  // reports of an add before their leads, so the reports of one add count
  // for each other.
  observe(reports: readonly Report[]): void {
    this.provision();
    if (this.#rule.clean?.templateReports == null) return;
    const insert = this.#database.prepare(
      'INSERT OR IGNORE INTO "event_segment" ("publisher", "segment", "report") VALUES (?, ?, ?)',
    );
    for (const report of reports)
      if (report.publisher !== undefined)
        for (const key of new Set(
          this.#lead.segments(report.body).map(({ key }) => key),
        ))
          insert.run(report.publisher, shortHash(key), report.id);
  }

  // The test of the template segments of one publisher. A report without a
  // publisher has no template segment.
  of(publisher: string | undefined): IsTemplate {
    this.provision();
    const reports = this.#rule.clean?.templateReports;
    if (reports == null || publisher === undefined) return none;
    const templates = new Set(
      this.#database
        .prepare(
          'SELECT "segment" FROM "event_segment" WHERE "publisher" = ? GROUP BY "segment" HAVING count(*) >= ?',
        )
        .all(publisher, reports)
        .map((row) => String(row.segment)),
    );
    return templates.size === 0 ? none : (key) => templates.has(shortHash(key));
  }

  provision(): void {
    this.#root.provision(SEGMENTS, { rows: 'replace' });
  }
}

function shortHash(key: string): string {
  return hash('sha256', key, 'base64url').slice(0, 22);
}
