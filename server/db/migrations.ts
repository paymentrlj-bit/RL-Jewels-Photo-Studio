// Versioned schema migrations, tracked with SQLite's built-in `user_version`
// pragma. Each entry runs exactly once, in order, inside a transaction.
//
// Rules for changing this file:
//   - NEVER edit a migration that has already shipped. Add a new one.
//   - Migrations run automatically at boot, before the server accepts traffic.
//
// The store's whole shoot history lives in this database, so a botched
// migration is a data-loss event, not an inconvenience.

import type BetterSqlite3 from 'better-sqlite3';

interface Migration {
  version: number;
  name: string;
  up: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    up: `
      -- Real per-person accounts. v1 had two shared passwords, which made
      -- every "who shot this product" field unverifiable self-reported text.
      CREATE TABLE users (
        id             TEXT PRIMARY KEY,
        username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name   TEXT NOT NULL DEFAULT '',
        password_hash  TEXT NOT NULL,
        is_admin       INTEGER NOT NULL DEFAULT 0,
        is_active      INTEGER NOT NULL DEFAULT 1,
        created_at     TEXT NOT NULL,
        last_login_at  TEXT
      );

      -- Backs the brute-force lockout on /api/login.
      CREATE TABLE login_attempts (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        username   TEXT NOT NULL,
        ip         TEXT NOT NULL DEFAULT '',
        success    INTEGER NOT NULL,
        at         TEXT NOT NULL
      );
      CREATE INDEX idx_login_attempts_lookup ON login_attempts (username, at);

      -- A shoot session: staff open a batch, run items through it, close it
      -- and export the batch as one unit. v1 had no grouping at all, which
      -- is why it could only ever handle one product at a time.
      CREATE TABLE batches (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        created_by  TEXT NOT NULL REFERENCES users(id),
        created_at  TEXT NOT NULL,
        closed_at   TEXT
      );

      CREATE TABLE products (
        id                     TEXT PRIMARY KEY,
        batch_id               TEXT REFERENCES batches(id) ON DELETE SET NULL,
        cpc                    TEXT NOT NULL DEFAULT '',
        -- The ProductId half of the CPC (see cpcMaster). Indexed because
        -- "have we already shot this product?" is the single most valuable
        -- question a 3,247-SKU catalogue run needs answered, and v1 could
        -- not answer it at all.
        catalog_product_id     TEXT,
        name                   TEXT NOT NULL DEFAULT '',
        description            TEXT NOT NULL DEFAULT '',
        seo_meta_title         TEXT NOT NULL DEFAULT '',
        seo_meta_description   TEXT NOT NULL DEFAULT '',
        seo_keywords           TEXT NOT NULL DEFAULT '',
        image_alt_text         TEXT NOT NULL DEFAULT '',
        url_slug               TEXT NOT NULL DEFAULT '',
        item_type              TEXT NOT NULL DEFAULT '',
        purity                 TEXT NOT NULL DEFAULT '22kt',
        gender                 TEXT NOT NULL DEFAULT 'unisex',
        size                   TEXT NOT NULL DEFAULT 'DEFAULT',
        gross_weight_grams     TEXT NOT NULL DEFAULT '',
        other_weight_grams     TEXT NOT NULL DEFAULT '',
        net_weight_grams       TEXT NOT NULL DEFAULT '',
        -- draft -> queued -> processing -> awaiting_review -> approved -> exported
        -- plus the terminal-ish needs_reshoot and failed.
        status                 TEXT NOT NULL DEFAULT 'draft',
        review_note            TEXT NOT NULL DEFAULT '',
        audit_checklist        TEXT,
        audit_reason           TEXT NOT NULL DEFAULT '',
        model_used             TEXT NOT NULL DEFAULT '',
        attempt_count          INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd     REAL NOT NULL DEFAULT 0,
        created_by             TEXT NOT NULL REFERENCES users(id),
        created_at             TEXT NOT NULL,
        updated_at             TEXT NOT NULL,
        approved_at            TEXT,
        exported_at            TEXT
      );
      CREATE INDEX idx_products_status    ON products (status);
      CREATE INDEX idx_products_batch     ON products (batch_id);
      CREATE INDEX idx_products_catalogid ON products (catalog_product_id);
      CREATE INDEX idx_products_cpc       ON products (cpc);

      -- Images are files on disk; only their metadata lives here. Holding
      -- multi-megabyte base64 in the database (or, as v1 did, in React state
      -- and 20MB JSON bodies) does not survive a real catalogue run.
      CREATE TABLE photos (
        id          TEXT PRIMARY KEY,
        product_id  TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        kind        TEXT NOT NULL,
        filename    TEXT NOT NULL,
        mime_type   TEXT NOT NULL,
        bytes       INTEGER NOT NULL DEFAULT 0,
        source      TEXT NOT NULL DEFAULT 'upload',
        created_at  TEXT NOT NULL
      );
      CREATE INDEX idx_photos_product ON photos (product_id, kind);

      -- The work queue. Staff capture fast and walk away; these rows are
      -- what the background workers chew through.
      CREATE TABLE jobs (
        id            TEXT PRIMARY KEY,
        product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        type          TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'queued',
        priority      INTEGER NOT NULL DEFAULT 0,
        attempts      INTEGER NOT NULL DEFAULT 0,
        max_attempts  INTEGER NOT NULL DEFAULT 3,
        payload       TEXT NOT NULL DEFAULT '{}',
        result        TEXT,
        last_error    TEXT NOT NULL DEFAULT '',
        stage         TEXT NOT NULL DEFAULT '',
        locked_by     TEXT,
        locked_at     TEXT,
        created_at    TEXT NOT NULL,
        started_at    TEXT,
        finished_at   TEXT
      );
      CREATE INDEX idx_jobs_claim   ON jobs (status, priority DESC, created_at);
      CREATE INDEX idx_jobs_product ON jobs (product_id);

      -- Local durable event log. Mirrors to Axiom when configured; unlike v1
      -- this copy survives a container restart on its own, because it sits in
      -- the same persisted volume as everything else.
      CREATE TABLE events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        at         TEXT NOT NULL,
        type       TEXT NOT NULL,
        username   TEXT NOT NULL DEFAULT '',
        is_admin   INTEGER NOT NULL DEFAULT 0,
        payload    TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX idx_events_at   ON events (at);
      CREATE INDEX idx_events_type ON events (type, at);

      -- Admin-editable settings (currently the enhance prompt). v1 kept this
      -- in browser localStorage, so every staff device had its own copy and
      -- a prompt fix reached nobody else.
      CREATE TABLE settings (
        key         TEXT PRIMARY KEY,
        value       TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        updated_by  TEXT
      );
    `,
  },
  {
    version: 2,
    name: 'fix requests; net weight always gross minus other',
    up: `
      -- Every correction staff ask for (the one-tap fixes in Review, and the
      -- reasons given when sending a piece for reshoot), plus the audit's own
      -- fidelity failures. Kept per POS style name so the next piece of the
      -- same style is warned about the mistakes made on the last ones - the
      -- "design memory" the enhance prompt reads from.
      CREATE TABLE fix_requests (
        id          TEXT PRIMARY KEY,
        product_id  TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        style_key   TEXT NOT NULL DEFAULT '',
        category    TEXT NOT NULL DEFAULT '',
        issues      TEXT NOT NULL DEFAULT '[]',
        note        TEXT NOT NULL DEFAULT '',
        source      TEXT NOT NULL DEFAULT 'staff',
        created_by  TEXT,
        created_at  TEXT NOT NULL
      );
      CREATE INDEX idx_fix_requests_style    ON fix_requests (style_key, created_at);
      CREATE INDEX idx_fix_requests_category ON fix_requests (category, created_at);

      -- Net weight used to be typed, or filled once and then left stale when
      -- the gross changed. It is now always gross minus other; bring every
      -- existing row into line. Rows whose weights are not plain numbers, or
      -- whose other weight exceeds the gross, are left for a person to fix.
      UPDATE products
         SET net_weight_grams = printf('%.3f',
               (ROUND(CAST(TRIM(gross_weight_grams) AS REAL) * 1000)
                - ROUND(COALESCE(CAST(NULLIF(TRIM(other_weight_grams), '') AS REAL), 0) * 1000)) / 1000.0)
       WHERE TRIM(gross_weight_grams) <> ''
         AND TRIM(gross_weight_grams) NOT GLOB '*[^0-9.]*'
         AND TRIM(other_weight_grams) NOT GLOB '*[^0-9.]*'
         AND COALESCE(CAST(NULLIF(TRIM(other_weight_grams), '') AS REAL), 0) <= CAST(TRIM(gross_weight_grams) AS REAL);
    `,
  },
  {
    version: 3,
    name: 'fidelity risk score on every product',
    up: `
      -- How risky the AI render of each piece looked (see catalog/risk.ts).
      -- Recorded for every product so approved and rejected pieces can be
      -- compared against it later.
      ALTER TABLE products ADD COLUMN risk_score   INTEGER;
      ALTER TABLE products ADD COLUMN risk_tier    TEXT NOT NULL DEFAULT '';
      ALTER TABLE products ADD COLUMN risk_reasons TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 4,
    name: 'quick design tags, staff note, learned tag vocabulary',
    up: `
      -- tags: what staff tapped when shooting; ai_tags: what the identity check saw.
      ALTER TABLE products ADD COLUMN tags       TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE products ADD COLUMN ai_tags    TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE products ADD COLUMN staff_note TEXT NOT NULL DEFAULT '';

      -- The learned per-category tag list. 'approved' counts pieces approved
      -- with the tag, 'picked' counts times staff tapped it.
      CREATE TABLE tag_vocab (
        category   TEXT NOT NULL,
        tag        TEXT NOT NULL,
        picked     INTEGER NOT NULL DEFAULT 0,
        approved   INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (category, tag)
      );
    `,
  },
  {
    version: 5,
    name: 'selling price per product, for sharing and the catalogue feed',
    up: `
      -- Rupees, digits only. Typed by staff when sharing; the Meta catalogue
      -- feed lists only products that have one, so a wrong price can never be
      -- published by guesswork.
      ALTER TABLE products ADD COLUMN price_inr TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 6,
    name: 'visual fingerprints for duplicate and similar-product search',
    up: `
      -- One row per product per kind of photo (see similarity/features.ts).
      -- 'kind' is the key to growing this later: a learned embedding model
      -- becomes just another kind, searched by the same code.
      CREATE TABLE product_vectors (
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        kind       TEXT NOT NULL,
        dim        INTEGER NOT NULL,
        vec        BLOB NOT NULL,
        dhash      TEXT NOT NULL DEFAULT '',
        aspect     REAL NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (product_id, kind)
      );
      CREATE INDEX idx_product_vectors_kind ON product_vectors (kind);
    `,
  },
  {
    version: 7,
    name: 'user roles: photographer, manager (admin stays the is_admin flag)',
    up: `
      -- Existing non-admin staff keep the ability to approve (they could before),
      -- so they become managers; an admin then moves photographers to the
      -- photographer role. New accounts are created as photographers by default.
      ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'manager';
    `,
  },
  {
    version: 8,
    name: 'archive: a deleted product is hidden from staff but kept for admins',
    up: `
      -- Staff "delete" a product and it disappears for them, but the row, its
      -- photos and its audit data are kept: a product that was thrown away is a
      -- product whose output was not good, which is exactly what the admin
      -- Archive tab exists to learn from.
      ALTER TABLE products ADD COLUMN archived_at TEXT;
      ALTER TABLE products ADD COLUMN archived_by TEXT;
      -- The status the product had when it was deleted (awaiting_review, needs_reshoot ...).
      ALTER TABLE products ADD COLUMN archived_status TEXT NOT NULL DEFAULT '';
      CREATE INDEX idx_products_archived ON products (archived_at);
    `,
  },
  {
    version: 9,
    name: 'why a product was deleted',
    up: `
      -- A code from catalog/deletionReasons.ts, and an optional few words.
      ALTER TABLE products ADD COLUMN archived_reason TEXT NOT NULL DEFAULT '';
      ALTER TABLE products ADD COLUMN archived_note TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 10,
    name: 'jobs can wait a few seconds before they are picked up',
    up: `
      -- Lets a burst of extra photos of one piece settle into ONE run instead of
      -- starting a full (paid) run per photo.
      ALTER TABLE jobs ADD COLUMN available_at TEXT;
    `,
  },
  {
    version: 11,
    name: 'how many AI pictures a product has had, and extra tries an admin allowed',
    up: `
      -- Every picture is paid for. A product gets a few tries; an admin can allow more.
      ALTER TABLE products ADD COLUMN ai_runs INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE products ADD COLUMN extra_tries INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 12,
    name: 'size measured off the cutting mat',
    up: `
      -- "4.2 x 1.8 cm", read by the AI off the 1 cm grid of the green A3 cutting
      -- mat the studio shoots on. '' when the photo was not on the mat.
      ALTER TABLE products ADD COLUMN measured_size TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 13,
    name: 'website catalogue: three angles and a model photo per piece',
    up: `
      -- One row per picture that was asked for. Rows are never reused:
      -- making one again adds a row, and the newest one that still matches the
      -- piece's photos and details (ref_version) is the current one.
      CREATE TABLE catalogue_media (
        id            TEXT PRIMARY KEY,
        product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        slot          TEXT NOT NULL,               -- angle1|angle2|angle3|extra|model
        view          TEXT NOT NULL DEFAULT '',    -- catalog/catalogueViews.ts code, or who wears it
        ref_version   TEXT NOT NULL,               -- fingerprint of photos + details it was made from
        depends_on    TEXT NOT NULL DEFAULT '',    -- the approved rows a model photo was made from
        status        TEXT NOT NULL DEFAULT 'pending', -- pending|ready|approved|failed|dismissed
        photo_id      TEXT REFERENCES photos(id) ON DELETE SET NULL,
        job_id        TEXT NOT NULL DEFAULT '',
        fix_codes     TEXT NOT NULL DEFAULT '[]',
        fix_note      TEXT NOT NULL DEFAULT '',
        check_result  TEXT NOT NULL DEFAULT '',    -- JSON of the automatic comparison
        facts         TEXT NOT NULL DEFAULT '',    -- counted detail, reused by the next picture
        error         TEXT NOT NULL DEFAULT '',
        is_test       INTEGER NOT NULL DEFAULT 0,  -- 1 = made by the test generator, not the AI
        cost_usd      REAL,                        -- NULL = not known
        created_by    TEXT NOT NULL DEFAULT '',
        created_at    TEXT NOT NULL,
        finished_at   TEXT,
        reviewed_by   TEXT NOT NULL DEFAULT '',
        reviewed_at   TEXT
      );
      CREATE INDEX idx_catalogue_media_product ON catalogue_media(product_id, slot, created_at);

      -- Which store photo shows which side of the piece.
      CREATE TABLE catalogue_references (
        photo_id   TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        view       TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- What staff chose for a piece. '' = not chosen, the usual rule applies.
      -- angle3_view: the close-up, because the third side cannot be photographed.
      -- model: 'female' or 'male'.
      CREATE TABLE catalogue_choices (
        product_id  TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
        angle3_view TEXT NOT NULL DEFAULT '',
        model       TEXT NOT NULL DEFAULT ''
      );
    `,
  },
];

export function runMigrations(db: BetterSqlite3.Database): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  const pending = MIGRATIONS.filter((m) => m.version > current).sort((a, b) => a.version - b.version);

  if (pending.length === 0) return;

  for (const migration of pending) {
    const apply = db.transaction(() => {
      db.exec(migration.up);
      // pragma values cannot be bound as parameters, and `version` here comes
      // from this file's own literal integers, never from user input.
      db.pragma(`user_version = ${migration.version}`);
    });
    apply();
    console.log(`[db] migration ${migration.version} applied: ${migration.name}`);
  }
}

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
