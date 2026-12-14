import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from './db.js';
import asyncRoute from './async-route.js';
import {createNotification} from './notifications.js';

const uploadDir=path.join(path.dirname(fileURLToPath(import.meta.url)),'uploads');
const today = () => new Date().toISOString().slice(0, 10);
const passportCode = id => `ML-${String(id).padStart(6, '0')}`;
const rules = async () => new Map((await db.prepare('SELECT * FROM storage_rules').all()).map(row => [row.category, row]));
function ageInDays(date) {
 if (!date) return 0;
 const start = new Date(`${date}T00:00:00Z`).getTime();
 return Math.max(0, Math.floor((Date.now() - start) / 86400000));
}
function snapshot(material) {
 return JSON.stringify({name:material.name,category:material.category,quantity:material.quantity,total_quantity:material.total_quantity,allocated_quantity:material.allocated_quantity,unit:material.unit,condition:material.condition,quality_review_status:material.quality_review_status,status:material.status,archive_reason:material.archive_reason,stored_at:material.stored_at,use_by_date:material.use_by_date});
}
export async function recordMaterialEvent(material, eventType, details='', actorId=null) {
 if (!material) return;
 (await db.prepare('INSERT INTO material_events (material_id,material_code,event_type,details,actor_id,snapshot) VALUES (?,?,?,?,?,?)')
  .run(material.id,passportCode(material.id),eventType,details,actorId,snapshot(material)));
}
async function notify(userId, materialId, type, message) {
 (await createNotification(userId,type,message,materialId));
}
function materialWithLifecycle(row, ruleMap) {
 const rule=ruleMap.get(row.category);
 const storedAt=row.stored_at||row.created_at?.slice(0,10)||today();
 const storedDays=ageInDays(storedAt);
 const expiryDate=row.use_by_date||null;
 const daysUntilExpiry=expiryDate?Math.ceil((new Date(`${expiryDate}T00:00:00Z`).getTime()-new Date(`${today()}T00:00:00Z`).getTime())/86400000):null;
 const maxDays=row.max_storage_days_override??rule?.max_storage_days??null;
 let expiredReason='';
 if(expiryDate&&daysUntilExpiry<0) expiredReason=`Passed use-by date (${expiryDate})`;
 else if(maxDays!==null&&storedDays>maxDays) expiredReason=`Exceeded ${row.category} storage limit of ${maxDays} days`;
 let priority='Fresh';
 if(expiredReason) priority='Expired';
 else if(expiryDate&&daysUntilExpiry!==null&&daysUntilExpiry<=(rule?.priority_days_before_use_by??14)) priority='Urgent';
 else if(maxDays!==null&&maxDays-storedDays<=(rule?.priority_days_before_use_by??14)) priority='Urgent';
 else if(storedDays>(rule?.fresh_days??30)) priority='Moderate';
 return { ...row, passport_id:passportCode(row.id), stored_at:storedAt, stored_days:storedDays, days_until_use_by:daysUntilExpiry, priority_level:priority, expired_reason:expiredReason, max_storage_days:maxDays, pending_quantity:row.pending_quantity??0 };
}
export async function sweepMaterialLifecycle() {
 const ruleMap=(await rules());
 const sweep=db.transaction(async ()=>{
  const rows=(await db.prepare("SELECT * FROM materials WHERE status NOT IN ('Archived','Removed')").all());
  for(const row of rows){
  const computed=materialWithLifecycle(row,ruleMap);
  const shouldExpire=Boolean(computed.expired_reason);
  const previousStatus=row.status;
  const nextStatus=shouldExpire?'Expired':(previousStatus==='Expired'?(row.expired_previous_status||(row.quantity>0?'Available':'Out of Stock')):previousStatus);
  const changed=previousStatus!==nextStatus||row.priority_level!==computed.priority_level;
  if(changed){
  (await db.prepare('UPDATE materials SET status=?,priority_level=?,expired_previous_status=CASE WHEN ?=1 THEN COALESCE(expired_previous_status,?) WHEN ?=0 THEN NULL ELSE expired_previous_status END,expired_notified_at=CASE WHEN ?=1 THEN COALESCE(expired_notified_at,CURRENT_TIMESTAMP) ELSE expired_notified_at END,updated_at=CURRENT_TIMESTAMP WHERE id=?')
   .run(nextStatus,computed.priority_level,shouldExpire?1:0,previousStatus,shouldExpire?1:0,shouldExpire?1:0,row.id));
  const fresh={...row,status:nextStatus,priority_level:computed.priority_level,expired_previous_status:shouldExpire?(row.expired_previous_status||previousStatus):null};
   (await recordMaterialEvent(fresh,shouldExpire?'expired':'lifecycle_updated',shouldExpire?computed.expired_reason:`Priority ${computed.priority_level}`));
   if(shouldExpire&&previousStatus!=='Expired') await notify(row.seller_id,row.id,'material_expired',`${row.name} was hidden from buyers: ${computed.expired_reason}. Review or update the listing.`);
  else if(computed.priority_level==='Urgent'&&row.priority_level!=='Urgent') await notify(row.seller_id,row.id,'material_priority',`${row.name} is now a priority listing. Consider arranging an exchange soon.`);
  }
  }
 });
 (await sweep.immediate());
}
export async function listMaterialsWithLifecycle(rows) {
 const ruleMap=(await rules());
 return rows.map(row=>materialWithLifecycle(row,ruleMap));
}
export function createMaterialIntelligenceRouter({auth,role,scoreMatch}) {
 const router=express.Router();
 router.get('/materials/:id/passport',asyncRoute(async (req,res)=>{
  (await sweepMaterialLifecycle());
  const material=(await db.prepare("SELECT m.*,CASE WHEN u.show_profile_publicly=1 THEN u.name ELSE 'MaterialLoop member' END AS seller_name,CASE WHEN u.show_profile_publicly=1 THEN u.city ELSE '' END AS seller_city FROM materials m JOIN users u ON u.id=m.seller_id WHERE m.id=?").get(req.params.id));
  if(!material)return res.status(404).json({error:'Material passport not found.'});
  const enriched=(await listMaterialsWithLifecycle([material]))[0];
  const events=(await db.prepare('SELECT id,material_code,event_type,details,snapshot,created_at FROM material_events WHERE material_id=? ORDER BY id DESC LIMIT 100').all(material.id)).map(event=>({...event,snapshot:JSON.parse(event.snapshot||'{}')}));
  const exchangeHistory=(await db.prepare('SELECT e.quantity,e.completed_at,e.notes,r.status FROM exchanges e JOIN requests r ON r.id=e.request_id WHERE e.material_id=? ORDER BY e.id DESC').all(material.id));
  res.json({passport:{...enriched,seller:{name:material.seller_name,city:material.seller_city},events,exchange_history:exchangeHistory}});
 }));
 router.get('/seller/demand',auth,asyncRoute(async (_req,res)=>{
  (await sweepMaterialLifecycle());
  const searchDemand=(await db.prepare("SELECT category,COUNT(*) AS searches,COALESCE(SUM(quantity),0) AS quantity FROM search_history WHERE category<>'' GROUP BY category").all());
  const requestDemand=(await db.prepare("SELECT m.category,COUNT(*) AS requests,COALESCE(SUM(CASE WHEN r.status='Countered' THEN COALESCE(r.counter_quantity,r.requested_quantity) ELSE r.requested_quantity END),0) AS quantity FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.status IN ('Pending','Countered','Accepted','Completed') GROUP BY m.category").all());
  const map=new Map();
  for(const category of [...searchDemand,...requestDemand]){
   const row=map.get(category.category)||{category:category.category,searches:0,requests:0,quantity:0};
   row.searches+=category.searches||0;row.requests+=category.requests||0;row.quantity+=category.quantity||0;map.set(category.category,row);
  }
  const trending=[...map.values()].map(item=>({...item,demand_score:item.searches+item.requests*3})).sort((a,b)=>b.demand_score-a.demand_score);
  const materials=(await db.prepare("SELECT category,COUNT(*) AS listings,COALESCE(SUM(quantity),0) AS available_quantity FROM materials WHERE status='Available' GROUP BY category").all());
  const opportunities=trending.map(demand=>({...demand,available_listings:materials.find(item=>item.category===demand.category)?.listings||0,opportunity:(demand.searches+demand.requests*3)/Math.max(1,materials.find(item=>item.category===demand.category)?.listings||0)})).sort((a,b)=>b.opportunity-a.opportunity);
  res.json({trending,opportunities,totals:{searches:searchDemand.reduce((n,r)=>n+r.searches,0),requests:requestDemand.reduce((n,r)=>n+r.requests,0)}});
 }));
 router.get('/notifications',auth,asyncRoute(async (req,res)=>{
  (await sweepMaterialLifecycle());
  const rows=(await db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50').all(req.user.id));
  res.json({notifications:rows,unread:rows.filter(row=>!row.read_at).length});
 }));
 router.patch('/notifications/:id/read',auth,asyncRoute(async (req,res)=>{
  (await db.prepare('UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?').run(req.params.id,req.user.id));
  res.json({ok:true});
 }));
 router.get('/admin/storage-rules',auth,role('Admin'),asyncRoute(async (_req,res)=>res.json({rules:(await db.prepare('SELECT * FROM storage_rules ORDER BY category').all())})));
 router.get('/admin/history',auth,role('Admin'),asyncRoute(async (req,res)=>{
  const limit=Math.min(250,Math.max(1,Number(req.query.limit)||100));
  const events=(await db.prepare(`SELECT e.*,COALESCE(m.name,e.material_code) AS material_name,u.name AS actor_name
   FROM material_events e LEFT JOIN materials m ON m.id=e.material_id LEFT JOIN users u ON u.id=e.actor_id
   ORDER BY e.id DESC LIMIT ?`).all(limit)).map(event=>({...event,snapshot:JSON.parse(event.snapshot||'{}')}));
  res.json({events});
 }));
 router.put('/admin/storage-rules/:category',auth,role('Admin'),asyncRoute(async (req,res)=>{
  const {max_storage_days,priority_days_before_use_by,fresh_days}=req.body;
  const max=max_storage_days===''||max_storage_days===null?null:Number(max_storage_days);
  const priority=Number(priority_days_before_use_by);const fresh=Number(fresh_days);
  if((max!==null&&(!Number.isInteger(max)||max<1))||!Number.isInteger(priority)||priority<0||priority>365||!Number.isInteger(fresh)||fresh<0||fresh>3650)return res.status(400).json({error:'Enter valid storage days and priority thresholds.'});
  const exists=(await db.prepare('SELECT category FROM storage_rules WHERE category=?').get(req.params.category));
  if(!exists)return res.status(404).json({error:'Storage rule not found.'});
  (await db.prepare('UPDATE storage_rules SET max_storage_days=?,priority_days_before_use_by=?,fresh_days=?,updated_at=CURRENT_TIMESTAMP WHERE category=?').run(max,priority,fresh,req.params.category));
  (await sweepMaterialLifecycle());
  res.json({rule:(await db.prepare('SELECT * FROM storage_rules WHERE category=?').get(req.params.category))});
 }));
 router.get('/admin/dashboard',auth,role('Admin'),asyncRoute(async (_req,res)=>{
  (await sweepMaterialLifecycle());
  const count=async sql=>(await db.prepare(sql).get()).count;
  const [totalMaterials,available,allocated,highDemand,priority,expired,qualityReview,archived,completedExchanges,totalQuantity,allocatedQuantity,pendingQuantity,remainingQuantity]=await Promise.all([
   count('SELECT COUNT(*) AS count FROM materials'),
   count("SELECT COUNT(*) AS count FROM materials WHERE status='Available'"),
   count("SELECT COUNT(*) AS count FROM materials WHERE status='Out of Stock'"),
   count("SELECT COUNT(*) AS count FROM (SELECT category FROM search_history WHERE category<>'' GROUP BY category HAVING COUNT(*)>=3 UNION SELECT m.category AS category FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.status<>'Rejected' GROUP BY m.category HAVING COUNT(*)>=3)"),
   count("SELECT COUNT(*) AS count FROM materials WHERE priority_level='Urgent' AND status='Available'"),
   count("SELECT COUNT(*) AS count FROM materials WHERE status='Expired'"),
   count("SELECT COUNT(*) AS count FROM materials WHERE quality_review_status='Pending'"),
   count("SELECT COUNT(*) AS count FROM materials WHERE status IN ('Archived','Removed')"),
   count('SELECT COUNT(*) AS count FROM exchanges'),
   db.prepare('SELECT COALESCE(SUM(total_quantity),0) AS quantity FROM materials').get().then(row=>row.quantity),
   db.prepare('SELECT COALESCE(SUM(allocated_quantity),0) AS quantity FROM materials').get().then(row=>row.quantity),
   db.prepare("SELECT COALESCE(SUM(requested_quantity),0) AS quantity FROM requests WHERE status IN ('Pending','Countered')").get().then(row=>row.quantity),
   db.prepare('SELECT COALESCE(SUM(quantity),0) AS quantity FROM materials').get().then(row=>row.quantity)
  ]);
  res.json({total_materials:totalMaterials,available,allocated,high_demand:highDemand,priority,expired,quality_review:qualityReview,archived,completed_exchanges:completedExchanges,total_quantity:totalQuantity,allocated_quantity:allocatedQuantity,pending_quantity:pendingQuantity,remaining_quantity:remainingQuantity});
 }));
 router.get('/admin/materials',auth,role('Admin'),asyncRoute(async (req,res)=>{
  (await sweepMaterialLifecycle());
  const {q='',status='',category='',condition='',quality='',priority='',sort='priority'}=req.query;
  const terms=[];const values=[];
  if(status){terms.push('m.status=?');values.push(status);}
  if(category){terms.push('m.category=?');values.push(category);}
  if(condition){terms.push('m.condition=?');values.push(condition);}
  if(quality){terms.push('m.quality_review_status=?');values.push(quality);}
  if(priority){terms.push('m.priority_level=?');values.push(priority);}
  if(q){terms.push('(m.name LIKE ? OR m.location LIKE ? OR u.name LIKE ? OR m.id=?)');values.push(`%${q}%`,`%${q}%`,`%${q}%`,Number(q)||-1);}
  const where=terms.length?`WHERE ${terms.join(' AND ')}`:'';
  const ordering={priority:"CASE m.priority_level WHEN 'Expired' THEN 0 WHEN 'Urgent' THEN 1 WHEN 'Moderate' THEN 2 ELSE 3 END,m.updated_at DESC",newest:'m.created_at DESC',oldest:'m.created_at ASC',quantity:'m.quantity DESC',name:'m.name COLLATE NOCASE ASC'}[sort]||"CASE m.priority_level WHEN 'Expired' THEN 0 WHEN 'Urgent' THEN 1 WHEN 'Moderate' THEN 2 ELSE 3 END,m.updated_at DESC";
  const rows=(await db.prepare(`SELECT m.*,u.name AS seller_name,(SELECT COALESCE(SUM(CASE WHEN r.status='Countered' THEN COALESCE(r.counter_quantity,r.requested_quantity) ELSE r.requested_quantity END),0) FROM requests r WHERE r.material_id=m.id AND r.status IN ('Pending','Countered')) AS pending_quantity FROM materials m JOIN users u ON u.id=m.seller_id ${where} ORDER BY ${ordering}`).all(...values));
  res.json({materials:(await listMaterialsWithLifecycle(rows))});
 }));
 router.patch('/admin/materials/:id',auth,role('Admin'),asyncRoute(async (req,res)=>{
  const material=(await db.prepare('SELECT * FROM materials WHERE id=?').get(req.params.id));
  if(!material)return res.status(404).json({error:'Material listing not found.'});
  const {action,reason=''}=req.body;
  if(typeof reason!=='string')return res.status(400).json({error:'Moderation reason must be text.'});
  if(action==='quality-review'){
   if(material.quality_review_status!=='Pending')return res.status(409).json({error:'This material is not awaiting quality review.'});
   (await db.prepare("UPDATE materials SET quality_review_status='Cleared',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(material.id));
  (await recordMaterialEvent((await db.prepare('SELECT * FROM materials WHERE id=?').get(material.id)),'quality_review_cleared',reason||'Admin reviewed condition',req.user.id));
  }else if(action==='flag-quality'){
   (await db.prepare("UPDATE materials SET quality_review_status='Pending',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(material.id));
  (await recordMaterialEvent((await db.prepare('SELECT * FROM materials WHERE id=?').get(material.id)),'quality_review_requested',reason||'Admin requested a quality review',req.user.id));
   await notify(material.seller_id,material.id,'quality_review',`${material.name} has been flagged for a quality review${reason?`: ${reason}`:''}.`);
  }else if(action==='archive'||action==='deactivate'){
   if(!reason.trim())return res.status(400).json({error:'Provide a reason before archiving or deactivating a listing.'});
   const status=action==='archive'?'Archived':'Removed';
   (await db.prepare('UPDATE materials SET status=?,archived_at=CURRENT_TIMESTAMP,archive_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status,reason.trim(),material.id));
  (await recordMaterialEvent((await db.prepare('SELECT * FROM materials WHERE id=?').get(material.id)),action==='archive'?'archived':'admin_removed',reason.trim(),req.user.id));
   await notify(material.seller_id,material.id,action==='archive'?'material_archived':'material_removed',`${material.name} was ${action==='archive'?'archived':'deactivated'} by an admin: ${reason.trim()}`);
  }else if(action==='restore'){
    if(!['Archived','Removed'].includes(material.status))return res.status(409).json({error:'Only archived or removed listings can be restored.'});
   const lifecycle=(await listMaterialsWithLifecycle([material]))[0];
   if(lifecycle.expired_reason)return res.status(409).json({error:`Cannot restore an expired listing: ${lifecycle.expired_reason}.`});
   const status=material.quantity>0?'Available':'Out of Stock';
   (await db.prepare('UPDATE materials SET status=?,archived_at=NULL,archive_reason=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status,material.id));
   (await recordMaterialEvent({...material,status},'restored','Admin restored the listing',req.user.id));
   await notify(material.seller_id,material.id,'material_restored',`${material.name} was restored and is ${status.toLowerCase()}.`);
  }else if(action==='permanent-delete'){
    if(!reason.trim())return res.status(400).json({error:'Provide a permanent-removal reason for the audit record.'});
   const linked=(await db.prepare('SELECT COUNT(*) AS count FROM requests WHERE material_id=?').get(material.id)).count;
   if(linked)return res.status(409).json({error:'This listing has request history. Archive it instead to preserve exchange records.'});
   (await recordMaterialEvent(material,'permanently_deleted',reason.trim()||'Permanently removed by admin',req.user.id));
    await notify(material.seller_id,material.id,'material_removed',`${material.name} was permanently removed by an admin${reason.trim()?`: ${reason.trim()}`:''}.`);
  if(material.image?.startsWith('/uploads/')){const fileName=material.image.slice('/uploads/'.length);if(!fileName.includes('..')){try{await fs.unlink(path.join(uploadDir,fileName));}catch{}}}
   (await db.prepare('DELETE FROM materials WHERE id=?').run(material.id));
   return res.json({ok:true,message:'Listing permanently deleted. Its audit history was retained.'});
  }else return res.status(400).json({error:'Choose a supported moderation action.'});
  res.json({material:(await db.prepare('SELECT * FROM materials WHERE id=?').get(material.id))});
 }));
 return router;
}
