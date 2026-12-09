import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import db from './db.js';
import { createMaterialIntelligenceRouter, listMaterialsWithLifecycle, recordMaterialEvent, sweepMaterialLifecycle } from './material-intelligence.js';
import 'dotenv/config';

const app = express();
const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || 'materialloop-local-development-secret-change-me';
const root = path.dirname(fileURLToPath(import.meta.url));
const uploadDir = path.join(root, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
app.use(cors({ origin: process.env.CLIENT_URL || 'http://localhost:5173' }));
app.use(express.json({ limit: '1mb' }));
app.use('/uploads', express.static(uploadDir));
const storage = multer.diskStorage({ destination: uploadDir, filename: (_req,file,cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g,'_')}`) });
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req,file,cb) => /image\/(jpeg|png|webp|gif)/.test(file.mimetype) ? cb(null,true) : cb(new Error('Please upload a JPG, PNG, GIF or WebP image.')) });

const publicUser = ({id,name,email,phone,role,city}) => ({ id, name, email, phone, role, city });
const validDate = value => { if(!/^\d{4}-\d{2}-\d{2}$/.test(value||''))return false;const parsed=new Date(`${value}T00:00:00Z`);return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===value; };
function auth(req,res,next) {
 const token = req.headers.authorization?.replace(/^Bearer\s+/i,'');
 if (!token) return res.status(401).json({ error:'Please sign in to continue.' });
 try { req.user = jwt.verify(token,JWT_SECRET); next(); } catch { return res.status(401).json({error:'Your session has expired. Please sign in again.'}); }
}
function role(...roles) { return (req,res,next) => roles.includes(req.user.role) ? next() : res.status(403).json({error:'You do not have permission to access this page.'}); }
function materialRow(id) { return db.prepare(`SELECT m.*,u.name AS seller_name,(SELECT COALESCE(SUM(CASE WHEN r.status='Countered' THEN COALESCE(r.counter_quantity,r.requested_quantity) ELSE r.requested_quantity END),0) FROM requests r WHERE r.material_id=m.id AND r.status IN ('Pending','Countered')) AS pending_quantity FROM materials m JOIN users u ON u.id=m.seller_id WHERE m.id=?`).get(id); }
function matchDetails(material, requirement = {}) {
 let weighted=0,totalWeight=0;const reasons=[];const issues=[];
 const add=(weight,fit,reason,issue)=>{totalWeight+=weight;weighted+=weight*Math.max(0,Math.min(1,fit));if(reason)reasons.push(reason);if(issue)issues.push(issue);};
 if(requirement.category){const match=material.category.toLowerCase()===String(requirement.category).toLowerCase();add(45,match?1:0,match?`Category matches: ${material.category}`:null,match?null:`Category differs from ${requirement.category}`);}
 const needed=Number(requirement.quantity)||0;
 if(needed){const fit=Math.min(1,material.quantity/needed);add(25,fit,fit===1?`Enough stock for ${needed} ${material.unit}`:null,fit<1?`Only ${material.quantity} ${material.unit} available for ${needed} requested`:null);}
 if(requirement.condition){const requested=String(requirement.condition).toLowerCase();const actual=material.condition.toLowerCase();const qualityFit=actual===requested?1:(requested==='new'&&actual==='good'?0.8:(requested==='good'&&actual==='new'?0.85:(requested==='good'&&actual==='used'?0.5:0)));add(15,qualityFit,qualityFit===1?`Condition matches: ${material.condition}`:null,qualityFit<1?`Condition is ${material.condition}; requested ${requirement.condition}`:null);}
 if(requirement.location){const wanted=String(requirement.location).trim().toLowerCase();const actual=material.location.toLowerCase();const locationFit=actual===wanted?1:(actual.includes(wanted)||wanted.includes(actual)?0.7:0);add(10,locationFit,locationFit===1?`Same location: ${material.location}`:locationFit>0?`Nearby location: ${material.location}`:null,locationFit===0?`Located in ${material.location}, not ${requirement.location}`:null);}
 const textRequirements=[requirement.keyword,requirement.quality].filter(Boolean).join(' ').trim();
 if(textRequirements){const tokens=[...new Set(textRequirements.toLowerCase().split(/[^a-z0-9]+/).filter(token=>token.length>1))];const haystack=`${material.name} ${material.description} ${material.category}`.toLowerCase();const found=tokens.filter(token=>haystack.includes(token));const fit=tokens.length?found.length/tokens.length:0;add(5,fit,fit?`Listing details match ${found.length}/${tokens.length} terms (${found.join(', ')})`:null,fit<1?`Listing details match ${found.length}/${tokens.length} requested terms`:null);}
 if(material.priority_level==='Urgent')reasons.push('Priority listing: approaching its use-by or storage threshold');
 return {score:totalWeight?Math.round(weighted/totalWeight*100):0,reasons,issues};
}
function scoreMatch(material, requirement = {}) { return matchDetails(material,requirement).score; }
function materialWithScore(row, requirement) { const result=matchDetails(row,requirement);return {...row,score:result.score,match_reasons:result.reasons,match_gaps:result.issues}; }
function canViewContacts(request) { return request.status === 'Accepted' || request.status === 'Completed'; }
function requestView(row, viewerId) {
 const result = { ...row, contact_unlocked: canViewContacts(row) };
 if (result.contact_unlocked) {
  const buyer = db.prepare('SELECT id,name,email,phone,role,city FROM users WHERE id=?').get(row.buyer_id);
  const seller = db.prepare('SELECT id,name,email,phone,role,city FROM users WHERE id=?').get(row.seller_id);
  result.buyer = publicUser(buyer); result.seller = publicUser(seller);
 }
 return result;
}
app.get('/api/health', (_req,res) => res.json({ok:true}));
app.use('/api', createMaterialIntelligenceRouter({auth,role,scoreMatch}));
app.post('/api/auth/register', (req,res) => {
 const {name,email,password,phone,role: userRole,city=''} = req.body;
 if (typeof name!=='string'||!name.trim()||typeof email!=='string'||!/^\S+@\S+\.\S+$/.test(email)||typeof password!=='string'||password.length<8||typeof phone!=='string'||!phone.trim()||typeof city!=='string'||!['Buyer','Seller'].includes(userRole)) return res.status(400).json({error:'Enter your name, a valid email, phone, role, and a password of at least 8 characters.'});
 try {
  const info = db.prepare('INSERT INTO users (name,email,password_hash,phone,role,city) VALUES (?,?,?,?,?,?)').run(name.trim(),email.toLowerCase().trim(),bcrypt.hashSync(password,10),phone.trim(),userRole,city.trim());
  const user = publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid));
  res.status(201).json({token:jwt.sign(user,JWT_SECRET,{expiresIn:'7d'}),user});
 } catch (error) { res.status(409).json({error:error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 'An account with that email already exists.' : 'Could not create account.'}); }
});
app.post('/api/auth/login', (req,res) => {
 const {email,password} = req.body;
 if(typeof email!=='string'||typeof password!=='string')return res.status(400).json({error:'Enter a valid email and password.'});
 const user = db.prepare('SELECT * FROM users WHERE email=?').get((email||'').toLowerCase().trim());
 if (!user || !bcrypt.compareSync(password||'',user.password_hash)) return res.status(401).json({error:'Email or password is incorrect.'});
 const clean = {...publicUser(user),role:db.prepare('SELECT 1 FROM admin_users WHERE user_id=?').get(user.id)?'Admin':user.role};
 res.json({token:jwt.sign(clean,JWT_SECRET,{expiresIn:'7d'}),user:clean});
});
app.get('/api/auth/me',auth,(req,res) => {const user=db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);res.json({user:{...publicUser(user),role:db.prepare('SELECT 1 FROM admin_users WHERE user_id=?').get(user.id)?'Admin':user.role}});});

app.get('/api/materials', (req,res) => {
 sweepMaterialLifecycle();
 const {q='',category='',location='',condition='',quantity='',sort='recommended'} = req.query;
 const requested = Number(quantity)||0;
 let rows = db.prepare(`SELECT m.*,u.name AS seller_name,(SELECT COALESCE(SUM(CASE WHEN r.status='Countered' THEN COALESCE(r.counter_quantity,r.requested_quantity) ELSE r.requested_quantity END),0) FROM requests r WHERE r.material_id=m.id AND r.status IN ('Pending','Countered')) AS pending_quantity FROM materials m JOIN users u ON u.id=m.seller_id WHERE m.status='Available' AND m.quality_review_status<>'Pending'`).all();
 const term = `${q} ${req.query.quality||''}`.toLowerCase().split(/[^a-z0-9]+/).filter(token=>token.length>1);
 rows = rows.filter(m => (!term.length || term.some(token=>`${m.name} ${m.description} ${m.category}`.toLowerCase().includes(token))) && (!category || m.category===category) && (!location || m.location.toLowerCase().includes(String(location).toLowerCase())) && (!condition || m.condition===condition) && (!requested || m.quantity>=requested));
 const {quality=''}=req.query;
 const requirement = {keyword:q,quality,category,location,quantity:requested,condition};
 const hasMatchingCriteria=Boolean(q||quality||category||location||requested||condition);
 rows = listMaterialsWithLifecycle(rows).map(row=>hasMatchingCriteria?materialWithScore(row,requirement):{...row,score:null,match_reasons:[],match_gaps:[]}).sort((a,b)=>sort==='newest' ? b.id-a.id : ((Number(b.score||0)+(b.priority_level==='Urgent'?5:0))-(Number(a.score||0)+(a.priority_level==='Urgent'?5:0))));
 res.json({materials:rows});
});
app.get('/api/materials/:id',(req,res) => {
 sweepMaterialLifecycle();
 const material = materialRow(req.params.id);
 if (!material) return res.status(404).json({error:'Material not found.'});
 const alternatives = material.quantity <= 0 || material.status==='Out of Stock'||material.status==='Expired'||material.status==='Unavailable'||material.quality_review_status==='Pending' ? db.prepare("SELECT m.*,u.name AS seller_name FROM materials m JOIN users u ON u.id=m.seller_id WHERE m.id<>? AND m.category=? AND m.status='Available' AND m.quality_review_status<>'Pending' AND m.quantity>0").all(material.id,material.category).slice(0,3) : [];
 res.json({material:listMaterialsWithLifecycle([material])[0],alternatives:listMaterialsWithLifecycle(alternatives)});
});
app.post('/api/search-history',auth,role('Buyer'),(req,res)=>{
 const {keyword='',category='',location='',quantity=null,condition='',quality=''}=req.body;
 const allowedCategories=['wood','plastic','metal','cardboard','fabric','other'];
 if((category&&!allowedCategories.includes(category))||(condition&&!['New','Good','Used','Damaged'].includes(condition))||(quantity!==null&&quantity!==''&&(!Number.isFinite(Number(quantity))||Number(quantity)<=0)))return res.status(400).json({error:'Search category, condition, and quantity must be valid values.'});
 db.prepare('INSERT INTO search_history (user_id,keyword,category,location,quantity,condition,quality) VALUES (?,?,?,?,?,?,?)').run(req.user.id,String(keyword).slice(0,100),category,location,Number(quantity)||null,condition,String(quality).slice(0,100));
 res.json({ok:true});
});
app.get('/api/recommendations',auth,(req,res)=>{
 sweepMaterialLifecycle();
 if(req.user.role==='Buyer') {
  const history=db.prepare('SELECT category,location,quantity,condition,keyword,quality FROM search_history WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  const wanted=db.prepare('SELECT m.category,m.location,m.condition,m.name AS keyword,r.requested_quantity AS quantity FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.buyer_id=? ORDER BY r.id DESC LIMIT 20').all(req.user.id);
  const prefs=[...history,...wanted];
    const rows=db.prepare("SELECT m.*,u.name AS seller_name FROM materials m JOIN users u ON u.id=m.seller_id WHERE m.status='Available' AND m.quantity>0 AND m.quality_review_status<>'Pending'").all().filter(m=>m.seller_id!==req.user.id);
    const out=listMaterialsWithLifecycle(rows).map(m=>{const ranked=prefs.length?prefs.map(p=>matchDetails(m,p)).sort((a,b)=>b.score-a.score)[0]:matchDetails(m,{location:req.user.city});return {...m,score:ranked.score,match_reasons:ranked.reasons,match_gaps:ranked.issues};}).sort((a,b)=>(b.score+(b.priority_level==='Urgent'?5:0))-(a.score+(a.priority_level==='Urgent'?5:0))).slice(0,6);
  return res.json({items:out});
 }
 const mine=db.prepare('SELECT * FROM materials WHERE seller_id=?').all(req.user.id);
 const buyers=db.prepare("SELECT id,name,city FROM users WHERE role='Buyer' AND id NOT IN (SELECT user_id FROM admin_users)").all();
 const matches=[];
 for(const m of mine) for(const b of buyers) {
  const search=db.prepare('SELECT category,location,quantity,condition,keyword,quality FROM search_history WHERE user_id=? ORDER BY id DESC LIMIT 30').all(b.id);
  const requested=db.prepare('SELECT mm.category,mm.location,mm.condition,mm.name AS keyword,r.requested_quantity AS quantity FROM requests r JOIN materials mm ON mm.id=r.material_id WHERE r.buyer_id=?').all(b.id);
  const prefs=[...search,...requested];
  if(!prefs.length)continue;
  const detail=prefs.map(p=>matchDetails(m,p)).sort((a,b)=>b.score-a.score)[0];
  if(detail.score>=25) matches.push({buyer_id:b.id,buyer_name:b.name,city:b.city,material_id:m.id,material_name:m.name,score:detail.score,match_reasons:detail.reasons,match_gaps:detail.issues});
 }
 res.json({items:matches.sort((a,b)=>b.score-a.score).slice(0,12)});
});
app.post('/api/materials',auth,role('Seller'),upload.single('image'),(req,res)=>{
 const {name,category,description='',quantity,unit='kg',condition,location,price='',stored_at='',use_by_date=''}=req.body;
 if(typeof name!=='string'||!name.trim()||typeof category!=='string'||!['wood','plastic','metal','cardboard','fabric','other'].includes(category)||!Number.isFinite(Number(quantity))||Number(quantity)<=0||typeof condition!=='string'||!['New','Good','Used','Damaged'].includes(condition)||typeof location!=='string'||!location.trim()||typeof unit!=='string'||!unit.trim()||typeof description!=='string') return res.status(400).json({error:'Complete all required fields and enter a quantity greater than zero.'});
 const storedDate=stored_at||new Date().toISOString().slice(0,10);const todayDate=new Date().toISOString().slice(0,10);
 if(!validDate(storedDate)||storedDate>todayDate)return res.status(400).json({error:'Storage date must be a valid date no later than today.'});
 if(use_by_date&&(!validDate(use_by_date)||use_by_date<storedDate))return res.status(400).json({error:'Use-by date must be valid and on or after the storage date.'});
 const priceValue=price===''?null:Number(price);if(priceValue!==null&&(!Number.isFinite(priceValue)||priceValue<0))return res.status(400).json({error:'Expected price must be a non-negative number.'});
 const image=req.file?`/uploads/${req.file.filename}`:'';
 const info=db.prepare("INSERT INTO materials (seller_id,name,category,description,quantity,total_quantity,allocated_quantity,unit,condition,location,price,image,stored_at,use_by_date,quality_review_status) VALUES (?,?,?,?,?,?,0,?,?,?,?,?,?,?,?)").run(req.user.id,name.trim(),category,description.trim(),Number(quantity),Number(quantity),unit.trim(),condition,location.trim(),priceValue,image,storedDate,use_by_date||null,condition==='Damaged'?'Pending':'None');
 const created=materialRow(info.lastInsertRowid);recordMaterialEvent(created,'listed',condition==='Damaged'?'Listing created and queued for quality review':'Seller created the listing',req.user.id);
 res.status(201).json({material:created});
});
app.get('/api/my/materials',auth,role('Seller'),(req,res)=>{sweepMaterialLifecycle();res.json({materials:db.prepare("SELECT m.*,(SELECT COALESCE(SUM(CASE WHEN r.status='Countered' THEN COALESCE(r.counter_quantity,r.requested_quantity) ELSE r.requested_quantity END),0) FROM requests r WHERE r.material_id=m.id AND r.status IN ('Pending','Countered')) AS pending_quantity FROM materials m WHERE m.seller_id=? ORDER BY m.id DESC").all(req.user.id)});});
app.put('/api/materials/:id',auth,role('Seller'),upload.single('image'),(req,res)=>{
 const old=materialRow(req.params.id); if(!old||old.seller_id!==req.user.id)return res.status(404).json({error:'Listing not found.'});
 if(['Archived','Removed'].includes(old.status))return res.status(409).json({error:'This listing was archived or removed by an administrator. Contact support if it should be restored.'});
 const b=req.body; const quantity=b.quantity===undefined?old.quantity:Number(b.quantity);
 if((b.name!==undefined&&typeof b.name!=='string')||(b.category!==undefined&&!['wood','plastic','metal','cardboard','fabric','other'].includes(b.category))||(b.description!==undefined&&typeof b.description!=='string')||(b.unit!==undefined&&(typeof b.unit!=='string'||!b.unit.trim()))||(b.condition!==undefined&&!['New','Good','Used','Damaged'].includes(b.condition))||(b.location!==undefined&&(typeof b.location!=='string'||!b.location.trim())))return res.status(400).json({error:'Listing name, category, description, unit, condition, or location is invalid.'});
 if(!Number.isFinite(quantity)||quantity<0)return res.status(400).json({error:'Quantity cannot be negative.'});
 const priceValue=b.price===undefined?old.price:(b.price===''?null:Number(b.price));if(priceValue!==null&&(!Number.isFinite(priceValue)||priceValue<0))return res.status(400).json({error:'Expected price must be a non-negative number.'});
 const storedDate=b.stored_at||old.stored_at||old.created_at.slice(0,10);const todayDate=new Date().toISOString().slice(0,10);const useBy=b.use_by_date===undefined?old.use_by_date:b.use_by_date;
 if(!validDate(storedDate)||storedDate>todayDate)return res.status(400).json({error:'Storage date must be a valid date no later than today.'});
 if(useBy&&(!validDate(useBy)||useBy<storedDate))return res.status(400).json({error:'Use-by date must be valid and on or after the storage date.'});
 const status=b.status==='Unavailable'?'Unavailable':quantity===0?'Out of Stock':'Available';
 const image=req.file?`/uploads/${req.file.filename}`:(b.image||old.image);
 db.prepare(`UPDATE materials SET name=?,category=?,description=?,quantity=?,total_quantity=allocated_quantity+?,unit=?,condition=?,location=?,price=?,image=?,stored_at=?,use_by_date=?,quality_review_status=CASE WHEN ?='Damaged' AND condition<>'Damaged' THEN 'Pending' ELSE quality_review_status END,status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(b.name?.trim()||old.name,b.category||old.category,b.description??old.description,quantity,quantity,b.unit||old.unit,b.condition||old.condition,b.location?.trim()||old.location,priceValue,image,storedDate,useBy||null,b.condition||old.condition,status,old.id);
 const updated=materialRow(old.id);recordMaterialEvent(updated,'listing_updated',`Quantity/status updated: ${updated.quantity} ${updated.unit}, ${updated.status}`,req.user.id);
 res.json({material:updated});
});
app.delete('/api/materials/:id',auth,role('Seller'),(req,res)=>{
 const old=materialRow(req.params.id); if(!old||old.seller_id!==req.user.id)return res.status(404).json({error:'Listing not found.'});
 if(['Archived','Removed'].includes(old.status))return res.status(409).json({error:'Administrator-archived listings must remain available for review.'});
 if(db.prepare("SELECT COUNT(*) AS n FROM requests WHERE material_id=? AND status IN ('Pending','Accepted')").get(old.id).n)return res.status(409).json({error:'Resolve active requests before deleting this listing.'});
 db.prepare('DELETE FROM materials WHERE id=?').run(old.id);res.json({ok:true});
});
app.post('/api/requests',auth,role('Buyer'),(req,res)=>{
 sweepMaterialLifecycle();
 const material=materialRow(req.body.material_id);const quantity=Number(req.body.quantity);
 if(!material||material.status!=='Available'||material.quantity<=0||material.quality_review_status==='Pending')return res.status(409).json({error:'Material unavailable.',alternatives:material?db.prepare("SELECT * FROM materials WHERE category=? AND status='Available' AND quality_review_status<>'Pending' AND quantity>0 AND id<>? LIMIT 3").all(material.category,material.id):[]});
 if(!Number.isFinite(quantity)||quantity<=0)return res.status(400).json({error:'Enter a valid quantity greater than zero.'});
 if(req.body.message!==undefined&&(typeof req.body.message!=='string'||req.body.message.length>1000))return res.status(400).json({error:'Request notes must be text no longer than 1,000 characters.'});
 if(quantity>material.quantity)return res.status(400).json({error:`Only ${material.quantity} ${material.unit} are available.`});
 let requestId;
 try{const tx=db.transaction(()=>{const existing=db.prepare("SELECT id FROM requests WHERE buyer_id=? AND material_id=? AND status IN ('Pending','Countered','Accepted')").get(req.user.id,material.id);if(existing)throw new Error('You already have an open request for this material. Track or resolve it before sending another.');requestId=db.prepare('INSERT INTO requests (material_id,buyer_id,requested_quantity,message) VALUES (?,?,?,?)').run(material.id,req.user.id,quantity,(req.body.message||'').trim()).lastInsertRowid;});tx.immediate();}catch(error){return res.status(409).json({error:error.message});}
 res.status(201).json({request:db.prepare('SELECT * FROM requests WHERE id=?').get(requestId),message:'Request sent to the seller.'});
});
app.get('/api/requests',auth,(req,res)=>{
 sweepMaterialLifecycle();
 const isBuyer=req.user.role==='Buyer';const rows=db.prepare(`SELECT r.*,m.name AS material_name,m.image AS material_image,m.category,m.location,m.unit,m.quantity AS stock,m.seller_id,u.name AS buyer_name, su.name AS seller_name FROM requests r JOIN materials m ON m.id=r.material_id JOIN users u ON u.id=r.buyer_id JOIN users su ON su.id=m.seller_id WHERE ${isBuyer?'r.buyer_id=?':'m.seller_id=?'} ORDER BY r.id DESC`).all(req.user.id);
 res.json({requests:rows.map(r=>requestView(r,req.user.id))});
});
app.patch('/api/requests/:id',auth,(req,res)=>{
 sweepMaterialLifecycle();
 const r=db.prepare(`SELECT r.*,m.seller_id,m.quantity AS stock,m.unit FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.id=?`).get(req.params.id);
 if(!r)return res.status(404).json({error:'Request not found.'});
 const action=req.body.action;const isBuyer=req.user.role==='Buyer';
 if((isBuyer&&r.buyer_id!==req.user.id)||(!isBuyer&&r.seller_id!==req.user.id))return res.status(403).json({error:'This request does not belong to you.'});
 if(action==='accept'&&!isBuyer) {
  if(r.status!=='Pending')return res.status(409).json({error:'This request is no longer pending.'});
  try{const tx=db.transaction(()=>{const current=db.prepare('SELECT quantity,status,quality_review_status FROM materials WHERE id=?').get(r.material_id);if(current.status!=='Available'||current.quality_review_status==='Pending'||r.requested_quantity>current.quantity)throw new Error('There is not enough eligible stock to accept this request.');const reserved=db.prepare("UPDATE materials SET quantity=quantity-?,allocated_quantity=allocated_quantity+?,status=CASE WHEN quantity-?<=0 THEN 'Out of Stock' ELSE 'Available' END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND quantity>=? AND status='Available'").run(r.requested_quantity,r.requested_quantity,r.requested_quantity,r.material_id,r.requested_quantity);if(!reserved.changes)throw new Error('Stock changed before this request could be accepted.');const accepted=db.prepare("UPDATE requests SET status='Accepted',agreed_quantity=requested_quantity,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Pending'").run(r.id);if(!accepted.changes)throw new Error('This request is no longer pending.');});tx();}catch(error){return res.status(409).json({error:error.message});}
  recordMaterialEvent(materialRow(r.material_id),'quantity_allocated',`${r.requested_quantity} ${r.unit} allocated to request #${r.id}`,req.user.id);
 } else if(action==='reject'&&!isBuyer) {
  if(!['Pending','Countered'].includes(r.status))return res.status(409).json({error:'This request can no longer be rejected.'});
  const changed=db.prepare("UPDATE requests SET status='Rejected',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status=?").run(r.id,r.status);if(!changed.changes)return res.status(409).json({error:'This request changed before it could be rejected.'});
 } else if(action==='counter'&&!isBuyer) {
  const amount=Number(req.body.quantity);if(r.status!=='Pending')return res.status(409).json({error:'Only a pending request can receive a counter-offer.'});if(!Number.isFinite(amount)||amount<=0||amount>r.stock)return res.status(400).json({error:`Proposed quantity must be greater than zero and no more than ${r.stock} ${r.unit}.`});
  const changed=db.prepare("UPDATE requests SET status='Countered',counter_quantity=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Pending'").run(amount,r.id);if(!changed.changes)return res.status(409).json({error:'This request changed before the counter-offer could be sent.'});
 } else if(action==='accept-counter'&&isBuyer) {
  if(r.status!=='Countered'||!r.counter_quantity)return res.status(409).json({error:'This counter-offer is no longer available.'});
  try{const tx=db.transaction(()=>{const current=db.prepare('SELECT quantity,status,quality_review_status FROM materials WHERE id=?').get(r.material_id);if(current.status!=='Available'||current.quality_review_status==='Pending'||r.counter_quantity>current.quantity)throw new Error('There is not enough eligible stock for this counter-offer.');const reserved=db.prepare("UPDATE materials SET quantity=quantity-?,allocated_quantity=allocated_quantity+?,status=CASE WHEN quantity-?<=0 THEN 'Out of Stock' ELSE 'Available' END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND quantity>=? AND status='Available'").run(r.counter_quantity,r.counter_quantity,r.counter_quantity,r.material_id,r.counter_quantity);if(!reserved.changes)throw new Error('Stock changed before this offer could be accepted.');const accepted=db.prepare("UPDATE requests SET status='Accepted',agreed_quantity=counter_quantity,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Countered'").run(r.id);if(!accepted.changes)throw new Error('This counter-offer is no longer available.');});tx();}catch(error){return res.status(409).json({error:error.message});}
  recordMaterialEvent(materialRow(r.material_id),'quantity_allocated',`${r.counter_quantity} ${r.unit} allocated to counter-offer request #${r.id}`,req.user.id);
 } else if(action==='reject-counter'&&isBuyer) {
  if(r.status!=='Countered')return res.status(409).json({error:'There is no active counter-offer.'});
  db.prepare("UPDATE requests SET status='Rejected',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(r.id);
 } else if(action==='confirm'&&r.status==='Accepted') {
  const field=isBuyer?'buyer_confirmed':'seller_confirmed';const confirmed=db.prepare(`UPDATE requests SET ${field}=1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Accepted' AND ${field}=0`).run(r.id);if(!confirmed.changes)return res.status(409).json({error:'Your handover confirmation is already recorded or this exchange has completed.'});
  const updated=db.prepare('SELECT * FROM requests WHERE id=?').get(r.id);
  if(updated.buyer_confirmed&&updated.seller_confirmed){const tx=db.transaction(()=>{const completed=db.prepare("UPDATE requests SET status='Completed',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Accepted' AND buyer_confirmed=1 AND seller_confirmed=1").run(r.id);if(!completed.changes)return false;db.prepare('INSERT INTO exchanges (request_id,material_id,buyer_id,seller_id,quantity,notes) VALUES (?,?,?,?,?,?)').run(r.id,r.material_id,r.buyer_id,r.seller_id,updated.agreed_quantity,'Handover confirmed by both parties');return true;});if(tx())recordMaterialEvent(materialRow(r.material_id),'exchange_completed',`${updated.agreed_quantity} ${r.unit} exchange #${r.id} completed`,req.user.id);}
 } else return res.status(400).json({error:'That action is not available for this request.'});
 const fresh=db.prepare(`SELECT r.*,m.name AS material_name,m.unit,m.location,m.seller_id FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.id=?`).get(r.id);
 res.json({request:requestView(fresh,req.user.id),message:action==='confirm'?'Handover confirmation recorded.':'Request updated.'});
});
app.get('/api/exchanges',auth,(req,res)=>{
 const col=req.user.role==='Buyer'?'buyer_id':'seller_id';res.json({exchanges:db.prepare(`SELECT e.*,m.name AS material_name,m.image,u.name AS buyer_name,s.name AS seller_name,m.location,m.unit FROM exchanges e JOIN materials m ON m.id=e.material_id JOIN users u ON u.id=e.buyer_id JOIN users s ON s.id=e.seller_id WHERE e.${col}=? ORDER BY e.id DESC`).all(req.user.id)});
});
app.get('/api/dashboard',auth,(req,res)=>{
 sweepMaterialLifecycle();
 if(req.user.role==='Buyer')return res.json({listings:db.prepare("SELECT COUNT(*) n FROM materials WHERE status='Available'").get().n,pending:db.prepare("SELECT COUNT(*) n FROM requests WHERE buyer_id=? AND status IN ('Pending','Countered')").get(req.user.id).n,completed:db.prepare('SELECT COUNT(*) n FROM exchanges WHERE buyer_id=?').get(req.user.id).n});
 res.json({listings:db.prepare('SELECT COUNT(*) n FROM materials WHERE seller_id=?').get(req.user.id).n,pending:db.prepare("SELECT COUNT(*) n FROM requests r JOIN materials m ON m.id=r.material_id WHERE m.seller_id=? AND r.status IN ('Pending','Countered')").get(req.user.id).n,completed:db.prepare('SELECT COUNT(*) n FROM exchanges WHERE seller_id=?').get(req.user.id).n});
});
app.use((err,_req,res,_next)=>{console.error(err);const uploadError=err instanceof multer.MulterError||err.message?.startsWith('Please upload');res.status(uploadError?400:500).json({error:uploadError?err.message:'Something went wrong. Please try again.'});});
sweepMaterialLifecycle();
const lifecycleTask=setInterval(()=>{try{sweepMaterialLifecycle();}catch(error){console.error('Material lifecycle check failed:',error);}},60*60*1000);
lifecycleTask.unref();
app.listen(PORT,()=>console.log(`MaterialLoop API listening at http://localhost:${PORT}`));
