(() => {
  "use strict";
  const { rgb } = globalThis.ccdxToolGfx;
  const width=800, height=430, duration=9.6, tau=2*Math.PI;
  const diagonal=Math.SQRT1_2, groundPitch=.39, vertical=Math.sqrt(1-2*groundPitch**2);
  const camera=[vertical*diagonal,vertical*diagonal,groundPitch*Math.SQRT2];
  const light=[-.55,.16,.82];
  const wheelbase=32, floor=5;
  const palettes={
    light:{ paper:"#edf0e9", base:"#a4ada1", slab:"#d3d9ce", road:"#aeb9af", edge:"#64776d", line:"#40574f", stripe:"#e7e9d8", curb:"#e7eee2", speed:"#859e87",
      cream:"#f2ead4", roof:"#899a8d", copper:"#be9259",
      glassTrim:"#d5e0d1", bike:"#9ac8b1", vinyl:"#405649", metal:"#bed0c4", rubber:"#2b3c35", rim:"#718e81", gold:"#e0a544", goldLid:"#f3cb70",
      jacket:"#d8994d", pants:"#58727a", skin:"#dca780", visor:"#344d46", brake:"#b75543", lamp:"#fff2b6", shadow:"rgba(41,57,49,.24)" },
    dark:{ paper:"#172622", base:"#33453d", slab:"#566957", road:"#55675d", edge:"#7d9183", line:"#253b30", stripe:"#9ba995", curb:"#697e6e", speed:"#769683",
      cream:"#cec1a1", roof:"#6c857a", copper:"#a47a49",
      glassTrim:"#9cb2a5", bike:"#8fbea7", vinyl:"#3d5a4c", metal:"#9ab8a7", rubber:"#1b3027", rim:"#5e8072", gold:"#d59a45", goldLid:"#edbc63",
      jacket:"#be8847", pants:"#4a6971", skin:"#c89671", visor:"#263f35", brake:"#cc6d5a", lamp:"#f9df9c", shadow:"rgba(5,15,12,.48)" },
  };
  const id=p=>p;
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const norm=a=>{ const len=Math.hypot(...a)||1;return a.map(v=>v/len); };
  const mod=(a,b)=>((a%b)+b)%b;
  const project=([x,y,z])=>[(x-y)*diagonal,(x+y)*groundPitch-z*vertical];
  // Frames are built synchronously, then painted in camera depth order.
  let objects=[];
  function poly(points, fill, edge, weight=.55, bias=0, shade=0) {
    objects.push({points,fill,edge,weight,shade,depth:points.reduce((sum,p)=>sum+dot(p,camera),0)/points.length+bias});
  }
  function segment(a,b,fill,weight=1,bias=.16) { poly([a,b],null,fill,weight,bias); }
  function face(p, inside, fill, outline=null, bias=0) {
    let n=norm(cross(sub(p[1],p[0]),sub(p[2],p[1])));
    if(dot(n,sub(p[0],inside))<0)n=n.map(v=>-v);
    if(dot(n,camera)<=.015)return;
    const s=.73+.34*Math.max(0,dot(n,light));
    poly(p,fill,outline,.52,bias,s);
  }
  function prism(outline, a, b, fill, transform=id, edge="line", vertical=false) {
    const layer=k=>outline.map(([u,v])=>transform(vertical?[u,k,v]:[u,v,k]));
    const one=layer(a),two=layer(b);
    const center=Array.from({length:3},(_,k)=>[...one,...two].reduce((n,p)=>n+p[k],0)/(2*one.length));
    for(let i=0;i<one.length;i++){
      const j=(i+1)%one.length;
      face([one[i],one[j],two[j],two[i]],center,fill,edge);
    }
    face(one,center,fill,edge);face(two,center,fill,edge);
  }
  function box(x,y,z,w,d,h,fill,transform=id,edge="line") {
    prism([[x,y],[x+w,y],[x+w,y+d],[x,y+d]],z,z+h,fill,transform,edge);
  }
  function side(outline, wide, fill, transform=id, edge="line") {
    prism(outline,-wide/2,wide/2,fill,transform,edge,true);
  }
  function disk(center, u, v, r, count=20, angle=0) {
    return Array.from({length:count},(_,i)=>{
      const q=tau*i/count+angle;
      return center.map((x,j)=>x+r*(Math.cos(q)*u[j]+Math.sin(q)*v[j]));
    });
  }
  function sphere(x,y,z,rx,ry,rz,key,tr=id) {
    const rows=6, cols=12, center=tr([x,y,z]);
    const rings=Array.from({length:rows+1},(_,j)=>{
      const p=Math.PI*j/rows;
      return Array.from({length:cols},(_,i)=>{
        const q=tau*i/cols;
        return tr([x+rx*Math.sin(p)*Math.cos(q),y+ry*Math.sin(p)*Math.sin(q),z+rz*Math.cos(p)]);
      });
    });
    for(let j=0;j<rows;j++)for(let i=0;i<cols;i++){
      const k=(i+1)%cols, a=rings[j],b=rings[j+1];
      const p=j===0?[a[i],b[i],b[k]]:j===rows-1?[a[i],a[k],b[i]]:[a[i],a[k],b[k],b[i]];
      face(p,center,key);
    }
  }
  function tube(a,b,r,fill,tr=id) {
    const direction=norm(sub(b,a));
    const u=norm(cross(direction,Math.abs(direction[2])>.9?[0,1,0]:[0,0,1]));
    const v=cross(u,direction), n=8;
    const one=disk(a,u,v,r,n).map(tr), two=disk(b,u,v,r,n).map(tr);
    const middle=tr(a.map((x,i)=>(x+b[i])/2));
    for(let i=0;i<n;i++) {
      const j=(i+1)%n;face([one[i],one[j],two[j],two[i]],middle,fill);
    }
    face(one,middle,fill);face(two,middle,fill);
  }
  const incoming=370, bend=158, outgoing=380, total=incoming+bend+outgoing;
  const maxCurve=Math.PI/bend;
  const cruise=k=>.61+.55*(1-Math.max(0,Math.min(1,k/maxCurve)));
  function heading(s) {
    const p=Math.max(0,Math.min(1,(s-incoming)/bend));
    return (p-Math.sin(tau*p)/tau)*Math.PI/2;
  }
  function curvature(s) {
    if(s<=incoming||s>=incoming+bend)return 0;
    return (1-Math.cos(tau*(s-incoming)/bend))*Math.PI/(2*bend);
  }
  const route=[];
  let x=-244,y=56;
  for(let distance=0;distance<=total;distance++){
    if(distance){
      const theta=heading(distance-.5);
      x+=Math.cos(theta);y+=Math.sin(theta);
    }
    const yaw=heading(distance), k=curvature(distance);
    const fx=x+wheelbase*Math.cos(yaw),fy=y+wheelbase*Math.sin(yaw);
    const previous=route[distance-1];
    route.push({x,y,yaw,curvature:k,steer:Math.atan(wheelbase*k),distance,fx,fy,
      clock:previous?previous.clock+1/cruise((previous.curvature+k)/2):0,
      front:previous?previous.front+Math.hypot(fx-previous.fx,fy-previous.fy):0});
  }
  const finish=route.at(-1), origin=route[310].clock;
  const rearR=8.45,frontR=8.3;
  function pose(t){
    const moment=mod(origin+finish.clock*t/duration,finish.clock);
    let low=0,high=route.length-1;
    while(high-low>1){
      const midpoint=(low+high)>>1;
      if(route[midpoint].clock<=moment)low=midpoint;
      else high=midpoint;
    }
    const p=route[low],s=route[high], f=(moment-p.clock)/(s.clock-p.clock);
    const d=p.distance+f;
    const k=curvature(d);
    const speed=cruise(k)*finish.clock/duration;
    const bank=Math.atan(speed**2*k/430);
    return {x:p.x+(s.x-p.x)*f,y:p.y+(s.y-p.y)*f,yaw:heading(d),steer:Math.atan(wheelbase*k),speed,bank,
      rearAngle:d/rearR,frontAngle:(p.front+(s.front-p.front)*f)/frontR};
  }
  const roadSamples=route.filter((point,i)=>i%6===0 || i===total);
  const roadPoint=(p,offset,z)=>[p.x-offset*Math.sin(p.yaw),p.y+offset*Math.cos(p.yaw),z];
  function ribbon(left,right,z) {
    return [...roadSamples.map(p=>roadPoint(p,left,z)),
      ...[...roadSamples].reverse().map(p=>roadPoint(p,right,z))];
  }
  function platform(){
    const boundary=ribbon(-46,46,floor);
    for(let i=0;i<boundary.length;i++){
      const a=boundary[i], b=boundary[(i+1)%boundary.length];
      if((b[1]-a[1])-(b[0]-a[0])>0)poly([a,b,[b[0],b[1],-3],[a[0],a[1],-3]],"base",null);
    }
    poly(boundary,"slab","edge",.6);
    poly(ribbon(-35,35,floor+.045),"curb",null);
    poly(ribbon(-32,32,floor+.08),"road","edge",.54);
    for(let i=8;i<total-14;i+=19){
      segment(roadPoint(route[i],0,floor+.13),roadPoint(route[i+8],0,floor+.13),"stripe",.95);
    }
    for(let i=15;i<total-15;i+=13)for(const edge of [-1,1]) {
      segment(roadPoint(route[i],edge*35.5,floor+.16),roadPoint(route[i],edge*45.4,floor+.16),"base",.50);
    }
  }
  function streetLights(){
    for(const n of [305,443,613]){
      const p=route[n], cs=Math.cos(p.yaw),sn=Math.sin(p.yaw);
      const [x,y]=roadPoint(p,-40,0);
      const shadowOffset=36/light[2];
      segment([x,y,floor+.22],[x-light[0]*shadowOffset,y-light[1]*shadowOffset,floor+.22],"shadow",1.25);
      const tr=([u,v,z])=>[x+u*cs-v*sn,y+u*sn+v*cs,z];
      box(-2.8,-2.8,floor,5.6,5.6,1.8,"base",tr,"edge");
      tube([0,0,6],[0,0,42],1.22,"roof",tr);
      tube([0,0,42],[0,7,42],.93,"roof",tr);
      box(-2.8,5.4,40.5,5.6,6.2,2.4,"glassTrim",tr,"edge");
      poly([[ -2,6,40.48],[2,6,40.48],[2,10.6,40.48],[-2,10.6,40.48]].map(tr),"lamp",null,.45,.2);
    }
  }

  function wheel(x,r,spin,tr) {
    const center=x=>[x,0,r];
    const axis=[0,1,0],u=[1,0,0],v=[0,0,1];
    const ring=(y,rad)=>disk(center(x).map((value,j)=>value+axis[j]*y),u,v,rad,24).map(tr);
    const left=ring(-2.2,r),right=ring(2.2,r),inside=tr(center(x));
    for(let i=0;i<24;i++){
      const j=(i+1)%24;
      face([left[i],left[j],right[j],right[i]],inside,"rubber");
    }
    for(const s of [-1,1]){
      const normal=norm(sub(tr(center(x).map((value,j)=>value+s*axis[j])),inside));
      if(dot(normal,camera)<=0)continue;
      face(s===1?right:left,inside,"rubber","line",.04);
      poly(ring(s*2.23,r*.76),"rim","rubber",.6,.15);
      poly(ring(s*2.26,r*.61),"vinyl",null,.45,.21);
      const c=center(x).map((value,j)=>value+s*axis[j]*2.33);
      for(let j=0;j<5;j++){
        const f=-(spin+tau*j/5);
        const point=(k,angle)=>c.map((value,i)=>value+k*(u[i]*Math.cos(angle)+v[i]*Math.sin(angle)));
        poly([point(r*.25,f-.10),point(r*.64,f-.07),point(r*.64,f+.11),point(r*.24,f+.18)].map(tr),"metal",null,.4,.32);
      }
      poly(ring(s*2.38,r*.20),"metal","line",.52,.40);
    }
  }
  function riderBody(bob, steer, tr) {
    const hip=[11,0,27], shoulder=[15+bob,0,45], head=[18+bob,0,53];
    side([[7,27],[7.3,38],[10,45],[14,47],[18,45],[17,40],[15,34],[15,28]],12,"jacket",tr,"line");
    sphere(hip[0],0,hip[2],6,5.4,4.4,"pants",tr);
    for(const s of [-1,1]){
      const knee=[23,s*5.7,22], ankle=[19,s*5.0,12.5];
      tube([hip[0],s*3,hip[2]],knee,2.65,"pants",tr);
      sphere(knee[0],knee[1],knee[2],2.65,2.65,2.65,"pants",tr);
      tube(knee,ankle,2.25,"pants",tr);
      box(17,s*5-1.6,10.6,8,3.2,2.7,"vinyl",tr,"line");
      const elbow=[22,s*7,39.6+bob];
      const hand=[32-s*5.4*Math.sin(steer),s*5.4*Math.cos(steer),40];
      tube([shoulder[0],s*5,shoulder[2]-1],elbow,2.16,"jacket",tr);
      sphere(elbow[0],elbow[1],elbow[2],2.1,2.1,2.1,"jacket",tr);
      tube(elbow,hand,1.84,"jacket",tr);
      sphere(hand[0],hand[1],hand[2],1.6,1.56,1.46,"skin",tr);
    }
    tube([15,0,44],[17,0,50.5],2.5,"skin",tr);
    sphere(head[0],0,head[2],5.9,5.8,6.6,"skin",tr);
    sphere(head[0]-1.7,0,head[2]+2.7,6.1,6.5,5.7,"gold",tr);
    box(head[0]+2.5,-5.7,head[2]+1.9,4.2,11.4,1.9,"visor",tr,"line");
    for(const s of [-1,1]) {
      segment(tr([head[0]-3,s*5.1,head[2]+1]),tr([head[0]+.1,s*4.6,head[2]-4.9]),"visor",1.3,.5);
    }
  }
  function scooter(time){
    const m=pose(time),cs=Math.cos(m.yaw),sn=Math.sin(m.yaw);
    const tr=([x,y,z])=>[m.x+x*cs-y*sn,m.y+x*sn+y*cs,floor+z];
    const bank=m.bank, cb=Math.cos(bank), sb=Math.sin(bank);
    const leaned=([x,y,z])=>tr([x,y*cb+z*sb,z*cb-y*sb]);
    const bob=.29*Math.sin(tau*12*time/duration)+.11*Math.sin(tau*23*time/duration);
    const upper=([x,y,z])=>leaned([x,y,z+bob]);
    const liftWheel=(radius,steer)=>
      radius*(Math.hypot(cb,Math.sin(steer)*sb)-cb)+2.2*Math.abs(Math.cos(steer)*sb);
    const support=height=>p=>{const [x,y,z]=leaned(p);return [x,y,z+height];};
    const rear=support(liftWheel(rearR,0)), front=support(liftWheel(frontR,m.steer));
    const c=Math.cos(m.steer), k=Math.sin(m.steer);
    // The front rim, clamp, and both fork legs rotate in one steering frame.
    const steering=([x,y,z])=>front([wheelbase+(x-wheelbase)*c-y*k,(x-wheelbase)*k+y*c,z]);
    wheel(0,rearR,m.rearAngle,rear);
    wheel(wheelbase,frontR,m.frontAngle,steering);
    side([[-8,10],[-8,19],[-5,24],[9,24],[15,20],[18,14],[25,14],[26,18],[26,26],[28,31],[34,31],[37,25],[35,18],[30,11],[26,9],[12,9],[7,10]],10.8,"bike",upper);
    box(10,-5.4,10.3,16,10.8,1,"vinyl",upper,"line");
    side([[2,23],[2,25.9],[16,26.2],[17.5,25],[17,23.5]],9.4,"vinyl",upper);
    side([[26,28],[26.8,33],[33,36.3],[36,35],[35,28]],10,"bike",upper);
    for(const s of [-1,1]){
      const y=s*3.1;
      tube([wheelbase-5.8,y,28],[wheelbase-2.9,y,frontR+(28-frontR)/2],1.22,"metal",steering);
      tube([wheelbase-2.9,y,frontR+(28-frontR)/2],[wheelbase,y,frontR],.88,"rim",steering);
      tube([wheelbase,y,frontR],[wheelbase,y+s*.62,frontR],1.43,"metal",steering);
      tube(upper([5,s*2.6,15]),rear([0,s*2.6,rearR]),1.1,"metal");
      segment(upper([11,s*5.5,19]),upper([5,s*5.5,20]),"glassTrim",.82,.35);
    }
    tube([wheelbase-5.8,-3.1,28],[wheelbase-5.8,3.1,28],1.25,"vinyl",steering);
    box(35,-3.3,31.5,1.4,6.6,2.5,"lamp",upper,"line");
    box(-8.1,-3.4,21.2,1.1,6.8,2,"brake",upper,"line");
    tube([32,0,34],[32,0,40],1.16,"metal",upper);
    tube([32+5.4*Math.sin(m.steer),-5.4*Math.cos(m.steer),40],[32-5.4*Math.sin(m.steer),5.4*Math.cos(m.steer),40],.85,"vinyl",upper);
    tube([32,-4,40],[33.5,-6,46.6],.43,"metal",upper);
    sphere(33.5,-6,46.6,2.5,1.1,1.3,"metal",upper);
    box(-11,-6.9,22.7,13.2,13.8,2.7,"vinyl",upper);
    box(-12,-7.3,25.4,14.4,14.6,12.4,"gold",upper,"line");
    box(-12.4,-7.7,37.7,15.2,15.4,2.3,"goldLid",upper,"line");
    for(const s of [-1,1]){
      const pts=[[-8.9,s*7.34,28],[-3.4,s*7.34,28],[-3.9,s*7.34,33.2],[-8.4,s*7.34,33.2]].map(upper);
      poly(pts,"cream","line",.55,.7);
      segment(upper([-7.6,s*7.39,33.2]),upper([-7.1,s*7.39,34.8]),"line",.62,.8);
      segment(upper([-7.1,s*7.39,34.8]),upper([-5.1,s*7.39,34.8]),"line",.62,.8);
      segment(upper([-5.1,s*7.39,34.8]),upper([-4.8,s*7.39,33.2]),"line",.62,.8);
      segment(upper([-7.4,s*7.39,30.5]),upper([-4.8,s*7.39,30.5]),"copper",.8,.8);
    }
    riderBody(Math.sin(tau*12*time/duration-.9)*.26,m.steer,upper);
    const gain=Math.max(0,Math.min(1,(m.speed-76)/36));
    if(gain>0)for(let i=0;i<3;i++){
      const y=-7+7*i, z=2+i%2;
      const tone=i===1?"speed":"stripe";
      const head=-12-4*(i%2), tail=head-(5+9*gain)*(i===1?1:.63);
      segment(tr([tail,y,z]),tr([head,y,z]),tone,.42+.70*gain);
    }
    const contact=(x,r,transform,steer)=>{
      const q=Math.hypot(cb,Math.sin(steer)*sb);
      return transform([x+r*Math.sin(steer)*sb/q,2.2,-r*cb/q+r]);
    };
    return { body:upper([13,0,10]), contacts:[contact(0,rearR,rear,0),contact(wheelbase,frontR,steering,m.steer)] };
  }
  function renderer(context) {
    const ground=document.createElement("canvas"),back=ground.getContext("2d");
    let palette,paletteKey,groundKey,lamps,scale,left,top;
    const colorCache=new Map();
    function selectPalette(ink,surface) {
      const key=ink+"|"+surface;
      if(paletteKey===key)return;
      paletteKey=key;colorCache.clear();
      const colors=rgb(surface),accent=rgb(ink);
      const luminance=([r,g,b])=>.2126*r+.7152*g+.0722*b;
      const base=luminance(colors)<115?palettes.dark:palettes.light;
      const gray=values=>values[0]===values[1]&&values[1]===values[2];
      if(!gray(colors)||!gray(accent)){palette=base;return;}
      palette=Object.fromEntries(Object.entries(base).map(([name,value])=>{
        if(name==="shadow")return [name,luminance(colors)<115?"rgba(9,9,9,.48)":"rgba(49,49,49,.24)"];
        const shade=Math.round(luminance(rgb(value))).toString(16).padStart(2,"0");
        return [name,"#"+shade.repeat(3)];
      }));
    }


    function color(key, shade) {
      const source=palette[key]||key;
      if(!shade || !source.startsWith("#"))return source;
      const step=Math.round(shade*22)/22;
      const k=source+":"+step;
      if(!colorCache.has(k)){
        const rgb=[1,3,5].map(i=>parseInt(source.slice(i,i+2),16));
        colorCache.set(k,"rgb("+rgb.map(x=>Math.max(0,Math.min(255,Math.round(x*step)))).join(",")+")");
      }
      return colorCache.get(k);
    }
    function paint(context, shapes, sort=true) {
      const list=sort?[...shapes].sort((a,b)=>a.depth-b.depth):shapes;
      context.lineCap="round";context.lineJoin="round";
      for(const shape of list){
        context.beginPath();
        shape.points.forEach((point,i)=>{const p=project(point);if(i)context.lineTo(...p);else context.moveTo(...p);});
        if(shape.fill){context.closePath();context.fillStyle=color(shape.fill,shape.shade);context.fill();}
        if(shape.edge){context.strokeStyle=color(shape.edge);context.lineWidth=shape.weight;context.stroke();}
      }
    }

    function baseTransform(target) {
      target.setTransform(1.47*scale,0,0,1.47*scale,left+407*scale,top+81*scale);
    }
    function softShadow(target, point, horizontal, vertical, strength) {
      const [x,y]=project(point);
      target.save();
      target.translate(x,y);
      target.scale(horizontal,vertical);
      target.globalAlpha=strength;
      const blur=target.createRadialGradient(0,0,.12,0,0,1);
      blur.addColorStop(0,palette.shadow);blur.addColorStop(1,"transparent");
      target.fillStyle=blur;
      target.beginPath();target.ellipse(0,0,1,1,0,0,tau);target.fill();
      target.restore();
    }
    function drawFloor(target,w,h) {
      target.setTransform(1,0,0,1,0,0);
      target.fillStyle=palette.paper;target.fillRect(0,0,w,h);
      baseTransform(target);
      objects=[];platform();paint(target,objects,false);
      objects=[];streetLights();
      paint(target,objects.filter(item=>item.edge==="shadow"),false);
      lamps=objects.filter(item=>item.edge!=="shadow");
      objects=[];
    }
    return (_style, { time, width:canvasWidth, height:canvasHeight, dpr, ink, surface, reducedMotion })=>{
      if(!(canvasWidth>0&&canvasHeight>0))return;
      selectPalette(ink,surface);
      const w=Math.round(canvasWidth*dpr), h=Math.round(canvasHeight*dpr);
      scale=Math.max(w/width,h/height);
      left=(w-width*scale)/2;top=(h-height*scale)/2;
      const key=[w,h,paletteKey].join("|");
      context.save();
      try {
        if(back){
          if(key!==groundKey){
            ground.width=w;ground.height=h;
            drawFloor(back,w,h);groundKey=key;
          }
          context.setTransform(1,0,0,1,0,0);context.drawImage(ground,0,0);
        } else drawFloor(context,w,h);
        baseTransform(context);objects=[];
        const frame=scooter(reducedMotion?1.18:mod(time,duration));
        const projectionDistance=(frame.body[2]-floor)/light[2];
        softShadow(context,[frame.body[0]-light[0]*projectionDistance,frame.body[1]-light[1]*projectionDistance,floor+.18],27,9,.78);
        for(const [x,y] of frame.contacts)softShadow(context,[x,y,floor+.19],6,2.6,.65);
        paint(context,lamps.concat(objects));objects=[];
      } finally { context.restore(); }
    };
  }
  globalThis.ccdxToolDelivery = renderer;
})();
