(() => {
  "use strict";
  globalThis.ccdxToolSiegeTank = ctx => {
    const shadowCanvas = document.createElement("canvas");
    const shadow = shadowCanvas.getContext("2d");
    const TAU = 2 * Math.PI;
    const duration = 6.5;
    const fire = 3.65;
    const { mix, clamp: clampRange, rgb, toneMaker, vec: { add, sub, scale: mul, dot, cross, unit } } = globalThis.ccdxToolGfx;
    const mix3 = (a,b,t) => a.map((v,i)=>mix(v,b[i],t));
    const clamp = x => clampRange(x,0,1);
    const smooth = (t,a,b) => {const k=clamp((t-a)/(b-a));return k*k*(3-2*k);};
    const settle = (t,a,b) => {const k=clamp((t-a)/(b-a));return k*k*k*(10+k*(-15+6*k));};
    const rand = n => {const x=Math.sin(n*127.1+31.7)*43758.5453;return x-Math.floor(x);};
    const eye = unit([.46,-.888,.60]);
    const right = unit([.888,.46,0]);
    const up = unit(cross(eye,right));
    const light = unit([-.36,-.38,.83]);
    const identity = p => p;
    const palettes = {
      dark:{paper:"#111c29", grid:"#24364a", plate:"#1a2a3c", plateAlt:"#1c2e41", seam:"#40556b", joint:"#445972",
        edge:"#98aec2", detail:"#455d74", bright:"#b7c9d8", workLine:"#c5ad70", mark:"#8b774f", contact:"#0a111a", lamp:"#e1cf9d", glare:"#fff1c7", smoke:"#8195a7",
        hull:["#253b52","#4d6c86","#89a4bb"], armor:["#293a4c","#577086","#94a9bb"], steel:["#34465b","#677e92","#b7cad8"],
        track:["#101a25","#263746","#4f6475"], hub:["#243348","#516a7e","#a8bdce"], glass:["#101d2d","#2e5069","#75a2bf"],
        inset:["#131f2e","#283d51","#42607a"], brass:["#483b2d","#887454","#c1aa75"], white:["#415a6c","#809bad","#c6d5e0"],
        bore:"#14212e", sleeveShade:["#243443","#41596e","#7b93a6"], tube:["#344a5d","#7090a4","#c5d5df"]},
      light:{paper:"#f5f8fb",grid:"#dce5ed",plate:"#eaf0f6",plateAlt:"#e5edf5",seam:"#b2c1ce",joint:"#879dad",
        edge:"#395165",detail:"#536f87",bright:"#f1f7fc",workLine:"#856730",mark:"#a48b56",contact:"#3d5267",lamp:"#9c7c40",glare:"#fff4d2",smoke:"#7b8fa0",
        hull:["#627e96","#8ba7bd","#cbdce8"],armor:["#698094","#9eb4c6","#d9e3eb"],steel:["#71899d","#9bafbf","#e5edf3"],
        track:["#273947","#485d6d","#8599a8"],hub:["#435d72","#859bac","#c3d3de"],glass:["#294454","#4d7087","#9fbbce"],
        inset:["#354f64","#5f7c92","#8aa5ba"],brass:["#7a674c","#a68b5c","#ddc892"],white:["#7d94a6","#a9bdcb","#eef5fa"],
        bore:"#253949",sleeveShade:["#465f71","#718b9c","#b3c5d1"],tube:["#59798d","#a3b8c7","#e9f1f7"]}
    };
    let palette, paletteKey, dark, originX, originY, scale, width, height;
    const faces=[], effects=[], shadowPoints=[], tubeShadows=[];
    const toneCache = new Map();
    const project = p => [originX+dot(p,right)*scale,originY-dot(p,up)*scale];
    const avgDepth = points => points.reduce((v,p)=>v+dot(p,eye),0)/points.length;
    function shade(material, normal) {
      if (!Array.isArray(palette[material])) return palette[material];
      const hue=palette[material];
      const level=Math.round(clamp(.22+.78*Math.max(0,dot(normal,light)))*20);
      const key=material+level;
      if (!toneCache.has(key)) {
        const step=level/10, rgb=hue.map(c=>[1,3,5].map(i=>parseInt(c.slice(i,i+2),16)));
        const a=step>1?1:0;
        toneCache.set(key,`rgb(${mix3(rgb[a],rgb[a+1],step-a).map(Math.round).join(",")})`);
      }
      return toneCache.get(key);
    }
    function face(points, material, stroke="edge", size=.57, bias=0) {
      const normal=unit(cross(sub(points[1],points[0]),sub(points[2],points[0])));
      const visible=dot(normal,eye);
      if (visible<.003) return;
      faces.push({points,fill:shade(material,normal),stroke:stroke && palette[stroke],size,depth:avgDepth(points)+bias});
    }
    function line(a,b,stroke="detail",size=.55,bias=.024) {
      const color=palette[stroke];
      faces.push({points:[a,b],stroke:Array.isArray(color)?color[1]:color,size,depth:avgDepth([a,b])+bias});
    }
    function drawShape(context, points, fill, stroke, weight) {
      context.beginPath();
      points.forEach((v,i)=>i?context.lineTo(...project(v)):context.moveTo(...project(v)));
      if(fill){context.closePath();context.fillStyle=fill;context.fill();}
      if(stroke){context.strokeStyle=stroke;context.lineWidth=weight;context.stroke();}
    }
    const octagon = (x0,x1,y0,y1,k) => [[x0+k,y0],[x1-k,y0],[x1,y0+k],[x1,y1-k],[x1-k,y1],[x0+k,y1],[x0,y1-k],[x0,y0+k]];
    function rings(a,b,m,edge="edge",casts=false) {
      const n=a.length;
      face(b,m,edge,.66);
      face([...a].reverse(),m,edge);
      for(let i=0;i<n;i++){const j=(i+1)%n;face([a[i],a[j],b[j],b[i]],m,edge);}
      if(casts) shadowPoints.push(...a,...b);
    }
    function slab(plan,z0,z1,m,tr=identity,edge="edge",casts=false) {
      rings(plan.map(([x,y])=>tr([x,y,z0])),plan.map(([x,y])=>tr([x,y,z1])),m,edge,casts);
    }
    function loft(low,high,z0,z1,m,tr=identity,edge="edge",casts=false) {
      rings(low.map(([x,y])=>tr([x,y,z0])),high.map(([x,y])=>tr([x,y,z1])),m,edge,casts);
    }
    const box=(x0,x1,y0,y1,z0,z1,m,tr=identity,edge="edge")=>
      slab([[x0,y0],[x1,y0],[x1,y1],[x0,y1]],z0,z1,m,tr,edge);
    function plate(points,m,tr=identity,edge="detail",size=.52,bias=.024) {
      face(points.map(tr),m,edge,size,bias);
    }
    function round(a,b,r,m,sides=12,edges=false,endRadius=r) {
      const axis=unit(sub(b,a));
      const u=unit(cross(Math.abs(axis[2])>.94?[0,1,0]:[0,0,1],axis)),v=cross(axis,u);
      const loop=(p,r)=>Array.from({length:sides},(_,i)=>add(p,add(mul(u,r*Math.cos(i*TAU/sides)),mul(v,r*Math.sin(i*TAU/sides)))));
      const first=loop(a,r), last=loop(b,endRadius);
      face([...first].reverse(),m,edges?"edge":null,.57);
      face(last,m,edges?"edge":null,.57);
      for(let i=0;i<sides;i++){const j=(i+1)%sides;face([first[i],first[j],last[j],last[i]],m,null);}
    }
    function piston(a,b,r=.135) {
      const shoulder=mix3(a,b,.55), collar=mix3(a,b,.58);
      round(a,shoulder,r,"inset",10,true);
      round(mix3(a,b,.47),collar,r*1.14,"armor",10,true);
      round(collar,b,r*.53,"white",10);
    }
    function ground(t) {
      ctx.fillStyle=palette.paper;ctx.fillRect(0,0,width,height);
      const flat=(x0,x1,y0,y1,fill,edge)=>drawShape(ctx,[[x0,y0,0],[x1,y0,0],[x1,y1,0],[x0,y1,0]],fill,edge,.6);
      flat(-20,21,-4.45,4.45,palette.plate,null);
      for(let i=-5;i<5;i++) {
        const x0=i*3.1;
        flat(x0,x0+3.095,-4.45,-2.14,i%2?palette.plateAlt:palette.plate,palette.grid);
        flat(x0,x0+3.095,2.14,4.45,i%2?palette.plate:palette.plateAlt,palette.grid);
        drawShape(ctx,[[x0,-2.14,0],[x0,2.14,0]],null,palette.grid,.63);
        if(i%2===0)flat(x0,x0+1.25,-3.93,-3.855,palette.seam,null);
      }
      for(const y of [-7,-5.7,5.7,7])drawShape(ctx,[[-21,y,0],[21,y,0]],null,palette.grid,.62);
      for(const y of [-4.45,-2.14,2.14,4.45])drawShape(ctx,[[-21,y,0],[21,y,0]],null,palette.seam,.7);
      for(const x of [-4.7,4.7])for(const y of [-3.61,3.61]){
        const sx=Math.sign(x),sy=Math.sign(y);
        flat(Math.min(x,x-sx*.71),Math.max(x,x-sx*.71),y-.027,y+.027,palette.mark,null);
        flat(x-.028,x+.028,Math.min(y,y-sy*.56),Math.max(y,y-sy*.56),palette.mark,null);
      }
      for(const x of [-11.4,8.05])for(const y of [3.95,-3.95]){
        flat(x-.33,x+.33,y-.15,y+.15,palette.seam,null);
        for(let j=0;j<4;j++)drawShape(ctx,[[x-.23+j*.15,y-.086,0],[x-.23+j*.15,y+.086,0]],null,palette.joint,.83);
        flat(x+.26,x+.32,y-.086,y+.086,palette.mark,null);
      }
      if(t>1.78&&t<2.32){
        const a=smooth(t,1.78,1.93)*(1-smooth(t,2.1,2.32));
        for(let n=0;n<12;n++){
          const x=-3.3+6.6*rand(n+12),y=(n%2?1:-1)*(2.95+rand(n+63)*.7),v=project([x,y,0]);
          ctx.fillStyle=palette.smoke;ctx.globalAlpha=a*.33;ctx.fillRect(v[0],v[1],1.3,1.3);ctx.globalAlpha=1;
        }
      }
    }
    function silhouette(points) {
      const projected=points.map(p=>project([p[0]-light[0]/light[2]*p[2],p[1]-light[1]/light[2]*p[2],0]));
      projected.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
      const turn=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
      const chain=points=>{const out=[];for(const p of points){while(out.length>=2&&turn(out.at(-2),out.at(-1),p)<=0)out.pop();out.push(p);}return out.slice(0,-1);};
      return chain(projected).concat(chain([...projected].reverse()));
    }
    function drawShadow(chassisX, planted) {
      ctx.save();
      if(shadow&&shadowPoints.length){
        shadow.clearRect(0,0,width,height);
        shadow.fillStyle=palette.contact;
        for(const mesh of [shadowPoints,...tubeShadows]){
          const polygon=silhouette(mesh);
          shadow.beginPath();polygon.forEach(([x,y],i)=>i?shadow.lineTo(x,y):shadow.moveTo(x,y));
          shadow.closePath();shadow.fill();
        }
        ctx.globalAlpha=dark?.46:.24;
        ctx.filter="blur(1.7px)";
        ctx.drawImage(shadowCanvas,0,0,width,height);
        ctx.filter="none";
      }
      ctx.globalAlpha=.23;
      for(const side of [-1,1]){
        const x=chassisX+.04, y=side*1.49;
        drawShape(ctx,[[x-3.52,y-.49,0],[x+3.52,y-.49,0],[x+3.52,y+.49,0],[x-3.52,y+.49,0]],palette.contact,null,0);
      }
      if(planted>.85){
        ctx.globalAlpha=.21;
        for(const x of [-2.42,2.14])for(const s of [-1,1]){
          const y=s*3.11, p=project([x+chassisX,y,0]);
          ctx.fillStyle=palette.contact;ctx.beginPath();ctx.ellipse(p[0],p[1],scale*.49,scale*.21,-.12,0,TAU);ctx.fill();
        }
      }
      ctx.restore();
    }
    function track(a,b,y,tr,travel,near) {
      const r=.53,z=.56, span=b-a, arc=Math.PI*r, loop=2*(span+arc), breadth=.47;
      const sample=d=>{
        d=((d%loop)+loop)%loop;
        if(d<span)return [a+d,z-r];
        if(d<span+arc){const q=(d-span)/r-Math.PI/2;return [b+r*Math.cos(q),z+r*Math.sin(q)];}
        if(d<2*span+arc)return [b-(d-span-arc),z+r];
        const q=(d-2*span-arc)/r+Math.PI/2;return [a+r*Math.cos(q),z+r*Math.sin(q)];
      };
      const n=Math.ceil(loop/.22), spacing=loop/n;
      const edge=(p,s)=>tr([p[0],y+s*breadth,p[1]]);
      const ring=Array.from({length:34},(_,i)=>sample(loop*i/34));
      const first=ring.map(p=>edge(p,1)),last=ring.map(p=>edge(p,-1));
      face([...first].reverse(),"track","edge",.6);
      face(last,"track","edge",.6);
      for(let i=0;i<n;i++){
        const d=i*spacing-travel;
        const p=sample(d),q=sample(d+spacing*.91);
        const facePoints=[edge(p,-1),edge(q,-1),edge(q,1),edge(p,1)];
        face(facePoints,i%4===0?"hub":"track","detail",.50);
        if(near){
          const [x0,z0]=p,[x1,z1]=q;
          const inward=([x,z])=>[mix(x,(a+b)/2,.035),mix(z,.56,.14)];
          const [u0,v0]=inward(p),[u1,v1]=inward(q);
          const side=y-breadth-.024;
          plate([[x0,side,z0],[x1,side,z1],[u1,side,v1],[u0,side,v0]],"track",tr,"edge",.49,.062);
        }
        const along=mix3(facePoints[0],facePoints[1],.54),out=mix3(facePoints[3],facePoints[2],.54);
        if(dot(cross(sub(facePoints[1],facePoints[0]),sub(facePoints[2],facePoints[0])),eye)>.002){
          line(mix3(along,out,.11),mix3(along,out,.89),"detail",.62,.023);
        }
      }
      if(near){
        const outside=y-breadth-.013;
        for(const [x,radius] of [[a,.389],[mix(a,b,.33),.31],[mix(a,b,.67),.31],[b,.393]]){
          const at=(s,radius,angle)=>tr([x+radius*Math.cos(angle),outside-s,z+radius*Math.sin(angle)]);
          round(at(0,0,0),at(.044,0,0),radius,"hub",20,true);
          round(at(.044,0,0),at(.068,0,0),radius*.69,"inset",16,true);
          round(at(.069,0,0),at(.091,0,0),radius*.29,"white",12,true);
          for(let j=0;j<6;j++){
            const angle=TAU*j/6+travel/r;
            round(at(.073,radius*.48,angle),at(.085,radius*.48,angle),.035,"steel",6);
          }
        }
      }
      const plan=octagon(a-.36,b+.36,y-breadth-.09,y+breadth+.09,.19);
      const upper=octagon(a-.29,b+.29,y-breadth-.052,y+breadth+.052,.18);
      loft(plan,upper,1.035,1.39,"armor",tr,"edge",true);
      slab(octagon(a-.17,b+.17,y-breadth*.74,y+breadth*.74,.13),1.39,1.48,"hull",tr);
      for(let i=0;i<4;i++){
        const x=mix(a,b,(i+.5)/4), outer=y+(near?-1:1)*(breadth+.07);
        if(near) {
          const panel=[[x-.21,outer,1.15],[x+.21,outer,1.15],[x+.18,outer+.026,1.32],[x-.16,outer+.026,1.32]];
          plate(panel,"hull",tr,"detail",.53,.145);
          line(tr([x-.15,outer-.021,1.188]),tr([x+.14,outer-.021,1.188]),"bright",.49,.14);
        }
      }
    }
    function state(t) {
      const approach=smooth(t,0,1.46),departure=smooth(t,5.53,6.5);
      const swing=smooth(t,1.46,1.94)*(1-smooth(t,5.03,5.52));
      const plant=smooth(t,1.94,2.23)*(1-smooth(t,4.91,5.18));
      const lift=smooth(t,2.23,2.78)*(1-smooth(t,4.72,4.91));
      const extension=settle(t,2.82,3.40)*(1-settle(t,4.58,4.98));
      const age=t-fire;
      const recoil=age<0?0:age<.089?smooth(age,0,.089):1-smooth(age,.089,.51);
      return {x:-4.8+4.8*approach+3.16*departure,travel:4.8*approach+3.16*departure,plant,swing,lift,extension,recoil};
    }
    function brace(x,side,chassisX,pose,tr) {
      const a=tr([x,side*1.48,1.24]);
      const y=side*(1.95+pose.swing*1.16);
      const b=[chassisX+x+side*.11,y,1.18-1.104*pose.plant];
      const c=[chassisX+x-.17,side*mix(1.63,2.36,pose.swing),1.12-.25*pose.plant];
      const angle=Math.atan2(b[1]-a[1],b[0]-a[0]);
      const move=([u,v,w])=>[b[0]+u*Math.cos(angle)-v*Math.sin(angle),b[1]+u*Math.sin(angle)+v*Math.cos(angle),b[2]+w];
      piston(a,c,.155);piston(c,add(b,[0,0,.12]),.15);
      round(add(c,[-.17,0,0]),add(c,[.17,0,0]),.155,"armor",12,true);
      const collar=tr([x,side*1.68,1.16]);
      round(add(collar,[-.18,0,0]),add(collar,[.18,0,0]),.19,"steel",12,true);
      slab(octagon(-.49,.49,-.38,.38,.14),-.076,.10,"armor",move,"edge",true);
      slab(octagon(-.36,.37,-.29,.29,.12),.10,.17,"inset",move);
      for(const s of [-1,1])box(-.32,.32,s*.22-.022,s*.22+.022,.172,.208,"brass",move);
      round(add(b,[0,0,.11]),add(b,[0,0,.31]),.146,"white",10);
    }
    const sleeveEnd=1.89, muzzleRest=2.28;
    const tubeCircle=Array.from({length:24},(_,i)=>[Math.cos(i*TAU/24),Math.sin(i*TAU/24)]);
    function turretFrame(pose,tr) {
      const theta=.19-.13*(1-pose.lift),pitch=mix(-.045,.14,pose.lift);
      const ca=Math.cos(theta),sa=Math.sin(theta),cp=Math.cos(pitch),sp=Math.sin(pitch);
      const origin=tr([.29,.00,2.19+.44*pose.lift]);
      const yaw=([x,y,z])=>add(origin,[x*ca-y*sa,x*sa+y*ca,z]);
      const tilt=([x,y,z])=>yaw([.68+x*cp-z*sp,y,.34+x*sp+z*cp]);
      const tip=muzzleRest+1.40*pose.extension-.29*pose.recoil;
      const bore=([x,y,z])=>tilt([x,y,z+.13]);
      return {yaw,tilt,bore,tip,muzzle:[bore([tip,0,0]),[ca*cp,sa*cp,sp]]};
    }
    function tubeSurface(bore, profile) {
      const loops=profile.map(([x,r])=>tubeCircle.map(([y,z])=>bore([x,y*r,z*r])));
      for(let i=1;i<loops.length;i++){
        const previous=loops[i-1], current=loops[i];
        const [x,r,material,rim]=profile[i];
        const flat=x===profile[i-1][0];
        for(let j=0;j<tubeCircle.length;j++){
          const k=(j+1)%tubeCircle.length;
          face([previous[j],previous[k],current[k],current[j]],material,null,.5,flat?.012:0);
        }
        if(rim && r>0)for(let j=0;j<current.length;j++){
          line(current[j],current[(j+1)%current.length],rim,.62,.019);
        }
      }
      tubeShadows.push(loops.flat());
    }
    function turret(pose,tr) {
      const {yaw,tilt,bore,tip,muzzle}=turretFrame(pose,tr);
      round(yaw([-.28,0,-.52]),yaw([-.28,0,-.08]),1.06,"inset",22,true);
      round(yaw([-.28,0,-.11]),yaw([-.28,0,.012]),1.13,"armor",24,true);
      const base=octagon(-1.68,1.45,-1.23,1.23,.46), crown=octagon(-1.50,1.17,-1.04,1.04,.36);
      loft(base,crown,.0,.77,"hull",yaw,"edge",true);
      slab(octagon(-1.42,.97,-.94,.94,.33),.766,.88,"armor",yaw);
      slab(octagon(-1.59,-.34,-.88,.88,.18),.13,.83,"inset",yaw);
      for(const side of [-1,1]){
        const a=side*1.053;
        box(-1.38,-.67,Math.min(a,a+side*.1),Math.max(a,a+side*.1),.29,.57,"steel",yaw);
        for(const x of [-1.22,-1.04,-.87])line(yaw([x,a+side*.11,.36]),yaw([x,a+side*.11,.52]),"detail",.66,.08);
      }
      const cockpitLow=octagon(-1.29,-.20,-.77,.16,.17),cockpitHigh=octagon(-1.22,-.37,-.65,.06,.12);
      loft(cockpitLow,cockpitHigh,.84,1.13,"steel",yaw,"edge",true);
      plate([[-1.245,-.766,.865],[-.335,-.766,.865],[-.48,-.658,1.091],[-1.162,-.658,1.091]],"glass",yaw,"edge",.59,.07);
      line(yaw([-.93,-.768,.88]),yaw([-.93,-.661,1.08]),"white",.65,.08);
      plate([[-1.1,.19,.885],[-.42,.19,.885],[-.42,.76,.885],[-1.1,.76,.885]],"inset",yaw,"detail",.58);
      for(let n=0;n<5;n++)line(yaw([-1.01+n*.12,.25,.899]),yaw([-1.01+n*.12,.7,.899]),"steel",.46,.036);
      round(yaw([-1.33,.68,.889]),yaw([-1.33,.68,1.03]),.16,"inset",12,true);
      round(yaw([-1.33,.68,1.03]),yaw([-1.45,.73,1.67]),.018,"steel",6);
      slab(octagon(-.65,1.25,-.72,.72,.24),-.31,.31,"armor",tilt,"edge",true);
      for(const side of [-1,1]){
        const y=side*.51;
        round(tilt([-.05,y,0]),tilt([1.30,y,0]),.160,"steel",12,true);
        round(tilt([1.27,y,0]),tilt([1.49,y,0]),.188,"armor",10,true);
        round(tilt([1.49,y,0]),tilt([1.497,y,0]),.107,"inset",12);
      }
      // Both profiles use the cradle's axis. The first mesh ends at the
      // guide ring, and the second only draws the tube exposed past it.
      tubeSurface(bore,[[.27,.374],[.46,.392,"hull"],[1.58,.385,"armor"],
        [1.68,.409,"steel"],[1.83,.409,"steel"],[sleeveEnd,.348,"white","edge"],
        [sleeveEnd,.268,"sleeveShade","detail"],[1.85,.252,"bore"]]);
      const shoulder=tip-.23;
      tubeSurface(bore,[[sleeveEnd,.249],[sleeveEnd+.085,.249,"sleeveShade"],
        [Math.max(shoulder-.034,sleeveEnd+.095),.249,"tube"],
        [shoulder,.287,"steel"],[tip-.072,.287,"armor"],
        [tip,.259,"steel","edge"],[tip,.156,"sleeveShade","detail"],
        [tip-.082,.14,"bore"],[tip-.084,0,"bore"]]);
      return muzzle;
    }
    const chassisFrame = pose => ([x,y,z])=>[x+pose.x,y,z-.044*pose.plant-(.045+x*.014)*pose.recoil];
    function tank(t) {
      const pose=state(t);
      const groundFrame=([x,y,z])=>[x+pose.x,y,z];
      const tr=chassisFrame(pose);
      const low=octagon(-3.39,3.59,-1.53,1.53,.43),mid=octagon(-3.49,3.54,-1.73,1.73,.54),high=octagon(-3.17,3.15,-1.55,1.55,.55);
      loft(low,mid,.52,1.22,"inset",tr,"edge",true);
      loft(mid,high,1.22,1.91,"hull",tr,"edge",true);
      slab(octagon(-3.02,2.96,-1.46,1.46,.49),1.91,2.06,"armor",tr,null);
      for(const side of [-1,1]){
        const y=side*1.04;
        slab(octagon(-2.87,-1.36,y-.31,y+.31,.16),2.055,2.105,"steel",tr,"detail");
        slab(octagon(-2.75,-1.49,y-.23,y+.23,.113),2.105,2.132,"inset",tr,"detail");
        for(let j=0;j<7;j++)line(tr([-2.66+j*.155,y-.15,2.135]),tr([-2.66+j*.155,y+.15,2.135]),"bright",.63,.045);
        for(const x of [-2.68,-1.72])round(tr([x,y-.251,2.108]),tr([x,y-.251,2.14]),.039,"white",8);
      }
      for(const side of [-1,1]){
        if(side<0)for(const edge of [1,2])line(tr([-2.81,-1.69,1.34+.16*edge]),tr([2.76,-1.69,1.34+.16*edge]),"detail",.57,.14);
        track(-2.95,-.70,side*1.47,groundFrame,pose.travel,side<0);
        track(.73,2.93,side*1.47,groundFrame,pose.travel,side<0);
        box(-.37,.39,side*1.25-.3,side*1.25+.3,.86,1.42,"inset",tr);
        brace(-2.42,side,pose.x,pose,tr);
        brace(2.14,side,pose.x,pose,tr);
        const sideY=side*.97;
        const plan=octagon(1.5,2.75,sideY-.32,sideY+.32,.105);
        slab(plan,2.045,2.12,"steel",tr,"detail");
        slab(octagon(1.66,2.53,sideY-.23,sideY+.23,.08),2.12,2.15,"inset",tr,"detail");
        for(const x of [1.73,2.44])for(const y of [sideY-.16,sideY+.16])round(tr([x,y,2.151]),tr([x,y,2.18]),.043,"white",8);
        plate([[3.57,side*.88-.20,.84],[3.57,side*.88+.20,.84],[3.58,side*.88+.20,1.04],[3.58,side*.88-.20,1.04]],"inset",tr,"edge",.6,.045);
        const lamp=tr([3.602,side*.88,1.012]);effects.push(lamp);
      }
      plate([[3.5,-.659,1.113],[3.5,.659,1.113],[3.21,.584,1.77],[3.21,-.584,1.77]],"armor",tr,"detail",.67,.07);
      for(const y of [-.35,0,.35])line(tr([3.518,y,1.12]),tr([3.24,y,1.71]),"detail",.66,.11);
      return {pose,muzzle:turret(pose,tr)};
    }
    const shot=state(fire);
    const [flashOrigin,flashAxis]=turretFrame(shot,chassisFrame(shot)).muzzle;
    function flashAndSparks(t,muzzle) {
      const age=t-fire;
      if(age<0||age>1.42)return;
      const [p,direction]=muzzle;
      const dp=project(add(p,direction)),sp=project(p),a=Math.atan2(dp[1]-sp[1],dp[0]-sp[0]);
      if(age<.155){
        const f=clamp(age/.155),s=scale*(.86+.25*f);
        ctx.save();ctx.translate(...sp);ctx.rotate(a);ctx.globalAlpha=(1-f)**.66;
        for(const [color,factor] of [[palette.workLine,1],[palette.lamp,.70],[palette.glare,.38]]){
          ctx.beginPath();
          [[-.15,0],[.19,-.18],[.48,-.42],[.46,-.16],[1.68,-.08],[.72,.12],[.75,.28],[.28,.13]]
            .forEach(([x,y],i)=>i?ctx.lineTo(x*s*factor,y*s*factor):ctx.moveTo(x*s*factor,y*s*factor));
          ctx.closePath();ctx.fillStyle=color;ctx.fill();
        }
        ctx.restore();
      }
      for(let i=0;i<17;i++){
        const dt=age-.005*i;
        if(dt<=0||dt>.51)continue;
        const spread=(rand(i+217)-.5)*2.1,z=(rand(i+431)-.35)*2.2;
        const at=q=>add(flashOrigin,add(mul(flashAxis,(3.4+4.5*rand(i+90))*q),[spread*q,spread*q*.7,z*q-1.2*q*q]));
        ctx.globalAlpha=(1-dt/.51)**1.2;
        drawShape(ctx,[at(Math.max(0,dt-.028)),at(dt)],null,i%4===0?palette.glare:palette.workLine,.85);
      }
      ctx.globalAlpha=1;
    }
    function puffs(t,p,direction) {
      const age=t-fire;
      if(age<=.03||age>1.45)return;
      for(let i=0;i<11;i++){
        const dt=age-i*.015;
        if(dt<=0||dt>=1.32)continue;
        const pos=add(p,add(mul(direction,1.55*dt+.13*i),[(rand(i+80)-.4)*dt,(rand(i+96)-.17)*dt,.6*dt+rand(i+66)*.37]));
        const xy=project(pos),r=scale*(.075+.42*dt+rand(i+51)*.12);
        const fog=ctx.createRadialGradient(xy[0],xy[1],0,xy[0],xy[1],r);
        fog.addColorStop(0,palette.smoke);fog.addColorStop(1,"transparent");
        ctx.globalAlpha=.19*(1-dt/1.32)**1.7;ctx.fillStyle=fog;ctx.fillRect(xy[0]-r,xy[1]-r,r*2,r*2);
      }
      ctx.globalAlpha=1;
    }
    function paint(time) {
      originX=width*.49;
      originY=height*.64;
      scale=Math.min(width/17.3,height/8.5);
      ground(time);
      faces.length=0;effects.length=0;shadowPoints.length=0;tubeShadows.length=0;
      const obj=tank(time);
      drawShadow(obj.pose.x,obj.pose.plant);
      faces.sort((a,b)=>a.depth-b.depth);
      for(const f of faces)drawShape(ctx,f.points,f.fill,f.stroke,f.size);
      for(const fx of effects){const p=project(fx);ctx.fillStyle=palette.lamp;ctx.beginPath();ctx.ellipse(p[0],p[1],Math.max(.7,scale*.039),Math.max(.7,scale*.029),0,0,TAU);ctx.fill();}
      flashAndSparks(time,obj.muzzle);
      puffs(time,flashOrigin,flashAxis);
    }

    return (_style, { time, width: canvasWidth, height: canvasHeight, dpr, ink, surface, reducedMotion }) => {
      if (!(canvasWidth > 0) || !(canvasHeight > 0)) return;
      width = canvasWidth; height = canvasHeight;
      const key = ink + "|" + surface;
      if (key !== paletteKey) {
        const { ink: accent, paper, tone } = toneMaker(ink, surface);
        const luminance = [.2126, .7152, .0722];
        dark = dot(paper, luminance) < 115;
        palette = { ...palettes[dark ? "dark" : "light"], paper: surface, grid: tone(.10) };
        if (accent.every(value => value === accent[0]) && paper.every(value => value === paper[0])) {
          const gray = color => {
            // Keep the hex format used by shade() when it interpolates the ramps.
            const channel = Math.round(dot(rgb(color), luminance)).toString(16).padStart(2, "0");
            return `#${channel.repeat(3)}`;
          };
          for (const [name, value] of Object.entries(palette)) palette[name] = Array.isArray(value) ? value.map(gray) : gray(value);
        }
        paletteKey = key;
        toneCache.clear();
      }
      const pixelsWide = Math.round(width * dpr), pixelsHigh = Math.round(height * dpr);
      if (shadow && (shadowCanvas.width !== pixelsWide || shadowCanvas.height !== pixelsHigh)) {
        shadowCanvas.width = pixelsWide; shadowCanvas.height = pixelsHigh;
      }
      ctx.save();
      ctx.setTransform(pixelsWide / width, 0, 0, pixelsHigh / height, 0, 0);
      shadow?.setTransform(pixelsWide / width, 0, 0, pixelsHigh / height, 0, 0);
      ctx.lineJoin = "round"; ctx.lineCap = "round";
      paint(reducedMotion ? 3.42 : Math.max(0, time) % duration);
      ctx.restore();
    };
  };
})();
