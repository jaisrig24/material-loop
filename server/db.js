import 'dotenv/config';
import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';

const databasePath = process.env.DATABASE_PATH ? path.resolve(process.env.DATABASE_PATH) : path.resolve('data', 'materialloop.sqlite');
fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const db = new Database(databasePath);
db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
 password_hash TEXT NOT NULL, phone TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('Buyer','Seller')),
 city TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS materials (
 id INTEGER PRIMARY KEY AUTOINCREMENT, seller_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL,
 category TEXT NOT NULL, description TEXT DEFAULT '', quantity REAL NOT NULL CHECK(quantity >= 0), unit TEXT NOT NULL DEFAULT 'kg',
 condition TEXT NOT NULL, location TEXT NOT NULL, price REAL, image TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'Available',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS requests (
 id INTEGER PRIMARY KEY AUTOINCREMENT, material_id INTEGER NOT NULL REFERENCES materials(id), buyer_id INTEGER NOT NULL REFERENCES users(id),
 requested_quantity REAL NOT NULL CHECK(requested_quantity > 0), agreed_quantity REAL, counter_quantity REAL,
 message TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'Pending', buyer_confirmed INTEGER NOT NULL DEFAULT 0,
 seller_confirmed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS exchanges (
 id INTEGER PRIMARY KEY AUTOINCREMENT, request_id INTEGER NOT NULL UNIQUE REFERENCES requests(id), material_id INTEGER NOT NULL REFERENCES materials(id),
 buyer_id INTEGER NOT NULL REFERENCES users(id), seller_id INTEGER NOT NULL REFERENCES users(id), quantity REAL NOT NULL,
 completed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, notes TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS search_history (
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), keyword TEXT DEFAULT '',
 category TEXT DEFAULT '', location TEXT DEFAULT '', quantity REAL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS admin_users (
 user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS schema_migrations (
 version TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS material_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, material_id INTEGER NOT NULL, material_code TEXT NOT NULL,
 event_type TEXT NOT NULL, details TEXT DEFAULT '', actor_id INTEGER, snapshot TEXT DEFAULT '{}',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS storage_rules (
 category TEXT PRIMARY KEY, max_storage_days INTEGER, priority_days_before_use_by INTEGER NOT NULL DEFAULT 14,
 fresh_days INTEGER NOT NULL DEFAULT 30, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS notifications (
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 material_id INTEGER, type TEXT NOT NULL, message TEXT NOT NULL, read_at TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_materials_category ON materials(category);
CREATE INDEX IF NOT EXISTS idx_requests_buyer ON requests(buyer_id);
CREATE INDEX IF NOT EXISTS idx_requests_material ON requests(material_id);
CREATE INDEX IF NOT EXISTS idx_material_events_material ON material_events(material_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id,read_at);
`);

// Additive migrations keep existing listings, requests, and accounts intact.
const materialColumns = new Set(db.prepare('PRAGMA table_info(materials)').all().map(column => column.name));
const searchColumns = new Set(db.prepare('PRAGMA table_info(search_history)').all().map(column => column.name));
const migrations = [
 ['stored_at', 'TEXT'],
 ['use_by_date', 'TEXT'],
 ['max_storage_days_override', 'INTEGER'],
 ['priority_level', "TEXT NOT NULL DEFAULT 'Fresh'"],
 ['archived_at', 'TEXT'],
 ['archive_reason', 'TEXT'],
 ['quality_review_status', "TEXT NOT NULL DEFAULT 'None'"],
 ['expired_notified_at', 'TEXT'],
 ['expired_previous_status', 'TEXT'],
 ['total_quantity', 'REAL NOT NULL DEFAULT 0'],
 ['allocated_quantity', 'REAL NOT NULL DEFAULT 0']
];
for (const [column, definition] of migrations) {
 if (!materialColumns.has(column)) db.exec(`ALTER TABLE materials ADD COLUMN ${column} ${definition}`);
}
if(!searchColumns.has('condition'))db.exec("ALTER TABLE search_history ADD COLUMN condition TEXT DEFAULT ''");
if(!searchColumns.has('quality'))db.exec("ALTER TABLE search_history ADD COLUMN quality TEXT DEFAULT ''");
if(!db.prepare("SELECT 1 FROM schema_migrations WHERE version='material-stock-v1'").get()){
 const stockMigration=db.transaction(()=>{db.exec(`UPDATE materials SET allocated_quantity=COALESCE((SELECT SUM(COALESCE(agreed_quantity,0)) FROM requests r WHERE r.material_id=materials.id AND r.status IN ('Accepted','Completed')),0),total_quantity=quantity+COALESCE((SELECT SUM(COALESCE(agreed_quantity,0)) FROM requests r WHERE r.material_id=materials.id AND r.status IN ('Accepted','Completed')),0)`);db.prepare("INSERT INTO schema_migrations (version) VALUES ('material-stock-v1')").run();});
 stockMigration.immediate();
}
db.exec("UPDATE materials SET stored_at=COALESCE(stored_at,substr(created_at,1,10),date('now'))");
db.exec("UPDATE materials SET quality_review_status='Pending' WHERE condition='Damaged' AND quality_review_status='None'");

const initialRules = [
 ['wood',365,14,30], ['plastic',730,21,45], ['metal',null,14,60],
 ['cardboard',180,7,21], ['fabric',365,14,30], ['other',null,14,30]
];
const putRule = db.prepare('INSERT OR IGNORE INTO storage_rules (category,max_storage_days,priority_days_before_use_by,fresh_days) VALUES (?,?,?,?)');
for (const rule of initialRules) putRule.run(...rule);

db.prepare(`INSERT INTO material_events (material_id,material_code,event_type,details,snapshot)
 SELECT m.id,'ML-'||printf('%06d',m.id),'listed','Listing available during material history migration',json_object('quantity',m.quantity,'unit',m.unit,'status',m.status)
 FROM materials m WHERE NOT EXISTS (SELECT 1 FROM material_events e WHERE e.material_id=m.id AND e.event_type='listed')`).run();
export default db;
