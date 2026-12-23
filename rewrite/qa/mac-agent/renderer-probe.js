// Test-only code. Runs after the unmodified runtime panel inside the genuine
// disposable VSCodium webview. Never acquires the VS Code API itself.
(() => {
  const prompt='Inspect the fictional fixture using the reviewed tools.';
  const final='Fixture: I reviewed the workspace listing and one saved text file.';
  const proof='Fixture DOM observed the final tool-based reply.';
  const get=id=>document.getElementById(id);
  const tick=(test,done)=>{
    const limit=Date.now()+20000;
    const watch=()=>{if(test())done();else if(Date.now()<limit)setTimeout(watch,32);};
    watch();
  };
  const enter=value=>{const box=get('prompt');box.value=value;box.dispatchEvent(new Event('input',{bubbles:true}));};
  tick(()=>!get('agentBar').hidden&&!get('agentMode').disabled,()=>{
    get('agentMode').click();
    tick(()=>get('agentMode').getAttribute('aria-pressed')==='true',()=>{
      enter(prompt);get('send').click();
      tick(()=>[...get('messages').querySelectorAll('li')].some(li=>li.textContent.includes(final)),()=>{
        enter(proof); // Observed by the actual production draft message handler.
      });
    });
  });
})();
