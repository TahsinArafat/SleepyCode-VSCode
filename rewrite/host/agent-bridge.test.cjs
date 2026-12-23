'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {EventEmitter}=require('node:events');
const {agentInference,inference}=require('./bridge.cjs');

async function safeRejection(run,mode,message,match){
  let starts=0;
  const secret='fictional untrusted upstream text';
  const childFactory=(_binary,operation)=>{
    assert.equal(operation,mode);
    starts++;
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){}});
    child.stdin.once('data',()=>queueMicrotask(()=>{
      child.stdout.write(JSON.stringify({ok:false,error:message,extra:secret})+'\n');
      child.emit('close',0);
    }));
    return child;
  };
  await assert.rejects(run('/not/a/real/binary',{fictional:true},new AbortController().signal,
    ()=>assert.fail('error must not stream provider output'),childFactory),error=>{
    assert.match(error.message,match);
    assert(!error.message.includes(secret));
    return true;
  });
  assert.equal(starts,1);
}

test('Agent separates gateway rejection, malformed stream, parallel tool slots and truncation without retrying',async()=>{
  for(const [message,match] of [
    ['The gateway rejected the chat request.', /^The provider rejected this Agent request/],
    ['The model returned an invalid or unsupported workspace tool call.', /unsupported or invalid tool call/],
    ['The model returned more than one workspace tool slot.', /one tool at a time/],
    ['The gateway returned an unsupported structured stream frame.', /did not match the supported Agent format/],
    ['The gateway reported a provider error in the tool stream.', /error during the Agent stream/],
    ['The model reached its token limit during a workspace tool call.', /token limit before completing a tool call/],
    ['The gateway response was interrupted or timed out.', /interrupted or timed out/],
    ['fictional untrusted upstream text', /^The request failed/],
  ])await safeRejection(agentInference,'infer-agent',message,match);
});
test('plain Chat keeps a bounded transport error without exposing the raw body',async()=>{
  await safeRejection(inference,'infer','The gateway returned an unsupported response type.',/response format SleepyCode does not support/);
  await safeRejection(inference,'infer','The gateway requested a tool instead of a text reply. No tool was run.',/requested a tool in Chat mode/);
});
