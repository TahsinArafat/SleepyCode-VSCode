'use strict';
// Plain shape validation for the fixed read-only native model transport.
// Path policies and explicit per-call approval still run before disk I/O.
const READ='read_workspace_file',LIST='list_workspace_directory';
const SEARCH='search_workspace_text',DIAGNOSTICS='get_workspace_diagnostics';
const LABELS=Object.freeze({[READ]:'Read a workspace file',[LIST]:'List a workspace directory',
  [SEARCH]:'Search saved workspace text',[DIAGNOSTICS]:'Check cached file diagnostics'});
const BAD_QUERY=/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f\ud800-\udfff\ufeff]/u;
function validCall(t){
  if(!t||typeof t!=='object'||Array.isArray(t)||typeof t.name!=='string'||!Object.hasOwn(LABELS,t.name)||
     !['name','id','path'].every(k=>Object.hasOwn(t,k))||
     typeof t.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(t.id)||
     typeof t.path!=='string'||!t.path||Buffer.byteLength(t.path)>240)return false;
  if(t.name!==SEARCH)return Object.keys(t).length===3;
  return Object.keys(t).length===4&&Object.hasOwn(t,'query')&&typeof t.query==='string'&&
    !!t.query.trim()&&Buffer.byteLength(t.query)<=128&&!BAD_QUERY.test(t.query);
}
module.exports={READ,LIST,SEARCH,DIAGNOSTICS,LABELS,validCall};
