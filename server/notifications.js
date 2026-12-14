import db from './db.js';
import {isEmailConfigured,sendEmail} from './email.js';

const preferenceForType=(type)=>{
 if(type==='new_message')return 'notify_messages';
 if(type.includes('material')||type.includes('listing'))return 'notify_listings';
 return 'notify_requests';
};

export async function createNotification(userId,type,message,materialId=null) {
 const preferences=(await db.prepare('SELECT email,name,notify_email,notify_messages,notify_requests,notify_listings FROM users WHERE id=? AND is_active=1').get(userId));
 if(!preferences||!preferences[preferenceForType(type)])return false;
 (await db.prepare('INSERT INTO notifications (user_id,material_id,type,message) VALUES (?,?,?,?)').run(userId,materialId,type,message));
 if(preferences.notify_email&&isEmailConfigured()) {
  sendEmail({to:preferences.email,subject:'MaterialLoop account update',text:message})
   .catch(error=>console.error('Account notification email delivery failed:',error.message));
 }
 return true;
}
