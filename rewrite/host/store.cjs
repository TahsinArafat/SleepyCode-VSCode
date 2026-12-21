'use strict';
const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const CAP=72*1024;
const empty=()=>({entries:[],omitted:0,busy:false});
function validated(s){
  if(!s||!Array.isArray(s.entries)||s.entries.length>32)return;
  if(!s.entries.every(x=>x && ['user','assistant'].includes(x.role)&&typeof x.text==='string' && x.text.trim() && Buffer.byteLength(x.text)<=(x.role==='user'?16:24)*1024 && Object.keys(x).every(k=>k==='role'||k==='text')))return;
  if(Buffer.byteLength(JSON.stringify(s.entries))>64*1024)return;
  return {entries:s.entries,omitted:Number.isSafeInteger(s.omitted)&&s.omitted>=0?s.omitted:0,busy:false};
}
class Store {
  constructor(root,{space,current=()=>true}={}){this.space=space;this.current=current;this.root=root;this.pending=null;this.running=null;this.name=root&&path.join(root,'rust-conversation-v1.json');}
  async read(){
    if(!this.name||!this.current())return empty();
    let fd;try{
      if(this.space&&(!await this.space.prepare({create:false})||!this.current()))return empty();
      const st=await fs.lstat(this.name);if(!st.isFile()||st.nlink!==1||st.size>CAP)return empty();
      fd=await fs.open(this.name,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
      const opened=await fd.stat();if(!opened.isFile()||opened.nlink!==1||opened.size>CAP||opened.dev!==st.dev||opened.ino!==st.ino)return empty();
      const b=Buffer.alloc(CAP+1);let n=0;
      while(n<b.length){const v=await fd.read(b,n,b.length-n,null);if(!v.bytesRead)break;n+=v.bytesRead;}
      const final=await fs.lstat(this.name);if(!this.current()||n>CAP||!final.isFile()||final.nlink!==1||final.dev!==opened.dev||final.ino!==opened.ino||final.size!==opened.size||final.mtimeMs!==opened.mtimeMs)return empty();
      return validated(JSON.parse(b.toString('utf8',0,n)))||empty();
    }catch{return empty();}finally{await fd?.close().catch(()=>{});}
  }
  save(state){
    if(!this.name||!this.current())return Promise.resolve();
    const clean=validated(state);if(!clean)return Promise.reject(new Error('Invalid conversation state.'));
    this.pending=JSON.stringify(clean);if(!this.running)this.running=this.drain();return this.running;
  }
  async drain(){
    try{
      if(!this.space)await fs.mkdir(this.root,{recursive:true,mode:0o700});
      while(this.pending!==null){
        const text=this.pending;this.pending=null;if(!this.current())return;
        if(this.space&&(!await this.space.prepare({create:true})||!this.current()))return;
        const temp=this.name+'.'+crypto.randomUUID()+'.tmp';let created=false;
        try{
          const fd=await fs.open(temp,'wx',0o600);created=true;
          try{await fd.writeFile(text);}finally{await fd.close();}
          if(!this.current()||(this.space&&!await this.space.prepare({create:false}))||!this.current())return;
          await fs.rename(temp,this.name);created=false;
        }finally{if(created)await fs.unlink(temp).catch(()=>{});}
      }
    }finally{this.running=null;}
  }
}
module.exports={Store,validated,empty};
