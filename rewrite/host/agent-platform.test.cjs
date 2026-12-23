'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {supportsWorkspaceTools:allows}=require('./bridge.cjs');
test('workspace tool gate permits only Apple Silicon and the labeled Linux GNU x64 helper',()=>{
 const found=tag=>p=>{assert.equal(p,'/fixture/ext/rewrite/bin/platform.json');return tag;};
 const no=()=>{throw Error('missing label');};
 assert.equal(allows('/fixture/ext','darwin','arm64',no),true);
 assert.equal(allows('/fixture/ext','linux','x64',found({target:'linux-x64',workspaceReader:2})),true);
 for(const tag of [{target:'linux-x64',workspaceReader:1},{target:'alpine-x64',workspaceReader:2},{target:'linux-arm64',workspaceReader:2},{target:'linux-x64'},null,{}])
  assert.equal(allows('/fixture/ext','linux','x64',found(tag)),false);
 for(const [os,arch] of [['linux','arm64'],['win32','x64'],['darwin','x64'],['aix','x64']])
  assert.equal(allows('/fixture/ext',os,arch,no),false);
 assert.equal(allows('/fixture/ext','linux','x64',no),false);
});
