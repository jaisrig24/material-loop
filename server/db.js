import 'dotenv/config';
import { createClient } from '@libsql/client';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const databasePath = process.env.DATABASE_PATH ? path.resolve(process.env.DATABASE_PATH) : path.resolve('data', 'materialloop.sqlite');
fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const remoteUrl = process.env.TURSO_DATABASE_URL?.trim();
const authToken = process.env.TURSO_AUTH_TOKEN?.trim();
if (remoteUrl && !remoteUrl.startsWith('file:') && !authToken) {
 throw new Error('TURSO_AUTH_TOKEN is required when TURSO_DATABASE_URL points to a remote database.');
}
if (process.env.NODE_ENV === 'production' && (!remoteUrl || remoteUrl.startsWith('file:'))) {
 throw new Error('Production requires a remote TURSO_DATABASE_URL. Local SQLite is not persistent on Render Free.');
}
const client = createClient({
 url: remoteUrl || pathToFileURL(databasePath).href,
 ...(authToken ? { authToken } : {})
});
const transactionContext = new AsyncLocalStorage();
const executor = () => transactionContext.getStore() || client;
const db = {
 prepare(sql) {
  return {
   async all(...args) {
    const result = await executor().execute({ sql, args });
    return result.rows.map(row => ({ ...row }));
   },
   async get(...args) {
    const result = await executor().execute({ sql, args });
    return result.rows[0] ? { ...result.rows[0] } : undefined;
   },
   async run(...args) {
    const result = await executor().execute({ sql, args });
    return {
     changes: Number(result.rowsAffected),
     lastInsertRowid: result.lastInsertRowid === undefined ? undefined : Number(result.lastInsertRowid)
    };
   }
  };
 },
 async exec(sql) {
  await executor().executeMultiple(sql);
 },
 async pragma(statement) {
  if (remoteUrl && /^journal_mode\s*=/i.test(statement)) return;
  await executor().execute(`PRAGMA ${statement}`);
 },
 transaction(callback) {
  const executeTransaction = async (...args) => {
   const transaction = await client.transaction('write');
   try {
    const result = await transactionContext.run(transaction, () => callback(...args));
    await transaction.commit();
    return result;
   } catch (error) {
    await transaction.rollback();
    throw error;
   }
  };
  executeTransaction.immediate = executeTransaction;
  return executeTransaction;
 }
};

