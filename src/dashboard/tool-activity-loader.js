(() => {
  "use strict";
  globalThis.ccdxToolLoader = ctx => {
    const { mix, clamp, rgb: color, toneMaker, vec: { add, sub, scale: mul, dot, cross, unit } } = globalThis.ccdxToolGfx;
    const period=12.6, tau=2*Math.PI;
    const truckX=.45, truckY=3.0, spacing=10.4, wheelRadius=.63;
    const clip=(x,l=0,h=1)=>clamp(x,l,h);
    const smooth=t=>{t=clip(t);return t*t*(3-2*t);};
    const at=(t,a,b)=>smooth((t-a)/(b-a));
    const blend=(a,b,t)=>a.map((x,i)=>mix(x,b[i],t));
    const rand=(n)=>{const x=Math.sin(n*127.1+31.7)*43758.5453;return x-Math.floor(x);};
    const frame=(x,y,z,angle)=>{
      const c=Math.cos(angle),s=Math.sin(angle);
      return ([a,b,h])=>[x+a*c-b*s,y+a*s+b*c,z+h];
    };
    const identity=p=>p;
    const tilt=(p,a)=>[p[0]*Math.cos(a)-p[2]*Math.sin(a),p[1],p[0]*Math.sin(a)+p[2]*Math.cos(a)];
    const camera=[.46,-.888,.60], azimuth=[.888,.46,0], groundDepth=[.46,-.888,0];
    const view=unit(camera), light=[-.36,-.38,.83];
    const rows=[];
    const shadowCanvas=document.createElement("canvas");
    const shadow=shadowCanvas.getContext("2d");
    let palette, paletteKey, wide, high, scale, ox, oy, density, shadowInk, shadowOpacity;

    const palettes={
      light:{paper:"#ffffff",fine:"#d9e3ed",lane:"#e8eef5",line:"#adbed0",edge:"#395165",shade:"#dce6ef",steel:"#abbecd",white:"#d5e0e9",
        blue:"#87a6bd",window:"#4a667d",glass:"#7998ad",black:"#273a49",tread:"#344755",coal:"#253745",coalLight:"#546573",deep:"#172b3b",
        work:"#c1a669",workLight:"#deca8e",mark:"#a48645",lamp:"#f5e8ae",red:"#a85b55",shadow:"rgba(45,68,88,.13)"},
      dark:{paper:"#0f2236",fine:"#203043",lane:"#1a2839",line:"#465c72",edge:"#a0b6ca",shade:"#2b4052",steel:"#627d94",white:"#95aabc",
        blue:"#547d9c",window:"#23394e",glass:"#4c6a83",black:"#111b26",tread:"#273b4d",coal:"#1b2734",coalLight:"#4c6176",deep:"#0a121a",
        work:"#a78853",workLight:"#c9ae71",mark:"#a38b58",lamp:"#f5de93",red:"#bc726e",shadow:"rgba(0,0,0,.32)"},
    };
    const actorTone={steel:["shade","steel","white"],white:["steel","white","white"],blue:["window","blue","steel"],work:["mark","work","workLight"],
      coal:["deep","coal","coalLight"],black:["deep","black","tread"],window:["deep","window","glass"]};
    function project(p){return [ox+dot(p,azimuth)*scale,oy+(dot(p,groundDepth)*.52-p[2]*.854)*scale];}
    function queue(points,fill,edge="edge",width=.78,bias=0,flat=false) {
      let paint=fill;
      if(fill && points.length>=3&&!flat){
        const normal=cross(sub(points[1],points[0]),sub(points[2],points[0]));
        if(dot(normal,view)<-.000001)return;
        const illumination=dot(unit(normal),light);
        if(actorTone[fill])paint=actorTone[fill][illumination>.65?2:illumination<.06?0:1];
      }
      rows.push({points,fill:paint,edge,width,depth:points.reduce((sum,p)=>sum+dot(p,view),0)/points.length+bias});
    }
    const line=(a,b,color="edge",width=.72,bias=.035)=>queue([a,b],null,color,width,bias);
    function renderShape(points,fill,edge,width){
      ctx.beginPath();
      points.forEach((v,i)=>{const p=project(v);if(i)ctx.lineTo(...p);else ctx.moveTo(...p);});
      if(fill){ctx.closePath();ctx.fillStyle=palette[fill];ctx.fill();}
      if(edge){ctx.strokeStyle=palette[edge];ctx.lineWidth=width;ctx.stroke();}
    }
    function box(x0,x1,y0,y1,z0,z1,material,tr=identity,outline="edge") {
      const p=[[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]].map(tr);
      for(const f of [[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7],[3,2,1,0]])
        queue(f.map(i=>p[i]),material,outline,.68);
    }
    function panel(vertices,material,tr=identity,edge="edge",bias=.028) {
      queue(vertices.map(tr),material,edge,.66,bias,true);
    }
    function profile(points,y0,y1,material,tr) {
      const a=points.map(([x,z])=>tr([x,y0,z])), b=points.map(([x,z])=>tr([x,y1,z]));
      queue(a,material);queue([...b].reverse(),material);
      for(let i=0;i<a.length;i++){const j=(i+1)%a.length;queue([a[j],a[i],b[i],b[j]],material);}
    }
    function rod(a,b,r,material,sides=8) {
      const axis=unit(sub(b,a)), v=unit(cross(axis,Math.abs(axis[2])>.92?[1,0,0]:[0,0,1]));
      const u=cross(v,axis), ring=p=>Array.from({length:sides},(_,i)=>add(p,add(mul(u,r*Math.cos(i*tau/sides)),mul(v,r*Math.sin(i*tau/sides)))));
      const left=ring(a),right=ring(b);
      for(let i=0;i<sides;i++){const j=(i+1)%sides;queue([left[i],left[j],right[j],right[i]],material,null);}
      queue([...left].reverse(),material,null);queue(right,material,null);
    }
    function cylinder(a,b,tr) {
      const shoulder=blend(a,b,.58);
      rod(tr(a),tr(shoulder),.13,"work");
      rod(tr(shoulder),tr(b),.071,"white");
      for(const end of [a,b])rod(tr(add(end,[0,-.17,0])),tr(add(end,[0,.17,0])),.115,"steel",10);
    }
    function tire(x,y,r,width,angle,tr,heavy=false) {
      const n=heavy?22:18, sections=[[-.5,.87],[-.34,.99],[.34,.99],[.5,.87]];
      const ring=(side,radius)=>Array.from({length:n},(_,i)=>{
        const a=i*tau/n+angle;
        return tr([x+radius*Math.cos(a),y+side,r+radius*Math.sin(a)]);
      });
      const rings=sections.map(([w,s])=>ring(w*width,r*s));
      for(let k=1;k<rings.length;k++)for(let i=0;i<n;i++){
        const j=(i+1)%n, p=[rings[k-1][i],rings[k][i],rings[k][j],rings[k-1][j]];
        queue(p,k===2&&i%2?"tread":"black",null);
        if(k===2&&dot(cross(sub(p[1],p[0]),sub(p[2],p[0])),view)>.02)
          line(blend(p[0],p[3],.24),blend(p[1],p[2],.70),"deep",heavy?1.05:.75,.035);
      }
      for(const s of [-1,1]){
        for(const [j,rat,mat] of [[0,.87,"black"],[1,.49,"steel"],[2,.33,"tread"],[3,.16,"white"]]){
          const face=ring(s*(width/2+.011*j),r*rat);
          queue(s<0?face:[...face].reverse(),mat,j===1?"edge":null,.7,.035*j);
        }
        if(dot(sub(tr([x,y+s,r]),tr([x,y,r])),view)<0)continue;
        for(let j=0;j<7;j++){
          const a=j*tau/7+angle, pos=tr([x+r*.259*Math.cos(a),y+s*(width/2+.041),r+r*.259*Math.sin(a)]);
          queue([[pos[0]-.042,pos[1],pos[2]],[pos[0],pos[1],pos[2]-.042],[pos[0]+.042,pos[1],pos[2]],[pos[0],pos[1],pos[2]+.042]],
            "white",null,.4,.18,true);
        }
      }
    }
    function rock(x,y,z,rx,ry,h,seed,tr=identity,mat="coal") {
      const n=5,base=[],ridge=[];
      for(let i=0;i<n;i++){
        const a=tau*i/n+rand(seed)*2,k=.75+rand(seed+2*i+6)*.33;
        base.push(tr([x+rx*k*Math.cos(a),y+ry*k*Math.sin(a),z]));
        ridge.push(tr([x+rx*k*.54*Math.cos(a)+rx*.1,y+ry*k*.57*Math.sin(a)-ry*.06,z+h*(.68+rand(seed+i+42)*.27)]));
      }
      const tip=tr([x+rx*.21,y-ry*.05,z+h]);
      for(let i=0;i<n;i++){const j=(i+1)%n;queue([base[i],base[j],ridge[j],ridge[i]],mat,null);queue([ridge[i],ridge[j],tip],mat,null);}
    }
    const rocks=Array.from({length:96},(_,i)=>{
      const a=tau*rand(i+630),r=Math.sqrt(rand(i+481)),x=-8.9+4.0*r*Math.cos(a),y=-4.15+2.55*r*Math.sin(a);
      const height=2.7*Math.pow(1-r,.82),size=.14+rand(i+288)*.26;
      return [x,y,height,size,size*(.7+rand(i+711)*.5),size*(.6+rand(i+759)),i+1220];
    });
    function pile(cut) {
      const outer=[],middle=[],ridge=[];
      for(let i=0;i<32;i++){
        const angle=i*tau/32,k=.86+.25*rand(i+801),x=Math.cos(angle),y=Math.sin(angle);
        const toeCut=cut*Math.max(0,x)**8*Math.max(0,1-Math.abs(y)*1.8);
        outer.push([-8.9+4.1*x*k-.52*toeCut,-4.15+2.55*y*k,.035]);
        middle.push([-9.10+2.8*x*k-.3*toeCut,-4.19+1.79*y*k,.86+rand(900+i)*.37-.32*toeCut]);
        ridge.push([-9.3+1.25*x*k,-4.24+.73*y*k,1.9+rand(920+i)*.55]);
      }
      const summit=[-9.63,-4.24,2.77];
      for(let i=0;i<32;i++){
        const j=(i+1)%32;
        queue([outer[i],outer[j],middle[j]],"coal",null);queue([outer[i],middle[j],middle[i]],"coal",null);
        queue([middle[i],middle[j],ridge[j]],"coal",null);queue([middle[i],ridge[j],ridge[i]],"coal",null);
        queue([ridge[i],ridge[j],summit],"coal",null);
      }
      for(const [x,y,z,rx,ry,h,seed] of rocks){
        if(cut>.15&&x>-5.55&&Math.abs(y+4.15)<1.07)continue;
        rock(x,y,z-.065,rx,ry,h,seed);
      }
      for(let i=0;i<19;i++){
        const a=tau*rand(i+710),r=1+rand(i+810)*.12;
        rock(-8.9+3.95*r*Math.cos(a),-4.15+2.40*r*Math.sin(a),.04,.10+rand(i+120)*.15,.12,.085+rand(i+511)*.14,i+318);
      }
    }
    function truck(x,y,load,number){
      const ground=frame(x,y,0,0), tr=frame(x,y,-.040*load,0), roll=-x/wheelRadius;
      panel([[-3.4,-1.47,.012],[4.4,-1.47,.012],[4.4,1.49,.012],[-3.4,1.49,.012]],"shadow",ground,null,-.12);
      box(-3.30,4.23,-.76,.76,.66,1.14,"black",tr);
      for(const [axle,yPos] of [[-2.26,1.03],[-.90,1.03],[3.16,1.04]])
        for(const s of [-1,1])tire(axle,s*yPos,wheelRadius,axle>0?.43:.66,roll,ground);
      box(-2.87,-.25,-.97,.97,1.05,1.32,"steel",tr);
      box(.08,1.58,-1.17,-.87,.77,1.03,"steel",tr);
      box(.08,1.58,.87,1.17,.77,1.03,"steel",tr);
      profile([[1.90,1.06],[4.18,1.06],[4.39,1.45],[4.33,2.06],[4.02,2.89],[3.69,3.18],[2.30,3.18],[1.97,2.79]],-1.10,1.10,"blue",tr);
      profile([[2.23,3.13],[4.01,3.13],[3.72,3.27],[2.46,3.27]],-1.06,1.06,"white",tr);
      for(const s of [-1,1]){
        const y=s*1.105;
        panel([[2.33,y,2.19],[4.15,y,2.19],[3.88,y,2.93],[2.34,y,2.93]],"window",tr);
        panel([[2.78,y,2.26],[3.88,y,2.26],[3.68,y,2.80],[2.78,y,2.80]],"glass",tr,null,.045);
        line(tr([2.57,y,2.22]),tr([2.57,y,2.9]),"edge",1);
        line(tr([2.21,y,1.81]),tr([3.52,y,1.81]),"shade",.7);
        box(2.24,2.55,s<0?-1.27:1.04,s<0?-1.04:1.27,1.06,1.14,"steel",tr);
        rod(tr([3.86,s*1.06,2.60]),tr([3.97,s*1.33,2.57]),.035,"black");
        box(3.92,4.02,s<0?-1.38:1.30,s<0?-1.30:1.38,2.44,2.67,"black",tr);
        const sign=tr([2.91,s*1.119,1.82]);
        rows.push({text:String(number),points:[sign],depth:dot(sign,view)+.10});
      }
      panel([[4.31,-.98,2.18],[4.31,.98,2.18],[4.04,.98,2.90],[4.04,-.98,2.90]],"window",tr);
      panel([[4.28,-.87,2.29],[4.28,.88,2.29],[4.10,.88,2.78],[4.10,-.87,2.78]],"glass",tr,null,.035);
      box(4.29,4.43,-1.05,1.05,1.13,1.32,"steel",tr);
      panel([[4.40,-.66,1.48],[4.40,.66,1.48],[4.31,.66,1.88],[4.31,-.66,1.88]],"black",tr);
      for(let i=0;i<4;i++)line(tr([4.415-i*.023,-.63,1.52+i*.085]),tr([4.415-i*.023,.63,1.52+i*.085]),"steel",.74,.05);
      for(const s of [-1,1])box(4.32,4.42,s<0?-.99:.65,s<0?-.65:.99,1.41,1.56,"lamp",tr);
      box(-3.14,1.83,-1.16,1.16,1.38,1.48,"black",tr);
      // Rear and side walls have an inward bevel at the floor and a thicker rim.
      for(const s of [-1,1]){
        const near=s*1.02,outer=s*1.24,ys0=Math.min(near,outer),ys1=Math.max(near,outer);
        profile([[-3.16,1.39],[1.82,1.39],[2.03,2.56],[-3.38,2.56]],ys0,ys1,"steel",tr);
        box(-3.39,2.02,ys0-.028,ys1+.028,2.51,2.65,"white",tr);
        for(let i=0;i<6;i++)box(-3.18+i*.81,-3.11+i*.81,ys0-.018,ys1+.018,1.58,2.47,"shade",tr);
        line(tr([-3.32,outer+s*.032,2.39]),tr([1.94,outer+s*.032,2.39]),"white",1.14);
      }
      box(-3.31,-3.12,-1.23,1.23,1.48,2.52,"steel",tr);
      box(1.82,2.00,-1.23,1.23,1.46,2.57,"steel",tr);
      box(-3.33,-3.10,-1.23,1.23,2.52,2.65,"white",tr);
      for(const s of [-1,1])box(-3.36,-3.26,s<0?-1.12:.84,s<0?-.84:1.12,1.32,1.48,"red",tr);
      if(load>0){
        const height=load*.84;
        rock(-.82,0,1.48,2.03,.99,height,90,tr);
        const count=Math.floor(38*load);
        for(let i=0;i<count;i++){
          const a=rand(i+17)*tau,r=Math.sqrt(rand(196+i));
          rock(-.82+1.89*r*Math.cos(a),.88*r*Math.sin(a),1.48+height*.65*(1-r),
            .10+rand(i+263)*.18,.13+rand(i+13)*.11,.07+rand(i+77)*.115,i+702,tr);
        }
      }
    }

    const scoop=[[-.40,-4.18],[-.88,-4.18],[-1.40,-4.18],[-1.94,-4.18]];
    const back=[scoop[3],[-.78,-4.18],[1.20,-5.56],[2.66,-5.37]];
    const approach=[back[3],[1.18,-5.57],[.45,-2.61],[.45,-.66]];
    const retreat=[approach[3],[.45,-2.80],[-.01,-5.82],[2.80,-6.12]];
    const turnHome=[retreat[3],[1.13,-5.93],[.91,-4.18],scoop[0]];
    function cubic(points,t){
      const u=1-t;
      return points[0].map((v,i)=>u*u*u*v+3*u*u*t*points[1][i]+3*u*t*t*points[2][i]+t*t*t*points[3][i]);
    }
    function pathTable(points){
      const lengths=[0];let prev=points[0];
      for(let i=1;i<=64;i++){const p=cubic(points,i/64);lengths.push(lengths.at(-1)+Math.hypot(p[0]-prev[0],p[1]-prev[1]));prev=p;}
      return lengths;
    }
    const tracks=[scoop,back,approach,retreat,turnHome].map(p=>({p,lengths:pathTable(p)}));
    const distances=[0];
    for(const [i,track] of tracks.entries())distances.push(distances.at(-1)+track.lengths.at(-1)*(i%2?-1:1));
    function drive(index,t,reverse=false){
      const {p,lengths}=tracks[index],position=cubic(p,t);
      const tangent=v=>{
        const a=cubic(p,clip(v-.007)),b=cubic(p,clip(v+.007));
        return Math.atan2(b[1]-a[1],b[0]-a[0]);
      };
      const yaw=tangent(t)+(reverse?Math.PI:0), delta=tangent(t+.04)-tangent(t-.04);
      const angle=Math.atan2(Math.sin(delta),Math.cos(delta));
      const k=clip(Math.abs(angle)*5,0,.41)*Math.sign(angle)*(reverse?-1:1);
      const n=t*64, a=Math.floor(n), travel=mix(lengths[a],lengths[Math.min(64,a+1)],n-a)*(reverse?-1:1);
      return {x:position[0],y:position[1],yaw,joint:k*Math.sin(Math.PI*t),distance:distances[index]+travel};
    }
    function loaderAt(t){
      let pose;
      if(t<1.53)pose=drive(0,at(t,0,1.48));
      else if(t<3.96)pose=drive(1,at(t,2.13,3.96),true);
      else if(t<8.05)pose=drive(2,at(t,3.96,5.88));
      else if(t<10.42)pose=drive(3,at(t,8.05,10.42),true);
      else pose=drive(4,at(t,10.42,12.58));
      let arm=-.452, bucket=-.09, load=at(t,.46,1.55);
      arm+=.392*at(t,1.49,2.37);
      bucket+=.47*at(t,1.22,2.23);
      arm+=.86*at(t,4.75,6.17);
      bucket-=1.12*at(t,6.27,7.23);
      load*=1-at(t,6.74,7.37);
      bucket+=1.04*at(t,7.56,8.32);
      arm-=.86*at(t,8.76,9.91);
      arm-=.392*at(t,10.60,12.35);
      bucket-=.39*at(t,10.52,12.34);
      return {...pose,arm,bucket,load};
    }
    const boomPivot=[.16,0,1.94], boomLength=3.30;
    function loaderGeometry(pose) {
      const front=frame(pose.x,pose.y,0,pose.yaw+pose.joint/2),rear=frame(pose.x,pose.y,0,pose.yaw-pose.joint/2);
      const hinge=add(boomPivot,[boomLength*Math.cos(pose.arm),0,boomLength*Math.sin(pose.arm)]);
      const scoop=p=>front(add(hinge,tilt(p,pose.bucket)));
      return {front,rear,hinge,scoop};
    }
    // Wheel and fender share an axle centre and frame. The clearance
    // is radial, including at the joints between the arch segments.
    const archInner=.93, archOuter=1.01, archSegments=12, arcStart=.43;
    function fender(axle, side, centre, width, tr) {
      const arc=radius=>Array.from({length:archSegments+1},(_,i)=>{
        const angle=arcStart+(Math.PI-2*arcStart)*i/archSegments;
        return [axle+radius*Math.cos(angle),.79+radius*Math.sin(angle)];
      });
      const inboard=side*(centre-width/2-.022), outboard=side*(centre+width/2+.060);
      profile([...arc(archOuter),...arc(archInner).reverse()],Math.min(inboard,outboard),Math.max(inboard,outboard),"work",tr);
      for(const angle of [arcStart,Math.PI-arcStart]){
        const x=axle+.972*Math.cos(angle), z=.79+.972*Math.sin(angle);
        rod(tr([x,inboard,z]),tr([x,side*.737,z-.09]),.041,"steel",7);
      }
    }
    function drawArmShadow(firstFace){
      if(!shadow)return;
      const width=Math.round(wide*density),height=Math.round(high*density);
      if(shadowCanvas.width!==width||shadowCanvas.height!==height){
        shadowCanvas.width=width;shadowCanvas.height=height;
      }
      shadow.setTransform(density,0,0,density,0,0);
      shadow.clearRect(0,0,wide,high);
      shadow.fillStyle=shadowInk;
      for(let j=firstFace;j<rows.length;j++){
        const {points,fill}=rows[j];
        if(!fill||points.length<3)continue;
        shadow.beginPath();
        points.forEach(([x,y,z],i)=>{
          const p=project([x-light[0]*z/light[2],y-light[1]*z/light[2],0]);
          if(i)shadow.lineTo(...p);else shadow.moveTo(...p);
        });
        shadow.closePath();shadow.fill();
      }
      ctx.save();ctx.globalAlpha=shadowOpacity;ctx.filter=`blur(${Math.max(.7,scale*.055)}px)`;
      ctx.drawImage(shadowCanvas,0,0,wide,high);ctx.restore();
    }
    function drawLoader(pose){
      const {front,rear,hinge,scoop}=loaderGeometry(pose);
      const wheel=-pose.distance/.79;
      panel([[-3.35,-1.7,.016],[4.2,-1.7,.016],[4.2,1.7,.016],[-3.35,1.7,.016]],"shadow",frame(pose.x,pose.y,0,pose.yaw),null,-.13);
      box(-3.01,-.05,-.79,.79,.72,1.25,"black",rear);
      box(.05,1.93,-.79,.79,.68,1.22,"work",front);
      for(const side of [-1,1]){
        tire(-2.04,side*1.14,.79,.60,wheel,rear,true);
        tire(1.39,side*1.15,.79,.62,wheel,front,true);
        fender(-2.04,side,1.14,.60,rear);
        fender(1.39,side,1.15,.62,front);
        rod(rear([-.15,side*.54,.90]),front([.40,side*.64,.91]),.074,"steel");
      }
      rod(front([0,0,.61]),front([0,0,1.20]),.17,"steel",12);
      profile([[-3.15,1.22],[-2.80,1.03],[-1.70,1.11],[-1.55,1.84],[-1.77,2.34],[-2.80,2.32],[-3.19,2.00]],-.80,.80,"work",rear);
      box(-3.18,-3.02,-.75,.75,1.34,2.01,"black",rear);
      for(let j=0;j<8;j++){
        line(rear([-3.200,-.73,1.40+j*.072]),rear([-3.200,.73,1.40+j*.072]),"steel",.75);
        for(const s of [-1,1])line(rear([-2.94,s*.806,1.71+j*.058]),rear([-2.51,s*.806,1.71+j*.058]),"edge",.63);
      }
      rod(rear([-2.25,.78,2.25]),rear([-2.25,.78,2.85]),.081,"black");
      rod(rear([-2.47,-.66,2.25]),rear([-2.47,-.66,2.62]),.089,"black");
      profile([[-1.93,1.67],[-.37,1.67],[-.18,2.12],[-.34,2.87],[-.59,3.32],[-1.68,3.32],[-1.94,3.02]],-.81,.81,"blue",rear);
      box(-1.83,-.44,-.90,.90,3.29,3.45,"white",rear);
      for(const side of [-1,1]){
        const y=side*.817;
        panel([[-1.76,y,2.04],[-.43,y,2.04],[-.52,y,2.86],[-.69,y,3.20],[-1.61,y,3.20],[-1.78,y,2.91]],"window",rear);
        panel([[-1.64,y,2.54],[-.60,y,2.37],[-.67,y,2.88],[-.75,y,3.07],[-1.59,y,3.07]],"glass",rear,null,.06);
        line(rear([-1.49,y,2.09]),rear([-1.49,y,3.18]),"edge",1.1,.07);
        line(rear([-1.62,y,2.22]),rear([-.52,y,2.22]),"steel",.82,.07);
        for(let i=0;i<3;i++)box(-1.48,-.80,side<0?-1.18:.82,side<0?-.82:1.18, .64+i*.20,.72+i*.20,"steel",rear);
        rod(rear([-.82,side*1.09,.92]),rear([-.75,side*1.09,1.83]),.037,"workLight",6);
        box(-.44,-.26, side<0?-.91:.66,side<0?-.66:.91,3.15,3.29,"lamp",rear);
        box(-3.16,-3.04,side<0?-.81:.63,side<0?-.63:.81,1.60,1.76,"red",rear);
      }
      panel([[-.31,-.73,2.15],[-.31,.73,2.15],[-.55,.73,3.18],[-.55,-.73,3.18]],"window",rear);
      panel([[-.35,-.65,2.31],[-.35,.67,2.31],[-.53,.67,3.06],[-.53,-.65,3.06]],"glass",rear,null,.05);
      rod(rear([-1.28,-.17,3.45]),rear([-1.39,-.17,3.83]),.022,"black",6);
      const armStart=rows.length;
      for(const s of [-1,1]){
        const y=s*.74,base=[boomPivot[0],y,boomPivot[2]],tip=[hinge[0],y,hinge[2]],link=blend(base,tip,.61);
        const a=front(base),b=front(tip),dx=tip[0]-base[0],dz=tip[2]-base[2],n=unit([-dz,0,dx]);
        const knee=add(blend(base,tip,.38),mul(n,.17));
        profile([[base[0]+n[0]*.15,base[2]+n[2]*.15],[knee[0]+n[0]*.14,knee[2]+n[2]*.14],
          [tip[0]+n[0]*.135,tip[2]+n[2]*.135],[tip[0]-n[0]*.135,tip[2]-n[2]*.135],
          [knee[0]-n[0]*.16,knee[2]-n[2]*.16],[base[0]-n[0]*.15,base[2]-n[2]*.15]].reverse(),y-.12,y+.12,"work",front);
        cylinder([.63,s*.53,.97],[link[0],s*.53,link[2]],front);
        rod(a,b,.045,"mark");
        rod(front(add(tip,[0,-.15,0])),front(add(tip,[0,.15,0])),.16,"steel",10);
      }
      const tiltBase=add(blend(boomPivot,hinge,.42),[0,0,.14]);
      const bucketLink=add(hinge,tilt([-.32,0,.32],pose.bucket));
      cylinder(tiltBase,bucketLink,front);
      const section=[[-.48,.57],[-.64,.27],[-.59,-.20],[-.31,-.39],[.76,-.42],[1.23,-.34]];
      const low=section.map(([x,z])=>scoop([x,-1.29,z])),top=section.map(([x,z])=>scoop([x,1.29,z]));
      for(let i=0;i<low.length-1;i++){
        queue([low[i],low[i+1],top[i+1],top[i]],"black","edge",.8);
        queue([top[i],top[i+1],low[i+1],low[i]],"steel","edge",.75);
      }
      for(const s of [-1,1]){
        const side=[...section,[.98,.02],[.46,.28],[-.12,.52]];
        panel(side.map(([x,z])=>[x,s*1.29,z]),"steel",scoop,"edge",.065);
        line(scoop([-.44,s*1.306,.56]),scoop([1.18,s*1.306,-.32]),"white",1.0,.07);
      }
      box(1.08,1.29,-1.29,1.29,-.42,-.33,"steel",scoop);
      for(let i=0;i<7;i++){
        const y=-1.05+i*.35;
        profile([[1.06,-.42],[1.36,-.42],[1.41,-.38],[1.16,-.33]],y-.08,y+.08,"white",scoop);
      }
      drawArmShadow(armStart);
      if(pose.load>.014){
        rock(.13,0,-.35,.89,1.12,.72*pose.load,101,scoop);
        for(let i=0;i<Math.floor(pose.load*17);i++){
          const x=-.40+1.17*rand(i+456),y=-.91+1.82*rand(i+333),z=-.30+.54*pose.load*(1-Math.abs(y)*.6);
          rock(x,y,z,.11+rand(i+667)*.10,.13,.06+rand(i+908)*.12,i+883,scoop);
        }
      }
    }
    const grains=Array.from({length:54},(_,i)=>{
      const born=6.68+rand(i+276)*.67, {scoop}=loaderGeometry(loaderAt(born));
      const p=scoop([1.23+rand(i+213)*.16,(rand(i+163)-.5)*2.12,-.35]);
      const floor=1.53+.40*at(born,6.70,7.35), radius=.055+rand(i+11)*.14;
      const flight=(Math.sqrt(.38*.38+19.6*Math.max(0,p[2]-floor))-.38)/9.8;
      const speed=Math.min(.57+rand(i+92)*.94,(truckY+.87-p[1])/Math.max(.1,flight));
      return {i,born,p,radius,floor,flight,speed,xDrift:(rand(i+572)-.5)*.24};
    });
    function fallingCoal(t){
      for(const grain of grains){
        const {p,floor,flight,speed,xDrift,radius,i}=grain,age=t-grain.born;
        if(age<0)continue;
        const settled=age-flight, fraction=Math.min(age,flight);
        const x=p[0]+xDrift*fraction,y=p[1]+speed*fraction;
        if(settled<.14){
          const z=settled<0?p[2]-.38*age-4.9*age*age:floor+Math.max(0,.66*settled-4.9*settled*settled);
          rock(x,y,z,radius,radius*.79,radius*1.35,i+722);
        }
        if(i%4===0&&settled>=0&&settled<.37){
          const dust=[x+.14*settled,y+.22*settled,floor+.07+.65*settled];
          rows.push({points:[dust],depth:dot(dust,view),mist:.06+.45*settled,alpha:.15*(1-settled/.37)});
        }
      }
    }
    function ground(){
      ctx.fillStyle=palette.paper;ctx.fillRect(0,0,wide,high);
      const q=(x0,x1,y0,y1,color)=>renderShape([[x0,y0,0],[x1,y0,0],[x1,y1,0],[x0,y1,0]],color,null,0);
      for(let x=-23;x<=23;x+=2)renderShape([[x,-8.3,0],[x,7.5,0]],null,"fine",.68);
      for(let y=-8;y<=8;y+=2)renderShape([[-23,y,0],[23,y,0]],null,"fine",.68);
      q(-28,27,1.30,5.72,"lane");
      for(const y of [1.32,5.69])renderShape([[-28,y,.003],[27,y,.003]],null,"line",.8);
      for(let x=-24;x<24;x+=3.8)q(x,x+1.88,5.10,5.19,"line");
      q(-3.36,2.68,1.65,1.75,"mark");q(-3.36,2.68,4.43,4.52,"mark");
      for(const x of [-3.34,2.59])q(x,x+.09,1.72,4.48,"mark");
      for(const [x,y] of [[-4.02,1.48],[3.20,1.48],[-4.02,4.78],[3.20,4.78]]){
        box(x-.17,x+.17,y-.17,y+.17,0,.05,"black");
        box(x-.056,x+.056,y-.056,y+.056,.05,.79,"work");
        box(x-.058,x+.058,y-.058,y+.058,.45,.56,"white");
      }
      for(let x=-16;x<=16;x+=4){
        box(x-.055,x+.055,6.22,6.33,0,.68,"steel");
        if(x<16){line([x,6.26,.59],[x+4,6.26,.59],"line",.75);line([x,6.26,.23],[x+4,6.26,.23],"line",.68);}
      }
      for(let i=0;i<14;i++){
        const x=-3.9+i*.65, y=-5.0+1.25*rand(i+930);
        renderShape([[x,y,.01],[x+.22,y-.01,.01]],null,"line",.73);
      }
    }
    function draw(time){
      ctx.setTransform(density,0,0,density,0,0);
      ctx.lineJoin="round";ctx.lineCap="round";
      rows.length=0;
      const cycle=Math.floor(time/period),t=time%period;
      ground();
      // Each scoop deepens the same cut, up to the deepest modeled face.
      pile(.39+.56*Math.min(2,cycle+at(t,.32,1.55)));
      // Match the truck slots across cycles and introduce or remove trucks beyond the visible lane.
      const halfWidth=wide/(2*scale);
      const exit=Math.max(truckX+23.4,(halfWidth-.84-(truckY-1.6)*azimuth[1])/azimuth[0]+3.6);
      const rear=truckX-2*spacing;
      truck(mix(truckX,exit,at(t,9.48,period)),truckY,at(t,7.18,7.94),21+cycle%4);
      truck(truckX-spacing+spacing*at(t,10.35,period),truckY,0,21+(cycle+1)%4);
      truck(rear+spacing*at(t,10.61,period),truckY,0,21+(cycle+2)%4);
      if(t>10.9){
        const entry=Math.min(rear-spacing,(-halfWidth-.84-(truckY+1.6)*azimuth[1])/azimuth[0]-4.6);
        truck(mix(entry,rear,at(t,10.9,period)),truckY,0,21+(cycle+3)%4);
      }
      const pose=loaderAt(t);
      pose.distance+=cycle*distances.at(-1);
      drawLoader(pose);
      fallingCoal(t);
      rows.sort((a,b)=>a.depth-b.depth);
      for(const row of rows){
        if(row.mist){
          const [x,y]=project(row.points[0]);ctx.save();ctx.globalAlpha=row.alpha;ctx.fillStyle=palette.coalLight;
          ctx.beginPath();ctx.ellipse(x,y,row.mist*scale*1.25,row.mist*scale*.72,0,0,tau);ctx.fill();ctx.restore();
        }else if(row.text){
          const [x,y]=project(row.points[0]);ctx.fillStyle=palette.edge;ctx.font=`600 ${Math.max(3,scale*.21)}px ui-monospace,Menlo,monospace`;
          ctx.fillText(row.text,x,y);
        }else renderShape(row.points,row.fill,row.edge,row.width);
      }
    }

    return (_style, { time, width, height, dpr, ink, surface }) => {
      if (!(width > 0) || !(height > 0)) return;
      const key = ink + "|" + surface;
      if (key !== paletteKey) {
        const { ink: accent, paper, tone } = toneMaker(ink, surface);
        const dark = dot(paper, [.2126, .7152, .0722]) < 115;
        palette = { ...palettes[dark ? "dark" : "light"], paper: surface, fine: tone(.10), lane: tone(.055), line: tone(.29) };
        if (accent.every(value => value === accent[0]) && paper.every(value => value === paper[0])) {
          for (const [name, value] of Object.entries(palette)) {
            if (name === "shadow") { palette[name] = dark ? "rgba(0,0,0,.32)" : "rgba(0,0,0,.13)";continue; }
            const gray = Math.round(dot(color(value), [.2126, .7152, .0722]));
            palette[name] = `rgb(${gray},${gray},${gray})`;
          }
        }
        shadowInk = dark ? `rgb(${paper.map(channel=>Math.round(channel*.14)).join(",")})` : palette.deep;
        shadowOpacity = dark ? .44 : .23;
        paletteKey = key;
      }
      wide = width; high = height; density = dpr;
      scale = Math.min(wide / 29.2, high / 13.4);
      ox = wide / 2 + .84 * scale;
      oy = high * .57;
      draw(Math.max(0, time));
    };
  };
})();
