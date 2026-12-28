// Only categorical changes leave this module. Never examine remote video or screen shares.
export function stableReading() {
  let previous, since=0, samples=0, last=0;
  return (value,now)=>{
    if (value!==previous || now-last>2500) {
      previous=value;
      since=now;
      samples=0;
    }
    last=now;
    samples++;
    return samples>=5 && now-since>=5000 ? value : null;
  };
}

async function loadDetector(){
  const {FilesetResolver,FaceLandmarker}=await import('/vision/vision_bundle.mjs');
  const files=await FilesetResolver.forVisionTasks('/vision/wasm');
  return FaceLandmarker.createFromOptions(files,{
    baseOptions:{modelAssetPath:'/models/face_landmarker.task',delegate:'CPU'},
    runningMode:'VIDEO',numFaces:2,outputFaceBlendshapes:false
  });
}

export function monitorPresence({video,active,ready,send,button,note,receipt}) {
  const labels={one_face:'Camera checks on',no_face:'No face in view',multiple_faces:'Multiple faces in view',
    camera_off:'Checks paused · Camera off',stalled:'Checks paused · Video stalled',unavailable:'Camera checks unavailable'};
  const key='camera-stop:'+receipt;
  const stable=stableReading();
  let closed=false,timer,model,failed=false,frame=-1,lastFrame=0,lastCheck=-Infinity,saved;
  const current=()=>!closed && active() && note.isConnected;
  function dispose(){
    closed=true;
    clearTimeout(timer);
    model?.close();
    model=null;
  }
  async function withdraw(){
    dispose();
    try {sessionStorage.setItem(key,'off');} catch {}
    button.disabled=true;
    note.textContent='Camera checks stopped';
    try{
      await send('stopped');
      button.hidden=true;
      try {sessionStorage.removeItem(key);} catch {}
    } catch {
      note.textContent='Stopped locally · Could not save';
      button.textContent='Retry saving';
      button.disabled=false;
    }
  }
  button.onclick=withdraw;
  async function tick(){
    if(!current()) return dispose();
    if(document.hidden || !ready()){
      lastCheck=-Infinity;
      note.textContent=document.hidden?'Checks paused · Tab hidden':'Waiting for camera';
      timer=setTimeout(tick,1000);
      return;
    }
    try{
      const now=performance.now();
      if (now-lastCheck>=10000) {
        const result=await send('check');
        if (!current() || !result.active) return dispose();
        lastCheck=performance.now();
        if(document.hidden) return tick();
      }
      const v=video();
      let state;
      if (!v || v.hidden || !v.srcObject?.getVideoTracks().some(t=>t.enabled && t.readyState==='live')) {
        state='camera_off';
      } else if (failed) {
        state='unavailable';
      } else if (!model) {
        try {
          model=await loadDetector();
          if(!current()) return dispose();
          lastCheck=-Infinity;
        } catch {failed=true;}
      } else if (v.readyState<2 || v.currentTime===frame) {
        if(now-lastFrame>=3000) state='stalled';
      } else {
        frame=v.currentTime;
        lastFrame=now;
        try {
          const count=model.detectForVideo(v,performance.now()).faceLandmarks.length;
          state=count===1?'one_face':count===0?'no_face':'multiple_faces';
        } catch {failed=true;state='unavailable';}
      }
      if(state){
        note.textContent=labels[state];
        const confirmed=stable(state,performance.now());
        if(confirmed && saved!==confirmed){
          const result=await send(confirmed);
          if(!result.active) {
            note.textContent='Camera checks ended';
            return dispose();
          }
          if(!result.retry) saved=confirmed;
        }
      }
    }catch{
      if(current()) note.textContent='Checks paused · Connection or permission lost';
      return dispose();
    }
    if(current()) timer=setTimeout(tick,1000);
  }
  let stopped=false;
  try {stopped=sessionStorage.getItem(key)==='off';} catch {}
  if(stopped) withdraw(); else tick();
  return dispose;
}