await db.pragma('foreign_keys = ON');
await db.pragma('journal_mode = WAL');
await db.exec(`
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

// Unified marketplace profile and secondary features. Personal details live
// only on the common user record; buyer/seller capabilities share that account.
const userColumns = new Set((await db.prepare('PRAGMA table_info(users)').all()).map(column => column.name));
const addUserColumn = async (column, definition) => {
 if (!userColumns.has(column)) await db.exec(`ALTER TABLE users ADD COLUMN ${column} ${definition}`);
};
await addUserColumn('address', "TEXT NOT NULL DEFAULT ''");
await addUserColumn('state', "TEXT NOT NULL DEFAULT ''");
await addUserColumn('postal_code', "TEXT NOT NULL DEFAULT ''");
await addUserColumn('profile_image', "TEXT NOT NULL DEFAULT ''");
await addUserColumn('active_mode', "TEXT NOT NULL DEFAULT 'Buyer'");
await addUserColumn('buyer_enabled', 'INTEGER NOT NULL DEFAULT 1');
await addUserColumn('seller_enabled', 'INTEGER NOT NULL DEFAULT 1');
await addUserColumn('is_active', 'INTEGER NOT NULL DEFAULT 1');
await addUserColumn('token_version', 'INTEGER NOT NULL DEFAULT 0');
await addUserColumn('notify_email', 'INTEGER NOT NULL DEFAULT 1');
await addUserColumn('notify_messages', 'INTEGER NOT NULL DEFAULT 1');
await addUserColumn('notify_requests', 'INTEGER NOT NULL DEFAULT 1');
await addUserColumn('notify_listings', 'INTEGER NOT NULL DEFAULT 1');
await addUserColumn('show_profile_publicly', 'INTEGER NOT NULL DEFAULT 1');
await db.exec("UPDATE users SET active_mode=CASE WHEN role='Seller' THEN 'Seller' ELSE 'Buyer' END WHERE active_mode='' OR active_mode IS NULL");

await db.exec(`
CREATE TABLE IF NOT EXISTS password_reset_tokens (
 token_hash TEXT PRIMARY KEY,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 expires_at TEXT NOT NULL,
 used_at TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_tokens(user_id,expires_at);
`);

const materialColumnsForLocation = new Set((await db.prepare('PRAGMA table_info(materials)').all()).map(column => column.name));
if (!materialColumnsForLocation.has('latitude')) await db.exec('ALTER TABLE materials ADD COLUMN latitude REAL');
if (!materialColumnsForLocation.has('longitude')) await db.exec('ALTER TABLE materials ADD COLUMN longitude REAL');
if (!materialColumnsForLocation.has('store_location_visible')) await db.exec('ALTER TABLE materials ADD COLUMN store_location_visible INTEGER NOT NULL DEFAULT 1');

await db.exec(`
CREATE TABLE IF NOT EXISTS seller_locations (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 seller_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
 store_name TEXT NOT NULL DEFAULT '',
 address TEXT NOT NULL DEFAULT '',
 city TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL DEFAULT '',
 postal_code TEXT NOT NULL DEFAULT '',
 latitude REAL,
 longitude REAL,
 visible INTEGER NOT NULL DEFAULT 1,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS conversations (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 material_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
 request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
 buyer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 seller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(material_id,buyer_id,seller_id)
);
CREATE TABLE IF NOT EXISTS chat_messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 message TEXT NOT NULL,
 read_at TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS chat_reports (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 reason TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'Open',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS wishlists (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(user_id,material_id)
);
CREATE TABLE IF NOT EXISTS refund_requests (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 exchange_id INTEGER REFERENCES exchanges(id) ON DELETE SET NULL,
 buyer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 seller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 material_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
 reason TEXT NOT NULL,
 details TEXT NOT NULL DEFAULT '',
 evidence_image TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'Requested',
 seller_response TEXT NOT NULL DEFAULT '',
 admin_notes TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS exchange_proposals (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 proposer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 offered_material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
 requested_material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
 offered_quantity REAL NOT NULL CHECK(offered_quantity > 0),
 requested_quantity REAL NOT NULL CHECK(requested_quantity > 0),
 status TEXT NOT NULL DEFAULT 'Proposed',
 message TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_conversations_users ON conversations(buyer_id,seller_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation ON chat_messages(conversation_id,created_at);
CREATE INDEX IF NOT EXISTS idx_refunds_buyer ON refund_requests(buyer_id);
CREATE INDEX IF NOT EXISTS idx_refunds_seller ON refund_requests(seller_id);
CREATE INDEX IF NOT EXISTS idx_exchange_proposals_users ON exchange_proposals(proposer_id,recipient_id);
`);

// Additive migrations keep existing listings, requests, and accounts intact.
const materialColumns = new Set((await db.prepare('PRAGMA table_info(materials)').all()).map(column => column.name));
const searchColumns = new Set((await db.prepare('PRAGMA table_info(search_history)').all()).map(column => column.name));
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
 if (!materialColumns.has(column)) await db.exec(`ALTER TABLE materials ADD COLUMN ${column} ${definition}`);
}
if(!searchColumns.has('condition'))await db.exec("ALTER TABLE search_history ADD COLUMN condition TEXT DEFAULT ''");
if(!searchColumns.has('quality'))await db.exec("ALTER TABLE search_history ADD COLUMN quality TEXT DEFAULT ''");
if(!(await db.prepare("SELECT 1 FROM schema_migrations WHERE version='material-stock-v1'").get())){
 const stockMigration=db.transaction(async()=>{
  await db.exec(`UPDATE materials SET allocated_quantity=COALESCE((SELECT SUM(COALESCE(agreed_quantity,0)) FROM requests r WHERE r.material_id=materials.id AND r.status IN ('Accepted','Completed')),0),total_quantity=quantity+COALESCE((SELECT SUM(COALESCE(agreed_quantity,0)) FROM requests r WHERE r.material_id=materials.id AND r.status IN ('Accepted','Completed')),0)`);
  await db.prepare("INSERT INTO schema_migrations (version) VALUES ('material-stock-v1')").run();
 });
 await stockMigration.immediate();
}
await db.exec("UPDATE materials SET stored_at=COALESCE(stored_at,substr(created_at,1,10),date('now'))");
await db.exec("UPDATE materials SET quality_review_status='Pending' WHERE condition='Damaged' AND quality_review_status='None'");

const initialRules = [
 ['wood',365,14,30], ['plastic',730,21,45], ['metal',null,14,60],
 ['cardboard',180,7,21], ['fabric',365,14,30], ['other',null,14,30]
];
const putRule = db.prepare('INSERT OR IGNORE INTO storage_rules (category,max_storage_days,priority_days_before_use_by,fresh_days) VALUES (?,?,?,?)');
for (const rule of initialRules) await putRule.run(...rule);

await db.prepare(`INSERT INTO material_events (material_id,material_code,event_type,details,snapshot)
 SELECT m.id,'ML-'||printf('%06d',m.id),'listed','Listing available during material history migration',json_object('quantity',m.quantity,'unit',m.unit,'status',m.status)
 FROM materials m WHERE NOT EXISTS (SELECT 1 FROM material_events e WHERE e.material_id=m.id AND e.event_type='listed')`).run();
export default db;
