import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {createHash,randomBytes} from 'node:crypto';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import db from './db.js';
import asyncRoute from './async-route.js';
import {isEmailConfigured,sendEmail} from './email.js';
import {createNotification} from './notifications.js';
import { createMaterialIntelligenceRouter, listMaterialsWithLifecycle, recordMaterialEvent, sweepMaterialLifecycle } from './material-intelligence.js';

const app = express();
app.set('trust proxy',1);
class BusinessConflictError extends Error {}
const PORT = process.env.PORT || 4000;
const configuredJwtSecret = process.env.JWT_SECRET?.trim();
if (process.env.NODE_ENV === 'production' && (!configuredJwtSecret || configuredJwtSecret.length < 32)) {
 throw new Error('Production requires a JWT_SECRET of at least 32 characters.');
}
const JWT_SECRET = configuredJwtSecret || 'materialloop-local-development-secret-change-me';
const root = path.dirname(fileURLToPath(import.meta.url));
const uploadDir = path.join(root, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const allowedOrigins=(process.env.CLIENT_URL||'http://localhost:5173').split(',').map(value=>value.trim()).filter(Boolean);
app.use(cors({origin(origin,callback){
 if(!origin||allowedOrigins.includes(origin)||allowedOrigins.includes('*'))return callback(null,true);
 return callback(new Error('Origin is not allowed by CORS.'));
}}));
app.use(express.json({ limit: '1mb' }));
app.use('/uploads', express.static(uploadDir));
const storage = multer.diskStorage({ destination: uploadDir, filename: (_req,file,cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g,'_')}`) });
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req,file,cb) => /image\/(jpeg|png|webp|gif)/.test(file.mimetype) ? cb(null,true) : cb(new Error('Please upload a JPG, PNG, GIF or WebP image.')) });

const publicUser = (user) => ({
 id:user.id,name:user.name,email:user.email,phone:user.phone,role:user.role,city:user.city||'',
 address:user.address||'',state:user.state||'',postal_code:user.postal_code||'',profile_image:user.profile_image||'',
 active_mode:user.active_mode||user.role||'Buyer',buyer_enabled:Boolean(user.buyer_enabled??1),
 seller_enabled:Boolean(user.seller_enabled??1)
});
async function authUser(user) {
 const isAdmin=Boolean((await db.prepare('SELECT 1 FROM admin_users WHERE user_id=?').get(user.id)));
 return {...publicUser(user),role:isAdmin?'Admin':(user.active_mode||user.role)};
}
async function issueToken(user) {
 return jwt.sign({...(await authUser(user)),token_version:Number(user.token_version)||0},JWT_SECRET,{expiresIn:'7d'});
}
const passwordResetRequestTimes=new Map();
function allowPasswordResetRequest(req) {
 const now=Date.now(),windowStart=now-15*60*1000,key=req.ip;
 const recent=(passwordResetRequestTimes.get(key)||[]).filter(time=>time>windowStart);
 if(recent.length>=5){passwordResetRequestTimes.set(key,recent);return false;}
 recent.push(now);passwordResetRequestTimes.set(key,recent);
 if(passwordResetRequestTimes.size>10000)for(const [ip,times] of passwordResetRequestTimes)if(!times.some(time=>time>windowStart))passwordResetRequestTimes.delete(ip);
 return true;
}
const validDate = value => { if(!/^\d{4}-\d{2}-\d{2}$/.test(value||''))return false;const parsed=new Date(`${value}T00:00:00Z`);return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===value; };
const auth=asyncRoute(async (req,res,next) => {
 const token = req.headers.authorization?.replace(/^Bearer\s+/i,'');
 if (!token) return res.status(401).json({ error:'Please sign in to continue.' });
 let decoded;
 try {
  decoded=jwt.verify(token,JWT_SECRET);
 } catch { return res.status(401).json({error:'Your session has expired. Please sign in again.'}); }
 const session=(await db.prepare('SELECT is_active,token_version FROM users WHERE id=?').get(decoded.id));
 if(!session||!session.is_active||Number(decoded.token_version||0)!==Number(session.token_version))return res.status(401).json({error:'Your session has expired. Please sign in again.'});
 req.user=decoded;next();
});
function role(...roles) { return (req,res,next) => roles.includes(req.user.role) ? next() : res.status(403).json({error:'You do not have permission to access this page.'}); }
async function materialRow(id) { return (await db.prepare(`SELECT m.*,CASE WHEN u.show_profile_publicly=1 THEN u.name ELSE 'MaterialLoop member' END AS seller_name,(SELECT COALESCE(SUM(CASE WHEN r.status='Countered' THEN COALESCE(r.counter_quantity,r.requested_quantity) ELSE r.requested_quantity END),0) FROM requests r WHERE r.material_id=m.id AND r.status IN ('Pending','Countered')) AS pending_quantity FROM materials m JOIN users u ON u.id=m.seller_id WHERE m.id=?`).get(id)); }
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
async function requestView(row, viewerId) {
 const result = { ...row, contact_unlocked: canViewContacts(row) };
 if (result.contact_unlocked) {
  const buyer = (await db.prepare('SELECT id,name,email,phone,role,city FROM users WHERE id=?').get(row.buyer_id));
  const seller = (await db.prepare('SELECT id,name,email,phone,role,city FROM users WHERE id=?').get(row.seller_id));
  result.buyer = publicUser(buyer); result.seller = publicUser(seller);
 }
 return result;
}
app.get('/api/health', asyncRoute((_req,res) => res.json({ok:true})));
app.use('/api', createMaterialIntelligenceRouter({auth,role,scoreMatch}));
app.post('/api/auth/register', asyncRoute(async (req,res) => {
 const {name,email,password,phone,role: userRole,city='',address='',state='',postal_code='',profile_image=''} = req.body;
 if (typeof name!=='string'||!name.trim()||typeof email!=='string'||!/^\S+@\S+\.\S+$/.test(email)||typeof password!=='string'||password.length<8||typeof phone!=='string'||!phone.trim()||typeof city!=='string'||!['Buyer','Seller'].includes(userRole)) return res.status(400).json({error:'Enter your name, a valid email, phone, role, and a password of at least 8 characters.'});
 try {
  const info = (await db.prepare('INSERT INTO users (name,email,password_hash,phone,role,city,address,state,postal_code,profile_image,active_mode) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(name.trim(),email.toLowerCase().trim(),bcrypt.hashSync(password,10),phone.trim(),userRole,city.trim(),String(address).trim(),String(state).trim(),String(postal_code).trim(),String(profile_image).trim(),userRole));
  const row=(await db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid));
  const user=(await authUser(row));
  res.status(201).json({token:(await issueToken(row)),user});
 } catch (error) {
  if(error.code==='SQLITE_CONSTRAINT_UNIQUE'||error.extendedCode==='SQLITE_CONSTRAINT_UNIQUE')return res.status(409).json({error:'An account with that email already exists.'});
  throw error;
 }
}));
app.post('/api/auth/login', asyncRoute(async (req,res) => {
 const {email,password} = req.body;
 if(typeof email!=='string'||typeof password!=='string')return res.status(400).json({error:'Enter a valid email and password.'});
 const user = (await db.prepare('SELECT * FROM users WHERE email=?').get((email||'').toLowerCase().trim()));
 if (!user || !user.is_active || !bcrypt.compareSync(password||'',user.password_hash)) return res.status(401).json({error:'Email or password is incorrect.'});
 const clean=(await authUser(user));
 res.json({token:(await issueToken(user)),user:clean});
}));
app.get('/api/auth/me',auth,asyncRoute(async (req,res) => {const user=(await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));res.json({user:(await authUser(user))});}));

app.post('/api/auth/forgot-password',asyncRoute(async (req,res)=>{
 if(!isEmailConfigured())return res.status(503).json({error:'Password reset email is not configured. Contact the site administrator.'});
 if(!allowPasswordResetRequest(req))return res.status(429).json({error:'Too many reset attempts. Try again later.'});
 const email=typeof req.body.email==='string'?req.body.email.trim().toLowerCase():'';
 if(!/^\S+@\S+\.\S+$/.test(email))return res.status(400).json({error:'Enter a valid email address.'});
 const genericMessage='If an active account uses that email, password reset instructions will be sent.';
 (await db.prepare('DELETE FROM password_reset_tokens WHERE expires_at<=? OR used_at IS NOT NULL').run(new Date().toISOString()));
 const user=(await db.prepare('SELECT id,email,is_active FROM users WHERE email=?').get(email));
 if(!user||!user.is_active)return res.status(202).json({message:genericMessage});
 const rawToken=randomBytes(32).toString('hex');
 const tokenHash=createHash('sha256').update(rawToken).digest('hex');
 const expiresAt=new Date(Date.now()+60*60*1000).toISOString();
 (await db.prepare('DELETE FROM password_reset_tokens WHERE user_id=?').run(user.id));
 (await db.prepare('INSERT INTO password_reset_tokens (token_hash,user_id,expires_at) VALUES (?,?,?)').run(tokenHash,user.id,expiresAt));
 const frontendUrl=(process.env.FRONTEND_URL||process.env.CLIENT_URL||'').split(',')[0].trim();
 let resetLink;
 try {
  const url=new URL('/reset-password',frontendUrl);
  url.searchParams.set('token',rawToken);resetLink=url.toString();
  await sendEmail({to:user.email,subject:'Reset your MaterialLoop password',text:`Use this link within 60 minutes to set a new password. The link can only be used once.\n\n${resetLink}\n\nIf you did not request this, you can ignore this email.`});
 } catch(error) {
  (await db.prepare('DELETE FROM password_reset_tokens WHERE token_hash=?').run(tokenHash));
  console.error('Password reset email delivery failed:',error.message);
  return res.status(503).json({error:'We could not send reset instructions right now. Try again later.'});
 }
 res.status(202).json({message:genericMessage});
}));
app.post('/api/auth/reset-password',asyncRoute(async (req,res)=>{
 const {token,password}=req.body;
 if(typeof token!=='string'||token.length!==64||typeof password!=='string'||password.length<8||password.length>128)return res.status(400).json({error:'Use a valid reset link and a password between 8 and 128 characters.'});
 const tokenHash=createHash('sha256').update(token).digest('hex');
 const now=new Date().toISOString();
 const reset=(await db.prepare('SELECT t.user_id FROM password_reset_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.used_at IS NULL AND t.expires_at>? AND u.is_active=1').get(tokenHash,now));
 if(!reset)return res.status(400).json({error:'This reset link is invalid or expired. Request a new one.'});
 const tx=db.transaction(async ()=>{
  const consumed=(await db.prepare('UPDATE password_reset_tokens SET used_at=? WHERE token_hash=? AND used_at IS NULL AND expires_at>?').run(now,tokenHash,now));
  if(!consumed.changes)throw new BusinessConflictError('This reset link has already been used or expired.');
  (await db.prepare('UPDATE users SET password_hash=?,token_version=token_version+1 WHERE id=? AND is_active=1').run(bcrypt.hashSync(password,10),reset.user_id));
  (await db.prepare('DELETE FROM password_reset_tokens WHERE user_id=?').run(reset.user_id));
 });
 try{(await tx());}catch(error){if(error instanceof BusinessConflictError)return res.status(400).json({error:error.message});throw error;}
 res.json({message:'Your password has been updated. Sign in with your new password.'});
}));

app.patch('/api/auth/mode',auth,asyncRoute(async (req,res)=>{
 const mode=req.body.mode;
 if(!['Buyer','Seller'].includes(mode))return res.status(400).json({error:'Mode must be Buyer or Seller.'});
 const user=(await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));
 const isAdmin=Boolean((await db.prepare('SELECT 1 FROM admin_users WHERE user_id=?').get(user.id)));
 if(!isAdmin && ((mode==='Buyer'&&!user.buyer_enabled)||(mode==='Seller'&&!user.seller_enabled)))return res.status(403).json({error:`${mode} mode is not enabled for this account.`});
 (await db.prepare('UPDATE users SET active_mode=? WHERE id=?').run(mode,user.id));
 const updated=(await db.prepare('SELECT * FROM users WHERE id=?').get(user.id));
 const clean={...(await authUser(updated)),role:isAdmin?'Admin':mode};
 res.json({token:(await issueToken(updated)),user:clean});
}));

app.get('/api/profile',auth,asyncRoute(async (req,res)=>{
 const user=(await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));
 res.json({profile:publicUser(user)});
}));
app.put('/api/profile',auth,upload.single('profile_image'),asyncRoute(async (req,res)=>{
 const current=(await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));
 const body=req.body;
 const limits={name:120,phone:30,city:120,address:300,state:120,postal_code:20};
 if(Object.entries(limits).some(([field,max])=>body[field]!==undefined&&(typeof body[field]!=='string'||body[field].trim().length>max)))return res.status(400).json({error:'One or more profile fields are invalid or too long.'});
 const name=body.name===undefined?current.name:String(body.name).trim();
 const phone=body.phone===undefined?current.phone:String(body.phone).trim();
 const city=body.city===undefined?current.city:String(body.city).trim();
 const address=body.address===undefined?current.address:String(body.address).trim();
 const state=body.state===undefined?current.state:String(body.state).trim();
 const postal=body.postal_code===undefined?current.postal_code:String(body.postal_code).trim();
 if(name.length<2||!phone||phone.length<5)return res.status(400).json({error:'Enter a name with at least two characters and a valid phone number.'});
 const image=req.file?`/uploads/${req.file.filename}`:(body.profile_image||current.profile_image);
 (await db.prepare('UPDATE users SET name=?,phone=?,city=?,address=?,state=?,postal_code=?,profile_image=? WHERE id=?').run(name,phone,city,address,state,postal,image,current.id));
 const user=(await db.prepare('SELECT * FROM users WHERE id=?').get(current.id));
 const clean={...publicUser(user),role:(await db.prepare('SELECT 1 FROM admin_users WHERE user_id=?').get(user.id))?'Admin':(user.active_mode||user.role)};
 res.json({profile:clean,user:clean});
}));

app.get('/api/account/settings',auth,asyncRoute(async (req,res)=>{
 const user=(await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));
 res.json({
  profile:publicUser(user),
  created_at:user.created_at,
  preferences:{
   notify_email:Boolean(user.notify_email),
   notify_messages:Boolean(user.notify_messages),
   notify_requests:Boolean(user.notify_requests),
   notify_listings:Boolean(user.notify_listings),
   show_profile_publicly:Boolean(user.show_profile_publicly)
  },
  email_delivery_configured:isEmailConfigured()
 });
}));
app.put('/api/account/notifications',auth,asyncRoute(async (req,res)=>{
 const fields=['notify_email','notify_messages','notify_requests','notify_listings'];
 if(fields.some(field=>typeof req.body[field]!=='boolean'))return res.status(400).json({error:'Choose a valid value for each notification preference.'});
 (await db.prepare('UPDATE users SET notify_email=?,notify_messages=?,notify_requests=?,notify_listings=? WHERE id=?')
  .run(...fields.map(field=>req.body[field]?1:0),req.user.id));
 const user=(await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));
 res.json({preferences:{notify_email:Boolean(user.notify_email),notify_messages:Boolean(user.notify_messages),notify_requests:Boolean(user.notify_requests),notify_listings:Boolean(user.notify_listings)},email_delivery_configured:isEmailConfigured()});
}));
app.put('/api/account/privacy',auth,asyncRoute(async (req,res)=>{
 if(typeof req.body.show_profile_publicly!=='boolean')return res.status(400).json({error:'Choose whether your display name may appear publicly.'});
 (await db.prepare('UPDATE users SET show_profile_publicly=? WHERE id=?').run(req.body.show_profile_publicly?1:0,req.user.id));
 res.json({show_profile_publicly:Boolean(req.body.show_profile_publicly)});
}));
app.put('/api/account/email',auth,asyncRoute(async (req,res)=>{
 const currentPassword=req.body.current_password;
 const email=typeof req.body.email==='string'?req.body.email.trim().toLowerCase():'';
 if(typeof currentPassword!=='string'||!email||!/^\S+@\S+\.\S+$/.test(email)||email.length>254)return res.status(400).json({error:'Enter a valid email address and your current password.'});
 const current=(await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));
 if(!bcrypt.compareSync(currentPassword,current.password_hash))return res.status(403).json({error:'Current password is incorrect.'});
 const duplicate=(await db.prepare('SELECT id FROM users WHERE email=? AND id<>?').get(email,current.id));
 if(duplicate)return res.status(409).json({error:'An account with that email already exists.'});
 (await db.prepare('UPDATE users SET email=? WHERE id=?').run(email,current.id));
 const updated=(await db.prepare('SELECT * FROM users WHERE id=?').get(current.id));
 const user=(await authUser(updated));
 res.json({user,token:(await issueToken(updated)),message:'Email address updated.'});
}));
app.post('/api/account/password',auth,asyncRoute(async (req,res)=>{
 const {current_password,new_password}=req.body;
 if(typeof current_password!=='string'||typeof new_password!=='string'||new_password.length<8||new_password.length>128)return res.status(400).json({error:'Enter your current password and a new password between 8 and 128 characters.'});
 const current=(await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));
 if(!bcrypt.compareSync(current_password,current.password_hash))return res.status(403).json({error:'Current password is incorrect.'});
 if(bcrypt.compareSync(new_password,current.password_hash))return res.status(400).json({error:'Choose a password different from your current password.'});
 (await db.prepare('UPDATE users SET password_hash=?,token_version=token_version+1 WHERE id=?').run(bcrypt.hashSync(new_password,10),current.id));
 (await db.prepare('DELETE FROM password_reset_tokens WHERE user_id=?').run(current.id));
 const updated=(await db.prepare('SELECT * FROM users WHERE id=?').get(current.id));
 const user=(await authUser(updated));
 res.json({user,token:(await issueToken(updated)),message:'Password changed. Other active sessions have been signed out.'});
}));
app.delete('/api/account',auth,asyncRoute(async (req,res)=>{
 const {current_password,confirmation}=req.body;
 if(typeof current_password!=='string'||confirmation!=='DELETE')return res.status(400).json({error:'Enter your current password and type DELETE to confirm.'});
 const current=(await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));
 if(!bcrypt.compareSync(current_password,current.password_hash))return res.status(403).json({error:'Current password is incorrect.'});
 const openExchange=(await db.prepare("SELECT 1 FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.status='Accepted' AND (r.buyer_id=? OR m.seller_id=?) LIMIT 1").get(current.id,current.id));
 if(openExchange)return res.status(409).json({error:'Complete or resolve accepted exchanges before deleting this account.'});
 const deletedEmail=`deleted-${current.id}-${randomBytes(8).toString('hex')}@materialloop.invalid`;
 const deletedPassword=bcrypt.hashSync(randomBytes(32).toString('hex'),10);
 const tx=db.transaction(async ()=>{
  (await db.prepare('DELETE FROM password_reset_tokens WHERE user_id=?').run(current.id));
  (await db.prepare('DELETE FROM wishlists WHERE user_id=?').run(current.id));
  (await db.prepare('DELETE FROM search_history WHERE user_id=?').run(current.id));
  (await db.prepare('DELETE FROM notifications WHERE user_id=?').run(current.id));
  (await db.prepare('DELETE FROM seller_locations WHERE seller_id=?').run(current.id));
  (await db.prepare("UPDATE materials SET status='Unavailable',updated_at=CURRENT_TIMESTAMP WHERE seller_id=? AND status='Available'").run(current.id));
  (await db.prepare("UPDATE requests SET status='Rejected',updated_at=CURRENT_TIMESTAMP WHERE status IN ('Pending','Countered') AND (buyer_id=? OR material_id IN (SELECT id FROM materials WHERE seller_id=?))").run(current.id,current.id));
  (await db.prepare("UPDATE exchange_proposals SET status='Cancelled',updated_at=CURRENT_TIMESTAMP WHERE status='Proposed' AND (proposer_id=? OR recipient_id=?)").run(current.id,current.id));
  (await db.prepare("UPDATE chat_messages SET message='[Message removed after account deletion]' WHERE sender_id=?").run(current.id));
  (await db.prepare(`UPDATE users SET name='Deleted MaterialLoop user',email=?,password_hash=?,phone='',city='',address='',state='',postal_code='',profile_image='',show_profile_publicly=0,is_active=0,token_version=token_version+1 WHERE id=?`).run(deletedEmail,deletedPassword,current.id));
 });
 (await tx());
 res.json({message:'Account deleted. Transaction records remain anonymized to preserve marketplace history.'});
}));

app.get('/api/seller/location',auth,role('Seller'),asyncRoute(async (req,res)=>{
 const location=(await db.prepare('SELECT * FROM seller_locations WHERE seller_id=?').get(req.user.id));
 res.json({location:location||null});
}));
app.put('/api/seller/location',auth,role('Seller'),asyncRoute(async (req,res)=>{
 const {store_name='',address='',city='',state='',postal_code='',latitude=null,longitude=null,visible=true}=req.body;
 if(typeof address!=='string'||!address.trim()||latitude===null||longitude===null||!Number.isFinite(Number(latitude))||!Number.isFinite(Number(longitude)))return res.status(400).json({error:'Enter a store address and valid map coordinates.'});
 (await db.prepare(`INSERT INTO seller_locations (seller_id,store_name,address,city,state,postal_code,latitude,longitude,visible,updated_at)
 VALUES (?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
 ON CONFLICT(seller_id) DO UPDATE SET store_name=excluded.store_name,address=excluded.address,city=excluded.city,state=excluded.state,postal_code=excluded.postal_code,latitude=excluded.latitude,longitude=excluded.longitude,visible=excluded.visible,updated_at=CURRENT_TIMESTAMP`).run(req.user.id,String(store_name).trim(),String(address).trim(),String(city).trim(),String(state).trim(),String(postal_code).trim(),Number(latitude),Number(longitude),visible?1:0));
 res.json({location:(await db.prepare('SELECT * FROM seller_locations WHERE seller_id=?').get(req.user.id))});
}));
app.get('/api/material-locations',asyncRoute(async (req,res)=>{
 const rows=(await db.prepare(`SELECT m.id,m.name,m.category,m.quantity,m.unit,m.location,m.image,m.latitude,m.longitude,m.store_location_visible,u.id AS seller_id,CASE WHEN u.show_profile_publicly=1 THEN u.name ELSE 'MaterialLoop member' END AS seller_name,sl.store_name,sl.address,sl.city,sl.state,sl.latitude AS store_latitude,sl.longitude AS store_longitude,sl.visible AS store_visible
 FROM materials m JOIN users u ON u.id=m.seller_id LEFT JOIN seller_locations sl ON sl.seller_id=u.id
 WHERE m.status='Available' AND m.quantity>0 AND m.quality_review_status<>'Pending'`).all());
 const visible=rows.map(row=>{
  const show=Boolean(row.store_visible)&&row.store_location_visible&&!row.store_name?.includes('Private');
  const lat=show?(row.store_latitude??row.latitude):null;const lng=show?(row.store_longitude??row.longitude):null;
  return {...row,latitude:lat,longitude:lng,address:show?(row.address||null):null};
 }).filter(row=>row.latitude!==null&&row.longitude!==null);
 res.json({locations:visible});
}));

app.get('/api/wishlist',auth,asyncRoute(async (req,res)=>{
 const items=(await db.prepare(`SELECT m.*,w.id AS wishlist_id,w.created_at AS wished_at,CASE WHEN u.show_profile_publicly=1 THEN u.name ELSE 'MaterialLoop member' END AS seller_name
 FROM wishlists w JOIN materials m ON m.id=w.material_id JOIN users u ON u.id=m.seller_id
 WHERE w.user_id=? ORDER BY w.id DESC`).all(req.user.id));
 res.json({items:(await listMaterialsWithLifecycle(items))});
}));
app.post('/api/wishlist/:materialId',auth,asyncRoute(async (req,res)=>{
 const material=(await db.prepare('SELECT id FROM materials WHERE id=?').get(req.params.materialId));
 if(!material)return res.status(404).json({error:'Material not found.'});
 (await db.prepare('INSERT OR IGNORE INTO wishlists (user_id,material_id) VALUES (?,?)').run(req.user.id,req.params.materialId));
 res.status(201).json({ok:true});
}));
app.delete('/api/wishlist/:materialId',auth,asyncRoute(async (req,res)=>{
 (await db.prepare('DELETE FROM wishlists WHERE user_id=? AND material_id=?').run(req.user.id,req.params.materialId));
 res.json({ok:true});
}));

app.get('/api/conversations',auth,asyncRoute(async (req,res)=>{
 const rows=(await db.prepare(`SELECT c.*,m.name AS material_name,m.image AS material_image,
 ub.name AS buyer_name,us.name AS seller_name,
 (SELECT message FROM chat_messages cm WHERE cm.conversation_id=c.id ORDER BY cm.id DESC LIMIT 1) AS last_message,
 (SELECT created_at FROM chat_messages cm WHERE cm.conversation_id=c.id ORDER BY cm.id DESC LIMIT 1) AS last_at,
 (SELECT COUNT(*) FROM chat_messages cm WHERE cm.conversation_id=c.id AND cm.sender_id<>? AND cm.read_at IS NULL) AS unread_count
 FROM conversations c LEFT JOIN materials m ON m.id=c.material_id
 JOIN users ub ON ub.id=c.buyer_id JOIN users us ON us.id=c.seller_id
 WHERE c.buyer_id=? OR c.seller_id=? ORDER BY COALESCE(c.updated_at,c.created_at) DESC`).all(req.user.id,req.user.id,req.user.id));
 res.json({conversations:rows});
}));
app.post('/api/conversations',auth,asyncRoute(async (req,res)=>{
 const {material_id,request_id=null,other_user_id}=req.body;
 const material=material_id?(await db.prepare('SELECT * FROM materials WHERE id=?').get(material_id)):null;
 if(!material&&!request_id&&!other_user_id)return res.status(400).json({error:'Choose a material or connection for this chat.'});
 let sellerId=material?.seller_id||null,buyerId=req.user.id;
 if(request_id){
  const request=(await db.prepare(`SELECT r.*,m.seller_id FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.id=?`).get(request_id));
  if(!request)return res.status(404).json({error:'Request not found.'});
  if(req.user.id!==request.buyer_id&&req.user.id!==request.seller_id)return res.status(403).json({error:'You are not a participant in this request.'});
  buyerId=request.buyer_id;sellerId=request.seller_id;
 }
 if(other_user_id){
  const other=Number(other_user_id);
  if(!Number.isInteger(other)||other===req.user.id)return res.status(400).json({error:'Choose another user.'});
  if(!(await db.prepare('SELECT id FROM users WHERE id=?').get(other)))return res.status(404).json({error:'User not found.'});
  if(sellerId===req.user.id)sellerId=req.user.id,buyerId=other;
  else if(sellerId===null)sellerId=(req.user.role==='Seller'?req.user.id:other),buyerId=(req.user.role==='Seller'?other:req.user.id);
 }
 if(!sellerId||!buyerId)return res.status(400).json({error:'Could not identify the chat participants.'});
 let conversation=(await db.prepare('SELECT * FROM conversations WHERE buyer_id=? AND seller_id=? AND ((? IS NULL AND material_id IS NULL) OR material_id=? OR (? IS NULL AND request_id IS NULL) OR request_id=?)').get(buyerId,sellerId,material_id||null,material_id||null,request_id||null,request_id||null));
 if(!conversation){
  const info=(await db.prepare('INSERT INTO conversations (material_id,request_id,buyer_id,seller_id) VALUES (?,?,?,?)').run(material_id||null,request_id||null,buyerId,sellerId));
  conversation=(await db.prepare('SELECT * FROM conversations WHERE id=?').get(info.lastInsertRowid));
 }
 res.status(201).json({conversation});
}));
app.get('/api/conversations/:id/messages',auth,asyncRoute(async (req,res)=>{
 const conversation=(await db.prepare('SELECT * FROM conversations WHERE id=?').get(req.params.id));
 if(!conversation||(conversation.buyer_id!==req.user.id&&conversation.seller_id!==req.user.id))return res.status(404).json({error:'Conversation not found.'});
 (await db.prepare('UPDATE chat_messages SET read_at=CURRENT_TIMESTAMP WHERE conversation_id=? AND sender_id<>? AND read_at IS NULL').run(conversation.id,req.user.id));
 const messages=(await db.prepare(`SELECT cm.*,u.name AS sender_name,u.profile_image AS sender_image
 FROM chat_messages cm JOIN users u ON u.id=cm.sender_id WHERE cm.conversation_id=? ORDER BY cm.id ASC`).all(conversation.id));
 res.json({messages});
}));
app.post('/api/conversations/:id/messages',auth,asyncRoute(async (req,res)=>{
 const conversation=(await db.prepare('SELECT * FROM conversations WHERE id=?').get(req.params.id));
 if(!conversation||(conversation.buyer_id!==req.user.id&&conversation.seller_id!==req.user.id))return res.status(404).json({error:'Conversation not found.'});
 const message=String(req.body.message||'').trim();
 if(!message||message.length>2000)return res.status(400).json({error:'Message must contain 1 to 2,000 characters.'});
 const info=(await db.prepare('INSERT INTO chat_messages (conversation_id,sender_id,message) VALUES (?,?,?)').run(conversation.id,req.user.id,message));
 (await db.prepare('UPDATE conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(conversation.id));
 const recipientId=req.user.id===conversation.buyer_id?conversation.seller_id:conversation.buyer_id;
 (await createNotification(recipientId,'new_message','You received a new message in MaterialLoop chat.'));
 res.status(201).json({message:(await db.prepare(`SELECT cm.*,u.name AS sender_name,u.profile_image AS sender_image FROM chat_messages cm JOIN users u ON u.id=cm.sender_id WHERE cm.id=?`).get(info.lastInsertRowid))});
}));
app.post('/api/conversations/:id/report',auth,asyncRoute(async (req,res)=>{
 const conversation=(await db.prepare('SELECT * FROM conversations WHERE id=?').get(req.params.id));
 if(!conversation||(conversation.buyer_id!==req.user.id&&conversation.seller_id!==req.user.id))return res.status(404).json({error:'Conversation not found.'});
 const reason=String(req.body.reason||'').trim();
 if(!reason||reason.length>500)return res.status(400).json({error:'Provide a report reason of 1 to 500 characters.'});
 (await db.prepare('INSERT INTO chat_reports (conversation_id,reporter_id,reason) VALUES (?,?,?)').run(conversation.id,req.user.id,reason));
 res.status(201).json({ok:true,message:'Report submitted for admin review.'});
}));

app.post('/api/refunds',auth,role('Buyer'),upload.single('evidence'),asyncRoute(async (req,res)=>{
 const {exchange_id=null,reason='',details='',seller_id=null,material_id=null}=req.body;
 const evidence_image=req.file?`/uploads/${req.file.filename}`:'';
 if(!String(reason).trim())return res.status(400).json({error:'Select a refund reason.'});
 let seller=Number(seller_id)||null;
 let material=Number(material_id)||null;
 if(exchange_id){
  const exchange=(await db.prepare('SELECT * FROM exchanges WHERE id=?').get(exchange_id));
  if(!exchange||exchange.buyer_id!==req.user.id)return res.status(404).json({error:'Exchange not found.'});
  seller=exchange.seller_id;material=exchange.material_id;
 }
 if(!seller)return res.status(400).json({error:'A seller is required for this refund request.'});
 const info=(await db.prepare(`INSERT INTO refund_requests (exchange_id,buyer_id,seller_id,material_id,reason,details,evidence_image,status)
 VALUES (?,?,?,?,?,?,?, 'Requested')`).run(exchange_id||null,req.user.id,seller,material||null,String(reason).trim(),String(details).trim(),String(evidence_image).trim()));
 (await createNotification(seller,'refund_requested','A buyer submitted a refund or return request.'));
 res.status(201).json({refund:(await db.prepare('SELECT * FROM refund_requests WHERE id=?').get(info.lastInsertRowid))});
}));
app.get('/api/refunds',auth,asyncRoute(async (req,res)=>{
 const isAdmin=Boolean((await db.prepare('SELECT 1 FROM admin_users WHERE user_id=?').get(req.user.id)));
 let rows;
 if(isAdmin)rows=(await db.prepare(`SELECT r.*,ub.name AS buyer_name,us.name AS seller_name,m.name AS material_name FROM refund_requests r JOIN users ub ON ub.id=r.buyer_id JOIN users us ON us.id=r.seller_id LEFT JOIN materials m ON m.id=r.material_id ORDER BY r.id DESC`).all());
 else if(req.user.role==='Seller')rows=(await db.prepare(`SELECT r.*,ub.name AS buyer_name,us.name AS seller_name,m.name AS material_name FROM refund_requests r JOIN users ub ON ub.id=r.buyer_id JOIN users us ON us.id=r.seller_id LEFT JOIN materials m ON m.id=r.material_id WHERE r.seller_id=? ORDER BY r.id DESC`).all(req.user.id));
 else rows=(await db.prepare(`SELECT r.*,ub.name AS buyer_name,us.name AS seller_name,m.name AS material_name FROM refund_requests r JOIN users ub ON ub.id=r.buyer_id JOIN users us ON us.id=r.seller_id LEFT JOIN materials m ON m.id=r.material_id WHERE r.buyer_id=? ORDER BY r.id DESC`).all(req.user.id));
 res.json({refunds:rows});
}));
app.patch('/api/refunds/:id',auth,asyncRoute(async (req,res)=>{
 const refund=(await db.prepare('SELECT * FROM refund_requests WHERE id=?').get(req.params.id));
 if(!refund)return res.status(404).json({error:'Refund request not found.'});
 const isAdmin=Boolean((await db.prepare('SELECT 1 FROM admin_users WHERE user_id=?').get(req.user.id)));
 if(!isAdmin&&refund.seller_id!==req.user.id&&refund.buyer_id!==req.user.id)return res.status(403).json({error:'You cannot manage this refund.'});
 const status=String(req.body.status||'');
 const allowed=['Requested','Under Review','Approved','Rejected','Processing','Completed'];
 if(!allowed.includes(status))return res.status(400).json({error:'Select a valid refund status.'});
 if(!isAdmin&&refund.seller_id===req.user.id&&req.user.role==='Seller'){
  if(!['Under Review','Approved','Rejected','Processing','Completed'].includes(status))return res.status(403).json({error:'This status is not available to the seller.'});
 }else if(!isAdmin&&refund.buyer_id===req.user.id){
  if(status!==refund.status)return res.status(403).json({error:'Buyers can track a refund but cannot change its review status.'});
 }else if(!isAdmin)return res.status(403).json({error:'You do not have permission to change this refund.'});
 const response=String(req.body.seller_response||req.body.admin_notes||'').trim();
 (await db.prepare(`UPDATE refund_requests SET status=?,seller_response=CASE WHEN ?<>'' THEN ? ELSE seller_response END,
 admin_notes=CASE WHEN ?<>'' THEN ? ELSE admin_notes END,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(status,response,response,req.body.admin_notes?response:'',req.body.admin_notes?response:'',refund.id));
 const updated=(await db.prepare('SELECT * FROM refund_requests WHERE id=?').get(refund.id));
 const recipient=req.user.id===refund.buyer_id?refund.seller_id:refund.buyer_id;
 (await createNotification(recipient,'refund_updated',`Refund status changed to ${status}.`));
 res.json({refund:updated});
}));

