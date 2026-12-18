// All geometry is generated locally. The renderer never accesses the camera or mic.
import * as T from '/three/three.module.min.js';

export function portrait(canvas) {
  const renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.65));
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-2, 2, 2, -2, .1, 20);
  camera.position.set(0, -.35, 7);
  const group = (parent, x=0, y=0, z=0) => {
    const g = new T.Group();
    g.position.set(x,y,z);
    parent.add(g);
    return g;
  };
  const torso = group(scene);
  const head = group(torso);
  const material = (color, roughness = .68) => new T.MeshStandardMaterial({color, roughness});
  const skin = material(0xcc8060), lip = material(0xa43945), ear = material(0xb3594b);
  const hair = material(0x22182b,.44), waves = material(0x352434,.46);
  const ink = material(0x170f22), ivory = material(0xfff8f1);
  const jacket = material(0x11616b), lapel = material(0x1d7a81);
  const gold = material(0xfac06b,.27), iris = material(0x563028);
  const sphere = new T.SphereGeometry(1,28,20);
  function mesh(parent, geometry, mat, x=0,y=0,z=0) {
    const m = new T.Mesh(geometry,mat);
    m.position.set(x,y,z);
    parent.add(m);
    return m;
  }
  function oval(parent, mat, x,y,z, width,height,depth, tilt=0) {
    const o = mesh(parent,sphere,mat,x,y,z);
    o.scale.set(width,height,depth);
    o.rotation.z = tilt;
    return o;
  }
  function line(parent,mat,radius,points) {
    const curve = new T.CatmullRomCurve3(points.map(p=>new T.Vector3(...p)));
    return mesh(parent,new T.TubeGeometry(curve,28,radius,9,false),mat);
  }
  // The tapered lower face and rounded cheekbones share one continuous surface.
  const face = new T.SphereGeometry(1,72,64);
  const pos = face.attributes.position;
  for (let i=0; i<pos.count; i++) {
    const x=pos.getX(i), y=pos.getY(i), z=pos.getZ(i);
    const lower = Math.max(0,-y);
    const cheek = Math.exp(-((Math.abs(x)-.45)**2 + (y+.2)**2)*18);
    const chin = Math.exp(-((y+.66)**2)*6);
    pos.setXYZ(i,x*.795*(1-.27*lower),y*.994,
      z*.764 + Math.max(0,z)*(.057*cheek+.069*chin)+.19*lower);
  }
  face.computeVertexNormals();
  mesh(head,face,skin);
  oval(head,hair,0,.16,-.29,.91,1.084,.92);
  oval(head,hair,.06,.86,-.48,.64,.55,.61,-.17);
  oval(head,waves,-.19,.845,.31,.665,.34,.535,.25);
  oval(head,hair,.524,.677,.277,.375,.495,.5,.54);
  oval(head,hair,-.645,.448,.068,.235,.49,.49,-.32);
  line(head,waves,.049,[[.23,1.115,.54],[-.24,1.055,.743],[-.654,.801,.621],[-.813,.365,.36]]);
  line(head,hair,.058,[[.35,.88,.64],[.632,.624,.64],[.78,.301,.393],[.752,-.099,.345]]);
  const eyes = [], brows = [];
  for(const sign of [-1,1]) {
    const side = sign;
    oval(head,skin,side*.757,-.087,.04,.133,.218,.138,side*-.13);
    oval(head,ear,side*.797,-.086,.14,.058,.129,.035);
    oval(head,gold,side*.79,-.257,.17,.046,.05,.047);
    const hoop = mesh(head,new T.TorusGeometry(.089,.016,10,36),gold,side*.795,-.348,.17);
    hoop.rotation.y = side*.31;
    const eye = group(head,side*.313,.013,.709);
    eye.rotation.y = side*.32;
    oval(eye,ivory,0,0,0,.184,.113,.071);
    oval(eye,iris,-side*.016,.006,.047,.099,.104,.045);
    oval(eye,ink,-side*.016,.011,.079,.065,.072,.024);
    oval(eye,ivory,-.039,.048,.101,.024,.024,.009);
    oval(eye,ivory,.03,-.02,.098,.009,.009,.007);
    line(eye,hair,.014,[[-side*.166,.01,.012],[-side*.071,.105,.037],[side*.06,.114,.035],[side*.171,.052,.014],[side*.204,.075,0]]);
    eyes.push(eye);
    const brow = group(head,side*.32,.251,.686);
    brow.rotation.y = side*.38;
    line(brow,waves,.029,[[-side*.145,-.009,.015],[0,.047,.021],[side*.109,.034,.01],[side*.182,-.008,-.028]]);
    brows.push(brow);
  }
  oval(head,skin,0,-.088,.742,.077,.216,.078);
  oval(head,skin,0,-.192,.8,.101,.075,.085);
  for(const s of [-1,1]) oval(head,ear,s*.067,-.226,.844,.019,.009,.009);
  const mouth = group(head,0,-.444,.814);
  const opening = oval(mouth,material(0x571c30),0,0,.005,.175,.012,.012);
  const teeth = oval(mouth,ivory,0,.006,.016,.131,.011,.008);
  const lowerLip = line(mouth,lip,.026,[[-.173,.012,-.023],[0,-.051,.015],[.173,.012,-.023]]);
  line(mouth,lip,.019,[[-.185,.024,-.028],[-.073,.026,.016],[0,.015,.02],[.073,.026,.016],[.185,.024,-.028]]);
  // High collar, tailored jacket and gold pin.
  oval(torso,skin,0,-1.082,-.02,.306,.511,.311);
  oval(torso,jacket,0,-2.04,-.1,1.443,.837,.665);
  oval(torso,ivory,0,-1.62,.16,.452,.488,.333);
  for (const s of [-1,1]) {
    oval(torso,jacket,s*.87,-1.992,-.11,.561,.721,.616,s*.458);
    oval(torso,lapel,s*.43,-1.666,.354,.216,.619,.163,-s*.475);
    oval(torso,ivory,s*.207,-1.34,.324,.092,.271,.082,-s*.64);
  }
  oval(torso,gold,.594,-1.635,.525,.065,.065,.021);
  scene.add(new T.HemisphereLight(0xfff6ef,0xc6c2ec,1.56));
  for (const [color,power,x,y,z] of [[0xffead4,2.13,-3,4,5],[0xffe5dc,.74,3,.7,2],[0xa6e6fc,3.4,2.6,3,-3]]) {
    const light = new T.DirectionalLight(color,power);
    light.position.set(x,y,z);
    scene.add(light);
  }
  const resize = new ResizeObserver(() => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const v = Math.max(1.96,1.22*h/w);
    camera.left = -v*w/h; camera.right = v*w/h;
    camera.top = v; camera.bottom = -v;
    camera.updateProjectionMatrix();
    renderer.setSize(w,h,false);
  });
  resize.observe(canvas);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let last = 0, jaw = 0;
  function frame(ms) {
    if (document.hidden || ms-last < (canvas.closest('.talking') ? 38 : 65)) return;
    last = ms;
    const t = ms/1000;
    const speaking = canvas.closest('.talking') != null;
    const energy = speaking ? 1 : 0;
    const motion = reduced.matches ? 0 : 1;
    const blink = Math.max(.055,Math.min(1,Math.abs((t%4.15)-2.22)*10));
    for (const e of eyes) e.scale.y = motion ? blink : 1;
    for (const b of brows) b.position.y = .251 + motion*energy*.026*Math.sin(t*3.2);
    torso.position.y = .015*Math.sin(2*t)*motion;
    head.rotation.set(motion*(.016*Math.sin(t*1.4)+energy*.038*Math.sin(t*4.1)),
      motion*.078*Math.sin(t*.84),motion*.038*Math.sin(t*1.21));
    const beat = .45+.29*Math.sin(t*22)+.21*Math.sin(t*35);
    jaw += .4*(energy*(motion ? beat : .34)-jaw);
    opening.scale.y = .017+jaw*.068;
    opening.position.y = -.004-jaw*.064;
    lowerLip.scale.y = 1 + jaw*1.45;
    lowerLip.position.y = -jaw*.045;
    mouth.scale.x = 1-jaw*.19;
    teeth.visible = jaw>.18;
    renderer.render(scene,camera);
    if (!canvas.dataset.ready) canvas.dataset.ready = 'true';
  }
  renderer.setAnimationLoop(frame);
  return () => {
    renderer.setAnimationLoop(null);
    resize.disconnect();
    const resources = new Set();
    scene.traverse(o => { if (o.isMesh) { resources.add(o.geometry); resources.add(o.material); } });
    resources.forEach(r => r.dispose());
    renderer.dispose();
  };
}
