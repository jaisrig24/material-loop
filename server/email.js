import nodemailer from 'nodemailer';

export function isEmailConfigured() {
 return Boolean(
  process.env.SMTP_HOST?.trim() &&
  process.env.SMTP_USER?.trim() &&
  process.env.SMTP_PASS &&
  process.env.SMTP_FROM?.trim() &&
  Number(process.env.SMTP_PORT) > 0
 );
}

export async function sendEmail({to,subject,text}) {
 if (!isEmailConfigured()) throw new Error('SMTP email delivery is not configured.');
 const port=Number(process.env.SMTP_PORT);
 const transport=nodemailer.createTransport({
  host:process.env.SMTP_HOST.trim(),
  port,
  secure:process.env.SMTP_SECURE==='true',
  auth:{user:process.env.SMTP_USER.trim(),pass:process.env.SMTP_PASS}
 });
 await transport.sendMail({from:process.env.SMTP_FROM.trim(),to,subject,text});
}