app.post('/api/exchange-proposals',auth,role('Buyer'),asyncRoute(async (req,res)=>{
 const {offered_material_id,requested_material_id,offered_quantity,requested_quantity,message='' }=req.body;
 const offered=(await db.prepare('SELECT * FROM materials WHERE id=?').get(offered_material_id));
 const requested=(await db.prepare('SELECT * FROM materials WHERE id=?').get(requested_material_id));
 if(!offered||offered.seller_id!==req.user.id)return res.status(400).json({error:'The offered material must belong to your account.'});
 if(!requested||requested.seller_id===req.user.id)return res.status(400).json({error:'Choose a material owned by another user.'});
 if(!Number.isFinite(Number(offered_quantity))||Number(offered_quantity)<=0||!Number.isFinite(Number(requested_quantity))||Number(requested_quantity)<=0)return res.status(400).json({error:'Both exchange quantities must be greater than zero.'});
 if(Number(offered_quantity)>offered.quantity||Number(requested_quantity)>requested.quantity)return res.status(400).json({error:'Exchange quantities cannot exceed available stock.'});
 const info=(await db.prepare(`INSERT INTO exchange_proposals (proposer_id,recipient_id,offered_material_id,requested_material_id,offered_quantity,requested_quantity,message)
 VALUES (?,?,?,?,?,?,?)`).run(req.user.id,requested.seller_id,offered.id,requested.id,Number(offered_quantity),Number(requested_quantity),String(message).trim()));
 (await createNotification(requested.seller_id,'exchange_proposed','You received a material exchange proposal.'));
 res.status(201).json({proposal:(await db.prepare('SELECT * FROM exchange_proposals WHERE id=?').get(info.lastInsertRowid))});
}));
app.get('/api/exchange-proposals',auth,asyncRoute(async (req,res)=>{
 const rows=(await db.prepare(`SELECT p.*,uo.name AS proposer_name,ur.name AS recipient_name,
 om.name AS offered_name,rm.name AS requested_name
 FROM exchange_proposals p JOIN users uo ON uo.id=p.proposer_id JOIN users ur ON ur.id=p.recipient_id
 JOIN materials om ON om.id=p.offered_material_id JOIN materials rm ON rm.id=p.requested_material_id
 WHERE p.proposer_id=? OR p.recipient_id=? ORDER BY p.id DESC`).all(req.user.id,req.user.id));
 res.json({proposals:rows});
}));
app.patch('/api/exchange-proposals/:id',auth,asyncRoute(async (req,res)=>{
 const proposal=(await db.prepare('SELECT * FROM exchange_proposals WHERE id=?').get(req.params.id));
 if(!proposal)return res.status(404).json({error:'Exchange proposal not found.'});
 const action=String(req.body.action||'');
 if(proposal.recipient_id!==req.user.id&&proposal.proposer_id!==req.user.id)return res.status(403).json({error:'You cannot manage this proposal.'});
 if(!['Accept','Reject','Cancel'].includes(action))return res.status(400).json({error:'Choose Accept, Reject, or Cancel.'});
 if(action==='Accept'&&proposal.recipient_id!==req.user.id)return res.status(403).json({error:'Only the recipient can accept.'});
 if(action==='Cancel'&&proposal.proposer_id!==req.user.id)return res.status(403).json({error:'Only the proposer can cancel.'});
 if(proposal.status!=='Proposed')return res.status(409).json({error:'This proposal has already been resolved.'});
 let status=action==='Accept'?'Accepted':action==='Reject'?'Rejected':'Cancelled';
 if(action==='Accept'){
  try{
   const acceptTransaction=db.transaction(async ()=>{
    const offered=(await db.prepare("SELECT * FROM materials WHERE id=?").get(proposal.offered_material_id));
    const requested=(await db.prepare("SELECT * FROM materials WHERE id=?").get(proposal.requested_material_id));
    if(!offered||!requested||offered.status!=='Available'||requested.status!=='Available')throw new BusinessConflictError('Both materials must remain available.');
    if(offered.quantity<proposal.offered_quantity||requested.quantity<proposal.requested_quantity)throw new BusinessConflictError('Exchange quantities exceed the available stock.');
    (await db.prepare("UPDATE materials SET quantity=quantity-?,allocated_quantity=allocated_quantity+?,status=CASE WHEN quantity-?<=0 THEN 'Out of Stock' ELSE 'Available' END,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(proposal.offered_quantity,proposal.offered_quantity,proposal.offered_quantity,proposal.offered_material_id));
    (await db.prepare("UPDATE materials SET quantity=quantity-?,allocated_quantity=allocated_quantity+?,status=CASE WHEN quantity-?<=0 THEN 'Out of Stock' ELSE 'Available' END,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(proposal.requested_quantity,proposal.requested_quantity,proposal.requested_quantity,proposal.requested_material_id));
    (await db.prepare('UPDATE exchange_proposals SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status=?').run(status,proposal.id,'Proposed'));
   });
   (await acceptTransaction.immediate());
   (await recordMaterialEvent((await materialRow(proposal.offered_material_id)),'exchange_completed',`Accepted exchange proposal #${proposal.id}: offered ${proposal.offered_quantity}`,req.user.id));
   (await recordMaterialEvent((await materialRow(proposal.requested_material_id)),'exchange_completed',`Accepted exchange proposal #${proposal.id}: requested ${proposal.requested_quantity}`,req.user.id));
  }catch(error){if(error instanceof BusinessConflictError)return res.status(409).json({error:error.message});throw error;}
 }else{
  (await db.prepare('UPDATE exchange_proposals SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status=?').run(status,proposal.id,'Proposed'));
 }
 const recipient=proposal.proposer_id===req.user.id?proposal.recipient_id:proposal.proposer_id;
 (await createNotification(recipient,'exchange_updated',`Exchange proposal status changed to ${status}.`));
 res.json({proposal:(await db.prepare('SELECT * FROM exchange_proposals WHERE id=?').get(proposal.id))});
}));

app.get('/api/materials', asyncRoute(async (req,res) => {
 (await sweepMaterialLifecycle());
 const {q='',category='',location='',condition='',quantity='',sort='recommended'} = req.query;
 const requested = Number(quantity)||0;
 let rows = (await db.prepare(`SELECT m.*,CASE WHEN u.show_profile_publicly=1 THEN u.name ELSE 'MaterialLoop member' END AS seller_name,(SELECT COALESCE(SUM(CASE WHEN r.status='Countered' THEN COALESCE(r.counter_quantity,r.requested_quantity) ELSE r.requested_quantity END),0) FROM requests r WHERE r.material_id=m.id AND r.status IN ('Pending','Countered')) AS pending_quantity FROM materials m JOIN users u ON u.id=m.seller_id WHERE m.status='Available' AND m.quality_review_status<>'Pending'`).all());
 const term = `${q} ${req.query.quality||''}`.toLowerCase().split(/[^a-z0-9]+/).filter(token=>token.length>1);
 rows = rows.filter(m => (!term.length || term.some(token=>`${m.name} ${m.description} ${m.category}`.toLowerCase().includes(token))) && (!category || m.category===category) && (!location || m.location.toLowerCase().includes(String(location).toLowerCase())) && (!condition || m.condition===condition) && (!requested || m.quantity>=requested));
 const {quality=''}=req.query;
 const requirement = {keyword:q,quality,category,location,quantity:requested,condition};
 const hasMatchingCriteria=Boolean(q||quality||category||location||requested||condition);
 rows = (await listMaterialsWithLifecycle(rows)).map(row=>hasMatchingCriteria?materialWithScore(row,requirement):{...row,score:null,match_reasons:[],match_gaps:[]}).sort((a,b)=>sort==='newest' ? b.id-a.id : ((Number(b.score||0)+(b.priority_level==='Urgent'?5:0))-(Number(a.score||0)+(a.priority_level==='Urgent'?5:0))));
 res.json({materials:rows});
}));
app.get('/api/materials/:id',asyncRoute(async (req,res) => {
 (await sweepMaterialLifecycle());
 const material = (await materialRow(req.params.id));
 if (!material) return res.status(404).json({error:'Material not found.'});
 const alternatives = material.quantity <= 0 || material.status==='Out of Stock'||material.status==='Expired'||material.status==='Unavailable'||material.quality_review_status==='Pending' ? (await db.prepare("SELECT m.*,CASE WHEN u.show_profile_publicly=1 THEN u.name ELSE 'MaterialLoop member' END AS seller_name FROM materials m JOIN users u ON u.id=m.seller_id WHERE m.id<>? AND m.category=? AND m.status='Available' AND m.quality_review_status<>'Pending' AND m.quantity>0").all(material.id,material.category)).slice(0,3) : [];
 res.json({material:(await listMaterialsWithLifecycle([material]))[0],alternatives:(await listMaterialsWithLifecycle(alternatives))});
}));
app.post('/api/search-history',auth,role('Buyer'),asyncRoute(async (req,res)=>{
 const {keyword='',category='',location='',quantity=null,condition='',quality=''}=req.body;
 const allowedCategories=['wood','plastic','metal','cardboard','fabric','other'];
 if((category&&!allowedCategories.includes(category))||(condition&&!['New','Good','Used','Damaged'].includes(condition))||(quantity!==null&&quantity!==''&&(!Number.isFinite(Number(quantity))||Number(quantity)<=0)))return res.status(400).json({error:'Search category, condition, and quantity must be valid values.'});
 (await db.prepare('INSERT INTO search_history (user_id,keyword,category,location,quantity,condition,quality) VALUES (?,?,?,?,?,?,?)').run(req.user.id,String(keyword).slice(0,100),category,location,Number(quantity)||null,condition,String(quality).slice(0,100)));
 res.json({ok:true});
}));
app.get('/api/recommendations',auth,asyncRoute(async (req,res)=>{
 (await sweepMaterialLifecycle());
 const requestedMode=String(req.query.mode||req.user.role);
 if(!['Buyer','Seller'].includes(requestedMode))return res.status(400).json({error:'Recommendation mode must be Buyer or Seller.'});
 if(requestedMode==='Buyer'&&!req.user.buyer_enabled)return res.status(403).json({error:'Buyer recommendations are not enabled for this account.'});
 if(requestedMode==='Seller'&&!req.user.seller_enabled)return res.status(403).json({error:'Seller recommendations are not enabled for this account.'});
 if(requestedMode==='Buyer') {
  const history=(await db.prepare('SELECT category,location,quantity,condition,keyword,quality FROM search_history WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id));
  const wanted=(await db.prepare('SELECT m.category,m.location,m.condition,m.name AS keyword,r.requested_quantity AS quantity FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.buyer_id=? ORDER BY r.id DESC LIMIT 20').all(req.user.id));
  const prefs=[...history,...wanted];
    const rows=(await db.prepare("SELECT m.*,CASE WHEN u.show_profile_publicly=1 THEN u.name ELSE 'MaterialLoop member' END AS seller_name FROM materials m JOIN users u ON u.id=m.seller_id WHERE m.status='Available' AND m.quantity>0 AND m.quality_review_status<>'Pending'").all()).filter(m=>m.seller_id!==req.user.id);
    const out=(await listMaterialsWithLifecycle(rows)).map(m=>{const ranked=prefs.length?prefs.map(p=>matchDetails(m,p)).sort((a,b)=>b.score-a.score)[0]:matchDetails(m,{location:req.user.city});return {...m,score:ranked.score,match_reasons:ranked.reasons,match_gaps:ranked.issues};}).sort((a,b)=>(b.score+(b.priority_level==='Urgent'?5:0))-(a.score+(a.priority_level==='Urgent'?5:0))).slice(0,6);
  return res.json({items:out});
 }
 const mine=(await db.prepare('SELECT * FROM materials WHERE seller_id=?').all(req.user.id));
 const buyers=(await db.prepare(`SELECT id,CASE WHEN show_profile_publicly=1 THEN name ELSE 'MaterialLoop buyer' END AS name,city FROM users u WHERE u.id<>? AND u.buyer_enabled=1
  AND u.id NOT IN (SELECT user_id FROM admin_users)
  AND (EXISTS (SELECT 1 FROM search_history sh WHERE sh.user_id=u.id)
   OR EXISTS (SELECT 1 FROM requests r WHERE r.buyer_id=u.id))`).all(req.user.id));
 const matches=[];
 for(const m of mine) for(const b of buyers) {
  const search=(await db.prepare('SELECT category,location,quantity,condition,keyword,quality FROM search_history WHERE user_id=? ORDER BY id DESC LIMIT 30').all(b.id));
  const requested=(await db.prepare('SELECT mm.category,mm.location,mm.condition,mm.name AS keyword,r.requested_quantity AS quantity FROM requests r JOIN materials mm ON mm.id=r.material_id WHERE r.buyer_id=?').all(b.id));
  const prefs=[...search,...requested];
  if(!prefs.length)continue;
  const detail=prefs.map(p=>matchDetails(m,p)).sort((a,b)=>b.score-a.score)[0];
  if(detail.score>=25) matches.push({buyer_id:b.id,buyer_name:b.name,city:b.city,material_id:m.id,material_name:m.name,score:detail.score,match_reasons:detail.reasons,match_gaps:detail.issues});
 }
 res.json({items:matches.sort((a,b)=>b.score-a.score).slice(0,12)});
}));
app.post('/api/materials',auth,role('Seller'),upload.single('image'),asyncRoute(async (req,res)=>{
 const {name,category,description='',quantity,unit='kg',condition,location,price='',stored_at='',use_by_date=''}=req.body;
 if(typeof name!=='string'||!name.trim()||typeof category!=='string'||!['wood','plastic','metal','cardboard','fabric','other'].includes(category)||!Number.isFinite(Number(quantity))||Number(quantity)<=0||typeof condition!=='string'||!['New','Good','Used','Damaged'].includes(condition)||typeof location!=='string'||!location.trim()||typeof unit!=='string'||!unit.trim()||typeof description!=='string') return res.status(400).json({error:'Complete all required fields and enter a quantity greater than zero.'});
 const storedDate=stored_at||new Date().toISOString().slice(0,10);const todayDate=new Date().toISOString().slice(0,10);
 if(!validDate(storedDate)||storedDate>todayDate)return res.status(400).json({error:'Storage date must be a valid date no later than today.'});
 if(use_by_date&&(!validDate(use_by_date)||use_by_date<storedDate))return res.status(400).json({error:'Use-by date must be valid and on or after the storage date.'});
 const priceValue=price===''?null:Number(price);if(priceValue!==null&&(!Number.isFinite(priceValue)||priceValue<0))return res.status(400).json({error:'Expected price must be a non-negative number.'});
 const image=req.file?`/uploads/${req.file.filename}`:'';
 const info=(await db.prepare("INSERT INTO materials (seller_id,name,category,description,quantity,total_quantity,allocated_quantity,unit,condition,location,price,image,stored_at,use_by_date,quality_review_status) VALUES (?,?,?,?,?,?,0,?,?,?,?,?,?,?,?)").run(req.user.id,name.trim(),category,description.trim(),Number(quantity),Number(quantity),unit.trim(),condition,location.trim(),priceValue,image,storedDate,use_by_date||null,condition==='Damaged'?'Pending':'None'));
 const created=(await materialRow(info.lastInsertRowid));(await recordMaterialEvent(created,'listed',condition==='Damaged'?'Listing created and queued for quality review':'Seller created the listing',req.user.id));
 res.status(201).json({material:created});
}));
app.get('/api/my/materials',auth,role('Seller'),asyncRoute(async (req,res)=>{(await sweepMaterialLifecycle());res.json({materials:(await db.prepare("SELECT m.*,(SELECT COALESCE(SUM(CASE WHEN r.status='Countered' THEN COALESCE(r.counter_quantity,r.requested_quantity) ELSE r.requested_quantity END),0) FROM requests r WHERE r.material_id=m.id AND r.status IN ('Pending','Countered')) AS pending_quantity FROM materials m WHERE m.seller_id=? ORDER BY m.id DESC").all(req.user.id))});}));
app.put('/api/materials/:id',auth,role('Seller'),upload.single('image'),asyncRoute(async (req,res)=>{
 const old=(await materialRow(req.params.id)); if(!old||old.seller_id!==req.user.id)return res.status(404).json({error:'Listing not found.'});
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
 (await db.prepare(`UPDATE materials SET name=?,category=?,description=?,quantity=?,total_quantity=allocated_quantity+?,unit=?,condition=?,location=?,price=?,image=?,stored_at=?,use_by_date=?,quality_review_status=CASE WHEN ?='Damaged' AND condition<>'Damaged' THEN 'Pending' ELSE quality_review_status END,status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(b.name?.trim()||old.name,b.category||old.category,b.description??old.description,quantity,quantity,b.unit||old.unit,b.condition||old.condition,b.location?.trim()||old.location,priceValue,image,storedDate,useBy||null,b.condition||old.condition,status,old.id));
 const updated=(await materialRow(old.id));(await recordMaterialEvent(updated,'listing_updated',`Quantity/status updated: ${updated.quantity} ${updated.unit}, ${updated.status}`,req.user.id));
 res.json({material:updated});
}));
app.delete('/api/materials/:id',auth,role('Seller'),asyncRoute(async (req,res)=>{
 const old=(await materialRow(req.params.id)); if(!old||old.seller_id!==req.user.id)return res.status(404).json({error:'Listing not found.'});
 if(['Archived','Removed'].includes(old.status))return res.status(409).json({error:'Administrator-archived listings must remain available for review.'});
 if((await db.prepare("SELECT COUNT(*) AS n FROM requests WHERE material_id=? AND status IN ('Pending','Accepted')").get(old.id)).n)return res.status(409).json({error:'Resolve active requests before deleting this listing.'});
 (await db.prepare('DELETE FROM materials WHERE id=?').run(old.id));res.json({ok:true});
}));
app.post('/api/requests',auth,role('Buyer'),asyncRoute(async (req,res)=>{
 (await sweepMaterialLifecycle());
 const material=(await materialRow(req.body.material_id));const quantity=Number(req.body.quantity);
 if(!material||material.status!=='Available'||material.quantity<=0||material.quality_review_status==='Pending')return res.status(409).json({error:'Material unavailable.',alternatives:material?(await db.prepare("SELECT * FROM materials WHERE category=? AND status='Available' AND quality_review_status<>'Pending' AND quantity>0 AND id<>? LIMIT 3").all(material.category,material.id)):[]});
 if(!Number.isFinite(quantity)||quantity<=0)return res.status(400).json({error:'Enter a valid quantity greater than zero.'});
 if(req.body.message!==undefined&&(typeof req.body.message!=='string'||req.body.message.length>1000))return res.status(400).json({error:'Request notes must be text no longer than 1,000 characters.'});
 if(quantity>material.quantity)return res.status(400).json({error:`Only ${material.quantity} ${material.unit} are available.`});
 let requestId;
 try{const tx=db.transaction(async ()=>{const existing=(await db.prepare("SELECT id FROM requests WHERE buyer_id=? AND material_id=? AND status IN ('Pending','Countered','Accepted')").get(req.user.id,material.id));if(existing)throw new BusinessConflictError('You already have an open request for this material. Track or resolve it before sending another.');requestId=(await db.prepare('INSERT INTO requests (material_id,buyer_id,requested_quantity,message) VALUES (?,?,?,?)').run(material.id,req.user.id,quantity,(req.body.message||'').trim())).lastInsertRowid;});(await tx.immediate());}catch(error){if(error instanceof BusinessConflictError)return res.status(409).json({error:error.message});throw error;}
 (await createNotification(material.seller_id,'buyer_request',`A buyer requested ${quantity} ${material.unit} of ${material.name}.`,material.id));
 res.status(201).json({request:(await db.prepare('SELECT * FROM requests WHERE id=?').get(requestId)),message:'Request sent to the seller.'});
}));
app.get('/api/requests',auth,asyncRoute(async (req,res)=>{
 (await sweepMaterialLifecycle());
 const mode=String(req.query.mode||req.user.role);
 if(!['Buyer','Seller'].includes(mode))return res.status(400).json({error:'Request mode must be Buyer or Seller.'});
 if(mode==='Buyer'&&!req.user.buyer_enabled)return res.status(403).json({error:'Buyer activity is not enabled for this account.'});
 if(mode==='Seller'&&!req.user.seller_enabled)return res.status(403).json({error:'Seller activity is not enabled for this account.'});
 const isBuyer=mode==='Buyer';const rows=(await db.prepare(`SELECT r.*,m.name AS material_name,m.image AS material_image,m.category,m.location,m.unit,m.quantity AS stock,m.seller_id,u.name AS buyer_name, su.name AS seller_name FROM requests r JOIN materials m ON m.id=r.material_id JOIN users u ON u.id=r.buyer_id JOIN users su ON su.id=m.seller_id WHERE ${isBuyer?'r.buyer_id=?':'m.seller_id=?'} ORDER BY r.id DESC`).all(req.user.id));
 res.json({requests:await Promise.all(rows.map(r=>requestView(r,req.user.id)))});
}));
app.patch('/api/requests/:id',auth,asyncRoute(async (req,res)=>{
 (await sweepMaterialLifecycle());
 const r=(await db.prepare(`SELECT r.*,m.seller_id,m.quantity AS stock,m.unit FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.id=?`).get(req.params.id));
 if(!r)return res.status(404).json({error:'Request not found.'});
 const action=req.body.action;const isBuyer=req.user.role==='Buyer';
 if((isBuyer&&r.buyer_id!==req.user.id)||(!isBuyer&&r.seller_id!==req.user.id))return res.status(403).json({error:'This request does not belong to you.'});
 if(action==='accept'&&!isBuyer) {
  if(r.status!=='Pending')return res.status(409).json({error:'This request is no longer pending.'});
  try{const tx=db.transaction(async ()=>{const current=(await db.prepare('SELECT quantity,status,quality_review_status FROM materials WHERE id=?').get(r.material_id));if(current.status!=='Available'||current.quality_review_status==='Pending'||r.requested_quantity>current.quantity)throw new BusinessConflictError('There is not enough eligible stock to accept this request.');const reserved=(await db.prepare("UPDATE materials SET quantity=quantity-?,allocated_quantity=allocated_quantity+?,status=CASE WHEN quantity-?<=0 THEN 'Out of Stock' ELSE 'Available' END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND quantity>=? AND status='Available'").run(r.requested_quantity,r.requested_quantity,r.requested_quantity,r.material_id,r.requested_quantity));if(!reserved.changes)throw new BusinessConflictError('Stock changed before this request could be accepted.');const accepted=(await db.prepare("UPDATE requests SET status='Accepted',agreed_quantity=requested_quantity,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Pending'").run(r.id));if(!accepted.changes)throw new BusinessConflictError('This request is no longer pending.');});(await tx());}catch(error){if(error instanceof BusinessConflictError)return res.status(409).json({error:error.message});throw error;}
  (await recordMaterialEvent((await materialRow(r.material_id)),'quantity_allocated',`${r.requested_quantity} ${r.unit} allocated to request #${r.id}`,req.user.id));
 } else if(action==='reject'&&!isBuyer) {
  if(!['Pending','Countered'].includes(r.status))return res.status(409).json({error:'This request can no longer be rejected.'});
  const changed=(await db.prepare("UPDATE requests SET status='Rejected',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status=?").run(r.id,r.status));if(!changed.changes)return res.status(409).json({error:'This request changed before it could be rejected.'});
 } else if(action==='counter'&&!isBuyer) {
  const amount=Number(req.body.quantity);if(r.status!=='Pending')return res.status(409).json({error:'Only a pending request can receive a counter-offer.'});if(!Number.isFinite(amount)||amount<=0||amount>r.stock)return res.status(400).json({error:`Proposed quantity must be greater than zero and no more than ${r.stock} ${r.unit}.`});
  const changed=(await db.prepare("UPDATE requests SET status='Countered',counter_quantity=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Pending'").run(amount,r.id));if(!changed.changes)return res.status(409).json({error:'This request changed before the counter-offer could be sent.'});
 } else if(action==='accept-counter'&&isBuyer) {
  if(r.status!=='Countered'||!r.counter_quantity)return res.status(409).json({error:'This counter-offer is no longer available.'});
  try{const tx=db.transaction(async ()=>{const current=(await db.prepare('SELECT quantity,status,quality_review_status FROM materials WHERE id=?').get(r.material_id));if(current.status!=='Available'||current.quality_review_status==='Pending'||r.counter_quantity>current.quantity)throw new BusinessConflictError('There is not enough eligible stock for this counter-offer.');const reserved=(await db.prepare("UPDATE materials SET quantity=quantity-?,allocated_quantity=allocated_quantity+?,status=CASE WHEN quantity-?<=0 THEN 'Out of Stock' ELSE 'Available' END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND quantity>=? AND status='Available'").run(r.counter_quantity,r.counter_quantity,r.counter_quantity,r.material_id,r.counter_quantity));if(!reserved.changes)throw new BusinessConflictError('Stock changed before this offer could be accepted.');const accepted=(await db.prepare("UPDATE requests SET status='Accepted',agreed_quantity=counter_quantity,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Countered'").run(r.id));if(!accepted.changes)throw new BusinessConflictError('This counter-offer is no longer available.');});(await tx());}catch(error){if(error instanceof BusinessConflictError)return res.status(409).json({error:error.message});throw error;}
  (await recordMaterialEvent((await materialRow(r.material_id)),'quantity_allocated',`${r.counter_quantity} ${r.unit} allocated to counter-offer request #${r.id}`,req.user.id));
 } else if(action==='reject-counter'&&isBuyer) {
  if(r.status!=='Countered')return res.status(409).json({error:'There is no active counter-offer.'});
  (await db.prepare("UPDATE requests SET status='Rejected',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(r.id));
 } else if(action==='confirm'&&r.status==='Accepted') {
  const field=isBuyer?'buyer_confirmed':'seller_confirmed';const confirmed=(await db.prepare(`UPDATE requests SET ${field}=1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Accepted' AND ${field}=0`).run(r.id));if(!confirmed.changes)return res.status(409).json({error:'Your handover confirmation is already recorded or this exchange has completed.'});
  const updated=(await db.prepare('SELECT * FROM requests WHERE id=?').get(r.id));
  if(updated.buyer_confirmed&&updated.seller_confirmed){const tx=db.transaction(async ()=>{const completed=(await db.prepare("UPDATE requests SET status='Completed',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='Accepted' AND buyer_confirmed=1 AND seller_confirmed=1").run(r.id));if(!completed.changes)return false;(await db.prepare('INSERT INTO exchanges (request_id,material_id,buyer_id,seller_id,quantity,notes) VALUES (?,?,?,?,?,?)').run(r.id,r.material_id,r.buyer_id,r.seller_id,updated.agreed_quantity,'Handover confirmed by both parties'));return true;});if((await tx()))(await recordMaterialEvent((await materialRow(r.material_id)),'exchange_completed',`${updated.agreed_quantity} ${r.unit} exchange #${r.id} completed`,req.user.id));}
 } else return res.status(400).json({error:'That action is not available for this request.'});
 const fresh=(await db.prepare(`SELECT r.*,m.name AS material_name,m.unit,m.location,m.seller_id FROM requests r JOIN materials m ON m.id=r.material_id WHERE r.id=?`).get(r.id));
 const recipient=isBuyer?r.seller_id:r.buyer_id;
 (await createNotification(recipient,'request_updated',`A material request was updated to ${fresh.status}.`,r.material_id));
 res.json({request:await requestView(fresh,req.user.id),message:action==='confirm'?'Handover confirmation recorded.':'Request updated.'});
}));
app.get('/api/exchanges',auth,asyncRoute(async (req,res)=>{
 const col=req.user.role==='Buyer'?'buyer_id':'seller_id';res.json({exchanges:(await db.prepare(`SELECT e.*,m.name AS material_name,m.image,u.name AS buyer_name,s.name AS seller_name,m.location,m.unit FROM exchanges e JOIN materials m ON m.id=e.material_id JOIN users u ON u.id=e.buyer_id JOIN users s ON s.id=e.seller_id WHERE e.${col}=? ORDER BY e.id DESC`).all(req.user.id))});
}));
app.get('/api/dashboard',auth,asyncRoute(async (req,res)=>{
 (await sweepMaterialLifecycle());
 const buyer={
  listings:(await db.prepare("SELECT COUNT(*) n FROM materials WHERE status='Available'").get()).n,
  pending:(await db.prepare("SELECT COUNT(*) n FROM requests WHERE buyer_id=? AND status IN ('Pending','Countered')").get(req.user.id)).n,
  accepted:(await db.prepare("SELECT COUNT(*) n FROM requests WHERE buyer_id=? AND status='Accepted'").get(req.user.id)).n,
  completed:(await db.prepare('SELECT COUNT(*) n FROM exchanges WHERE buyer_id=?').get(req.user.id)).n,
  wishlist:(await db.prepare('SELECT COUNT(*) n FROM wishlists WHERE user_id=?').get(req.user.id)).n,
  refunds:(await db.prepare("SELECT COUNT(*) n FROM refund_requests WHERE buyer_id=? AND status NOT IN ('Completed','Rejected')").get(req.user.id)).n
 };
 const seller={
  listings:(await db.prepare('SELECT COUNT(*) n FROM materials WHERE seller_id=?').get(req.user.id)).n,
  active:(await db.prepare("SELECT COUNT(*) n FROM materials WHERE seller_id=? AND status='Available'").get(req.user.id)).n,
  pending:(await db.prepare("SELECT COUNT(*) n FROM requests r JOIN materials m ON m.id=r.material_id WHERE m.seller_id=? AND r.status IN ('Pending','Countered')").get(req.user.id)).n,
  accepted:(await db.prepare("SELECT COUNT(*) n FROM requests r JOIN materials m ON m.id=r.material_id WHERE m.seller_id=? AND r.status='Accepted'").get(req.user.id)).n,
  priority:(await db.prepare("SELECT COUNT(*) n FROM materials WHERE seller_id=? AND priority_level='Urgent' AND status='Available'").get(req.user.id)).n,
  completed:(await db.prepare('SELECT COUNT(*) n FROM exchanges WHERE seller_id=?').get(req.user.id)).n,
  refunds:(await db.prepare("SELECT COUNT(*) n FROM refund_requests WHERE seller_id=? AND status NOT IN ('Completed','Rejected')").get(req.user.id)).n
 };
 res.json({
  buyer,seller,
  mode:req.user.role,
  listings:req.user.role==='Buyer'?buyer.listings:seller.listings,
  pending:req.user.role==='Buyer'?buyer.pending:seller.pending,
  completed:req.user.role==='Buyer'?buyer.completed:seller.completed
 });
}));
app.use((err,_req,res,_next)=>{console.error(err);const uploadError=err instanceof multer.MulterError||err.message?.startsWith('Please upload');res.status(uploadError?400:500).json({error:uploadError?err.message:'Something went wrong. Please try again.'});});
(await sweepMaterialLifecycle());
const lifecycleTask=setInterval(async ()=>{try{(await sweepMaterialLifecycle());}catch(error){console.error('Material lifecycle check failed:',error);}},60*60*1000);
lifecycleTask.unref();
app.listen(PORT,()=>console.log(`MaterialLoop API listening at http://localhost:${PORT}`));
