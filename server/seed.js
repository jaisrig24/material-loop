import bcrypt from 'bcryptjs';
import db from './db.js';

const users = [
 ['Asha Menon','asha@materialloop.demo','seller123','+91 98765 43210','Seller','Chennai'],
 ['Ravi Kumar','ravi@materialloop.demo','seller123','+91 98765 43211','Seller','Chennai'],
 ['Meera Iyer','meera@materialloop.demo','buyer123','+91 98765 43212','Buyer','Chennai'],
 ['Arjun Das','arjun@materialloop.demo','buyer123','+91 98765 43213','Buyer','Bengaluru'],
 ['MaterialLoop Admin','admin@materialloop.demo','admin12345','+91 98765 43214','Buyer','Chennai']
];
const insertUser = db.prepare('INSERT OR IGNORE INTO users (name,email,password_hash,phone,role,city) VALUES (?,?,?,?,?,?)');
for (const [name,email,password,phone,role,city] of users) await insertUser.run(name,email,bcrypt.hashSync(password,10),phone,role,city);
const adminId=(await db.prepare("SELECT id FROM users WHERE email='admin@materialloop.demo'").get()).id;
(await db.prepare('INSERT OR IGNORE INTO admin_users (user_id) VALUES (?)').run(adminId));
if ((await db.prepare('SELECT COUNT(*) AS n FROM materials').get()).n === 0) {
 const sellers = (await db.prepare("SELECT id FROM users WHERE role='Seller' ORDER BY id").all());
 const add = db.prepare('INSERT INTO materials (seller_id,name,category,description,quantity,total_quantity,allocated_quantity,unit,condition,location,price,image,status) VALUES (?,?,?,?,?,?,0,?,?,?,?,?,?)');
 const materials = [
  [sellers[0].id,'Leftover teak wood','wood','Clean offcuts from a furniture workshop, ready for a second life.',20,'kg','Good','Chennai',0,'https://images.unsplash.com/photo-1513467655676-561b7d489a88?auto=format&fit=crop&w=1000&q=85'],
  [sellers[0].id,'Pine timber planks','wood','Straight untreated pine planks, assorted lengths.',34,'kg','New','Chennai',180,'https://images.unsplash.com/photo-1513467655676-561b7d489a88?auto=format&fit=crop&w=1000&q=85'],
  [sellers[1].id,'HDPE plastic sheets','plastic','Reusable food-grade offcut sheets.',12,'kg','Good','Bengaluru',250,'https://images.unsplash.com/photo-1605600659873-d808a13e4d9a?auto=format&fit=crop&w=1000&q=85'],
  [sellers[1].id,'Aluminium angle offcuts','metal','Clean metal sections from a fabrication project.',18,'kg','Used','Bengaluru',400,'https://images.unsplash.com/photo-1504917595217-d4dc5ebe6122?auto=format&fit=crop&w=1000&q=85'],
  [sellers[0].id,'Corrugated cardboard','cardboard','Flat-packed, dry cartons suitable for packing or crafts.',45,'kg','Good','Chennai',0,'https://images.unsplash.com/photo-1605600659873-d808a13e4d9a?auto=format&fit=crop&w=1000&q=85'],
  [sellers[1].id,'Cotton fabric remnants','fabric','Colorful cotton remnants in mixed sizes.',9,'kg','Good','Bengaluru',100,'https://images.unsplash.com/photo-1558618666-fcd25c85cd64?auto=format&fit=crop&w=1000&q=85'],
  [sellers[0].id,'Mild steel plates','metal','Small plates and strips with light surface marks.',22,'kg','Used','Chennai',300,'https://images.unsplash.com/photo-1504917595217-d4dc5ebe6122?auto=format&fit=crop&w=1000&q=85'],
  [sellers[1].id,'Reclaimed pallet boards','wood','Salvaged boards, de-nailed and stacked.',15,'kg','Used','Bengaluru',0,'https://images.unsplash.com/photo-1513467655676-561b7d489a88?auto=format&fit=crop&w=1000&q=85']
 ];
 for (const material of materials) await add.run(...material.slice(0,5),material[4],...material.slice(5),'Available');
}
const untracked=(await db.prepare(`SELECT m.* FROM materials m WHERE NOT EXISTS (SELECT 1 FROM material_events e WHERE e.material_id=m.id AND e.event_type='listed')`).all());
const setStoredDate=db.prepare("UPDATE materials SET stored_at=COALESCE(stored_at,substr(created_at,1,10),date('now')) WHERE id=?");
const addListingEvent=db.prepare("INSERT INTO material_events (material_id,material_code,event_type,details,snapshot) VALUES (?,?, 'listed','Seed listing added to the marketplace',?)");
for(const material of untracked){await setStoredDate.run(material.id);await addListingEvent.run(material.id,`ML-${String(material.id).padStart(6,'0')}`,JSON.stringify({name:material.name,category:material.category,quantity:material.quantity,unit:material.unit,condition:material.condition,status:material.status}));}
console.log('Seed complete: demo users and materials are ready.');
