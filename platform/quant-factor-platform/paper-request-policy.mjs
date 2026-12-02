// Authentication is enforced before this policy. Remote writes are opt-in;
// forwarded headers alone never grant access to simulated account operations.
export function paperWriteAllowed(req,{remoteEnabled=false,publicOrigin=''}={}) {
  const local=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
  let origin=null;try{if(req.headers.origin)origin=new URL(req.headers.origin);}catch{return false;}
  if(local&&(!origin||origin.protocol==='http:'&&origin.host===req.headers.host))return true;
  if(!remoteEnabled||!origin||!publicOrigin)return false;
  try{const configured=new URL(publicOrigin);return ['http:','https:'].includes(configured.protocol)&&configured.origin===origin.origin&&configured.host===req.headers.host;}catch{return false;}
}
