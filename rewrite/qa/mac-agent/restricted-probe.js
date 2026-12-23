// Only injected into the disposable test-owned webview, never the distribution.
(() => {
  const get=id=>document.getElementById(id),until=(cond,next)=>{
    const end=Date.now()+20000;
    (function tick(){if(cond())next();else if(Date.now()<end)setTimeout(tick,32);})();
  };
  const type=text=>{const box=get('prompt');box.value=text;box.dispatchEvent(new Event('input',{bubbles:true}));};
  until(()=>!get('agentBar').hidden && get('agentMode').disabled && /trusted local folder/i.test(get('modeHint').textContent),()=>{
    type('Explain the test workspace');get('send').click();
    until(()=>!get('error').hidden && /Trust this workspace/i.test(get('error').textContent),()=>{
      type('Fixture DOM confirmed Restricted Mode after pressing Send.');
    });
  });
})();
