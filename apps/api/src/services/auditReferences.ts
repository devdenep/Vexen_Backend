// Only identity fields are resolved. Permission masks/counters must never be interpreted as users.
const keys=new Set(["id","user_id","channel_id","parent_id","owner_id","role_id","afk_channel_id","system_channel_id","rules_channel_id","public_updates_channel_id","widget_channel_id"]);
export function collectAuditReferenceIds(changes:unknown,extra:unknown):string[]{
 const found=new Set<string>();const collect=(value:unknown,key:string,depth:number)=>{if(depth>6||found.size>=1000)return;
  if(typeof value==="string"&&/^\d{16,20}$/.test(value)&&keys.has(key)){found.add(value);return;}
  if(Array.isArray(value)){for(const v of value)collect(v,key,depth+1);return;}
  if(value&&typeof value==="object")for(const [k,v] of Object.entries(value)){if(k!=="_vexen")collect(v,k,depth+1);}
 };
 if(Array.isArray(changes))for(const c of changes)if(c&&typeof c==="object"&&typeof c.key==="string"){collect(c.old??c.old_value,c.key,0);collect(c.new??c.new_value,c.key,0);}
 collect(extra,"",0);return [...found];
}
