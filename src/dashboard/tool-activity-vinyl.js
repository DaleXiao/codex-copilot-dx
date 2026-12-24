(() => {
  const lightPalette = {
    paper:'#f4f3ef', grid:'#e6e5df', backdrop:'#e9e9e3', shadow:'#252b29',
    edge:'#4d5450', faint:'#89918a', top:'#e4e6df', trim:'#f1f0e9', seam:'#8c9288',
    face:'#776351', side:'#51443b', grain:'#a98e71', foot:'#343b38',
    alloy:['#777d7c','#dbded8','#a6aca6','#f5f4eb','#6e7774'],
    vinyl:['#303633','#090e0d','#313633','#0e1412'], groove:'#d2e0d4',
    label:'#aa6954', labelDark:'#824632', labelInk:'#f1dbbc', lamp:'#b64e3c',
  };
  const darkPalette = {
    paper:'#111a17', grid:'#202d27', backdrop:'#19251f', shadow:'#000804',
    edge:'#74867b', faint:'#708677', top:'#55615a', trim:'#77867a', seam:'#323f37',
    face:'#514137', side:'#332c28', grain:'#7c6553', foot:'#18231e',
    alloy:['#535f59','#8a9b91','#6b7b72','#b6c3b4','#46594e'],
    vinyl:['#333c37','#080e0b','#37453d','#101813'], groove:'#b5d3c6',
    label:'#b77a61', labelDark:'#885143', labelInk:'#ffebcd', lamp:'#e17e60',
  };
  const TAU = Math.PI * 2;
  const duration = 22.16;
  const cueTiming = { start:.36, runUp:1.5, swing:1.65, above:3.05, landed:3.65,
    lift:17.65, lifted:18.3, parked:19.8, coast:20.16, stopped:21.66 };
  const playButton = { x:149, y:82, radius:9 };
  const SPEED = 33 + 1/3;
  const center = [-38, 0];
  const pivot = [119, -63];
  const pivotHeight = 46;
  const recordHeight = 32;
  const effectiveLength = 142;
  const restAngle = 1.49;
  const mix = (a,b,t) => a+(b-a)*t;
  const clamp = (x,lo=0,hi=1) => Math.min(hi,Math.max(lo,x));
  const phase = (t,a,b) => clamp((t-a)/(b-a));
  const ease = t => t*t*(3-2*t);
  const integralEase = t => t*t*t*(1-t/2);
  const point = (r,a,[x,y]=center,z=recordHeight) => [x+r*Math.cos(a),y+r*Math.sin(a),z];

  function vinylPose(t) {
    const cue = cueTiming;
    const spin = phase(t,cue.start,cue.start+cue.runUp);
    const stop = phase(t,cue.coast,cue.stopped);
    const brakeTime = cue.stopped-cue.coast;
    const revolutions = (cue.runUp*integralEase(spin)+clamp(t-cue.start-cue.runUp,0,cue.coast-cue.start-cue.runUp)
      +brakeTime*(stop-integralEase(stop)))*SPEED/60;
    const rpm = SPEED*ease(spin)*(1-ease(stop));
    const lift = 9*(1-ease(phase(t,cue.above,cue.landed))+ease(phase(t,cue.lift,cue.lifted)));
    const groundHeight = recordHeight + lift;
    const length = Math.sqrt(effectiveLength**2-(groundHeight-pivotHeight)**2);
    const [dx,dy] = [center[0]-pivot[0],center[1]-pivot[1]];
    const distance = Math.hypot(dx,dy);
    const radius = mix(87,54,phase(t,cue.landed,cue.lift));
    const trackAngle = Math.atan2(dy,dx)-Math.acos(clamp((distance**2+length**2-radius**2)/(2*distance*length),-1,1));
    const reach = ease(phase(t,cue.swing,cue.above))*(1-ease(phase(t,cue.lifted,cue.parked)));
    const angle = mix(restAngle,trackAngle,reach);
    return { angle, groundHeight, length, revolutions, rpm, radius };
  }

  function pointOnArm(pose, distance, side, height) {
    const c=Math.cos(pose.angle),s=Math.sin(pose.angle);
    return [pivot[0]+distance*c-side*s,pivot[1]+distance*s+side*c,height];
  }

  function armTube(pose) {
    const end=pose.groundHeight+7, length=pose.length;
    return [pointOnArm(pose,0,0,pivotHeight),pointOnArm(pose,37,0,mix(pivotHeight,end,.3)),
      pointOnArm(pose,length*.73,-9,mix(pivotHeight,end,.78)),pointOnArm(pose,length-9,-3,end)];
  }

  // Draw the spiral in disc coordinates from the same trajectory used for the needle.
  function groovePoint(t) {
    const pose=vinylPose(t);
    const [x,y]=pointOnArm(pose,pose.length,0,recordHeight);
    const a=Math.atan2(y-center[1],x-center[0])-pose.revolutions*TAU;
    return [pose.radius*Math.cos(a),pose.radius*Math.sin(a)];
  }

  globalThis.ccdxToolVinyl = context => {
    const { rgb } = globalThis.ccdxToolGfx;
    const baseLayer = document.createElement("canvas");
    const baseContext = baseLayer.getContext("2d");
    let ctx = context, palette, paletteKey, baseKey, ox, oy, scale;

    function selectPalette(ink, surface) {
      const key = ink + "|" + surface;
      if (key === paletteKey) return;
      const [r,g,b] = rgb(surface), accent = rgb(ink);
      palette = r*.2126+g*.7152+b*.0722 < 115 ? darkPalette : lightPalette;
      if (r === g && r === b && accent.every(value => value === accent[0])) {
        const gray = color => {
          const [r,g,b] = rgb(color);
          const tone = Math.round(r*.2126+g*.7152+b*.0722).toString(16).padStart(2,"0");
          return `#${tone.repeat(3)}`;
        };
        palette = Object.fromEntries(Object.entries(palette).map(([name,value]) => [name,Array.isArray(value)?value.map(gray):gray(value)]));
      }
      paletteKey = key;
    }
    const groove=new Path2D();
    const samples=Math.ceil((cueTiming.lift-cueTiming.landed)*90);
    for(let i=0;i<=samples;i++){
      const [x,y]=groovePoint(mix(cueTiming.landed,cueTiming.lift,i/samples));
      if(i)groove.lineTo(x,y);else groove.moveTo(x,y);
    }
    const restTube=armTube(vinylPose(0));
    const cradle=restTube[2].map((value,index)=>mix(value,restTube[3][index],.65));
    const project = ([x,y,z=0]) => [ox+(.94*x-.34*y)*scale, oy+(.19*x+.55*y-.84*z)*scale];
    const planarPath = (points, close=false) => {
      ctx.beginPath();
      points.forEach((point,index)=>{const [x,y]=project(point);if(index)ctx.lineTo(x,y);else ctx.moveTo(x,y);});
      if(close)ctx.closePath();
    };
    const shape = (points,fill,edge=palette.edge,width=.7) => {
      planarPath(points,true);
      if(fill){ctx.fillStyle=fill;ctx.fill();}
      if(edge){ctx.strokeStyle=edge;ctx.lineWidth=width;ctx.stroke();}
    };
    const line = (points,color,width=.6) => {
      planarPath(points);ctx.strokeStyle=color;ctx.lineWidth=width;ctx.stroke();
    };
    const plane = (x,y,z,draw) => {
      ctx.save();
      const [sx,sy]=project([x,y,z]);
      ctx.transform(.94*scale,.19*scale,-.34*scale,.55*scale,sx,sy);
      draw();ctx.restore();
    };
    const circle = (r,fill,edge,width=.6) => {
      ctx.beginPath();ctx.arc(0,0,r,0,TAU);
      if(fill){ctx.fillStyle=fill;ctx.fill();}
      if(edge){ctx.strokeStyle=edge;ctx.lineWidth=width;ctx.stroke();}
    };
    function bevelRect(x,y,w,h,r,z) {
      return [[x+r,y,z],[x+w-r,y,z],[x+w,y+r,z],[x+w,y+h-r,z],[x+w-r,y+h,z],[x+r,y+h,z],[x,y+h-r,z],[x,y+r,z]];
    }
    function slab(x,y,w,h,r,bottom,top,face,left,surface) {
      const base=bevelRect(x,y,w,h,r,bottom), upper=bevelRect(x,y,w,h,r,top);
      for (const i of [1,2,3,4,5]) {
        const j=(i+1)%upper.length;
        shape([base[i],base[j],upper[j],upper[i]], i<3?left:face);
      }
      shape(upper,surface);
    }
    function barrel(x,y,r,z0,z1,surface,metal=true) {
      const points = Array.from({length:31},(_,i)=>point(r,Math.PI*i/29-.31,[x,y],z1));
      const lower = points.map(([a,b])=>[a,b,z0]);
      const [left]=project([x-r,y,z0]);
      const [right]=project([x+r,y,z0]);
      const side=ctx.createLinearGradient(left,0,right,0);
      palette.alloy.forEach((color,index)=>side.addColorStop(index/(palette.alloy.length-1),color));
      shape([...points,...lower.reverse()],metal?side:palette.foot,palette.edge,.65);
      plane(x,y,z1,()=>circle(r,surface,palette.edge));
    }
    function floor() {
      const bounds=bevelRect(-194,-142,409,284,14,0);
      ctx.save();ctx.globalAlpha=.62;
      shape(bounds,palette.backdrop,palette.grid,.7);
      ctx.restore();
      ctx.save();ctx.globalAlpha=.65;
      for(let x=-184;x<=207;x+=15)line([[x,-134,0],[x,133,0]],palette.grid,.5);
      for(let y=-132;y<=134;y+=15)line([[-184,y,0],[205,y,0]],palette.grid,.5);
      ctx.restore();
      ctx.save();ctx.globalAlpha=.23;ctx.filter=`blur(${scale*6}px)`;
      shape(bevelRect(-160,-102,351,229,21,0),palette.shadow,null);
      ctx.restore();
    }
    function base() {
      for(const [x,y] of [[-139,89],[151,-89],[151,89]])barrel(x,y,11,0,9,palette.foot,false);
      slab(-164,-110,338,220,10,7,23,palette.face,palette.side,palette.top);
      // Long grain follows the same plane as the front edge of the cabinet.
      ctx.save();ctx.globalAlpha=.40;
      for (let i=0;i<8;i++) {
        const z=8.5+i*1.48;
        line([[-154,110,z],[-83,110,z+.25],[13,110,z-.18],[78,110,z+.32],[163,110,z]],palette.grain,.55);
      }
      ctx.restore();
      slab(-160,-107,330,214,9,22.9,25,palette.faint,palette.seam,palette.top);
      shape(bevelRect(-155,-102,319,204,8,25.05),null,palette.trim,.8);
      shape(bevelRect(-152,-99,313,198,8,25.08),null,palette.seam,.45);
      for (const [x,y] of [[-148,-94],[-148,93],[155,-94],[155,93]]) {
        plane(x,y,25.1,()=>{
          circle(2.4,palette.trim,palette.seam,.45);
          ctx.strokeStyle=palette.seam;ctx.lineWidth=.5;ctx.beginPath();ctx.moveTo(-1.3,0);ctx.lineTo(1.3,0);ctx.stroke();
        });
      }
    }
    function record(pose) {
      const [x,y]=center;
      ctx.save();ctx.globalAlpha=.23;ctx.filter=`blur(${3*scale}px)`;
      plane(x+2,y+3,25.30,()=>circle(96,palette.shadow));ctx.restore();
      barrel(x,y,95,25.8,30,palette.faint);
      barrel(x,y,92,29.8,recordHeight,palette.vinyl[1],false);
      const angle=pose.rpm===0?0:(pose.revolutions%1)*TAU;
      for(let i=0;i<80;i++) {
        const a=i/80*TAU+angle;
        if(Math.sin(a+.31)<0)continue;
        line([point(94.6,a,center,26.8),point(94.6,a,center,28.3)], i%4===0?palette.trim:palette.edge,i%4===0?.85:.55);
      }
      plane(x,y,recordHeight,()=>{
        const black=ctx.createLinearGradient(-90,-50,89,55);
        palette.vinyl.forEach((color,index)=>black.addColorStop([0,.31,.67,1][index],color));
        circle(91.4,black,palette.edge,.65);
        ctx.save();
        ctx.beginPath();ctx.arc(0,0,91,0,TAU);ctx.arc(0,0,24,0,TAU,true);ctx.clip();
        const sheen=ctx.createConicGradient(-.64,0,0);
        for(const [pos,alpha] of [[0,0],[.12,.025],[.20,.12],[.28,0],[.62,0],[.70,.07],[.83,0],[1,0]]){
          sheen.addColorStop(pos,`color-mix(in srgb, ${palette.groove} ${alpha*100}%, transparent)`);
        }
        ctx.fillStyle=sheen;ctx.fillRect(-94,-94,188,188);
        ctx.rotate(angle);
        for(let ring=0;ring<64;ring++) {
          const radius=28+ring*.96;
          ctx.globalAlpha=ring%11===5?.13:ring%4===0?.09:.05;
          circle(radius,null,palette.groove,.38);
        }
        ctx.strokeStyle=palette.groove;ctx.globalAlpha=.27;ctx.lineWidth=.60;ctx.stroke(groove);
        ctx.globalAlpha=.19;ctx.lineWidth=.4;ctx.strokeStyle=palette.groove;
        for(let mark=0;mark<28;mark++) {
          const d=10+Math.sin(mark*4.5)*4, a=mark*2.39;
          ctx.beginPath();ctx.arc(0,0,29+(mark%11)*4.7,a,a+.045+d*.003);ctx.stroke();
        }
        ctx.restore();
        ctx.save();ctx.rotate(angle);
        circle(24.4,palette.labelDark);circle(23.4,palette.label,palette.labelInk,.4);
        circle(19,null,palette.labelInk,.4);circle(17.6,null,palette.labelInk,.35);
        ctx.fillStyle=palette.labelInk;
        ctx.fillRect(-17,5,34,2.4);ctx.fillRect(-12,10,24,.55);
        ctx.font='600 8px ui-monospace, monospace';ctx.textAlign='center';ctx.textBaseline='middle';
        ctx.fillText('SIDE A',0,-8);ctx.restore();
        circle(3,palette.foot);
      });
      barrel(x,y,2,recordHeight,36,palette.trim);
    }
    function arm(pose) {
      const [x,y]=pivot;
      const at=(d,side,z)=>pointOnArm(pose,d,side,z);
      const high=pose.groundHeight, length=pose.length;
      const tube=armTube(pose);
      const body=[at(length-18,-7,high+7),at(length+4,-5,high+7),at(length+6,3,high+7),at(length-15,4,high+7)];
      // Project the whole raised assembly towards the same direction as the cabinet shadow.
      const cast=([ax,ay,z])=>[ax+(z-25)*.21,ay+(z-25)*.34,25.2];
      ctx.save();ctx.globalAlpha=.27;ctx.filter=`blur(${scale*2}px)`;
      line(tube.map(cast),palette.shadow,4.2*scale);shape(body.map(cast),palette.shadow,null);
      ctx.restore();
      barrel(x,y,13,25.1,30,palette.seam);
      barrel(x,y,10.5,30,44,palette.trim);
      plane(x,y,44,()=>circle(7.5,palette.faint,palette.edge,.5));
      const tail=[at(-29,0,pivotHeight),at(-5,0,pivotHeight)];
      line(tail,palette.edge,11.8*scale);line(tail,palette.alloy[0],10*scale);
      line(tail.map(([a,b,z])=>[a,b,z+2]),palette.alloy[3],2*scale);
      line(tail.map(([a,b,z])=>[a,b,z-1.6]),palette.alloy[1],1.2*scale);
      for(const d of [-27,-25,-23,-21,-19])line([at(d,0,pivotHeight-3),at(d,0,pivotHeight+3)],palette.faint,.45*scale);
      line(tube,palette.edge,5.25*scale);line(tube,palette.alloy[1],3.7*scale);
      line(tube.map(([a,b,z])=>[a,b,z+1]),palette.alloy[3],.95*scale);
      shape([body[0],body[1],at(length+4,-5,high+3),at(length-18,-7,high+3)],palette.foot);
      shape(body,palette.seam);
      line([at(length-14,-4,high+7.05),at(length+3,-2.5,high+7.05)],palette.alloy[1],.8*scale);
      line([at(length-6,-1.7,high+3.4),at(length,0,high+.25)],palette.alloy[2],.85*scale);
      plane(...at(length,0,high+.25),()=>circle(.92,palette.labelInk));
    }
    function controls() {
      const [restX,restY,restHeight]=cradle;
      barrel(restX,restY,4.5,25.1,restHeight-2,palette.seam);
      plane(restX,restY,restHeight-1.9,()=>circle(3.2,palette.foot,palette.edge,.35));
      const {x,y,radius}=playButton;
      barrel(x,y,radius,25.1,29.3,palette.alloy[1]);
      plane(x,y,29.3,()=>{circle(7,null,palette.edge,.45);circle(4.4,null,palette.trim,.55);circle(1.4,palette.edge);});
      plane(-129,88,25.2,()=>{
        circle(3.6,palette.edge);
        ctx.fillStyle=palette.seam;ctx.font='600 7.5px ui-monospace, monospace';ctx.fillText('33⅓',10,2.6);
      });
      plane(151,20,25.2,()=>{
        ctx.rotate(Math.PI/2);
        ctx.fillStyle=palette.seam;ctx.fillRect(-26,-3,52,6);
        ctx.fillStyle=palette.trim;ctx.fillRect(-23,-.55,46,1.1);
        for(let i=-21;i<=21;i+=5)ctx.fillRect(i,4,.65,2.2);
        ctx.fillStyle=palette.alloy[1];ctx.fillRect(-3,-8,6,16);
        ctx.fillStyle=palette.faint;ctx.fillRect(-1,-6,.65,12);
      });
    }
    function drawBase(width,height) {
      ctx.fillStyle=palette.paper;ctx.fillRect(0,0,width,height);
      floor();base();controls();
    }
    return (_style, { time, width, height, dpr, ink, surface }) => {
      if (!(width > 0) || !(height > 0)) return;
      selectPalette(ink,surface);
      scale=Math.min(width/476,height/277);
      ox=width*.47;oy=height*.535;
      const pose=vinylPose(Math.max(0,time)%duration);
      const pixelsWide=Math.round(width*dpr),pixelsHigh=Math.round(height*dpr);
      const key=[paletteKey,width,height,dpr].join("|");
      context.save();
      context.setTransform(pixelsWide/width,0,0,pixelsHigh/height,0,0);
      context.lineJoin="round";context.lineCap="round";
      if (baseContext) {
        if (baseKey!==key) {
          baseLayer.width=pixelsWide;baseLayer.height=pixelsHigh;
          ctx=baseContext;
          ctx.setTransform(pixelsWide/width,0,0,pixelsHigh/height,0,0);
          ctx.lineJoin="round";ctx.lineCap="round";
          drawBase(width,height);
          ctx=context;baseKey=key;
        }
        context.drawImage(baseLayer,0,0,width,height);
      } else drawBase(width,height);
      plane(-129,88,25.2,()=>circle(2.25,pose.rpm>2?palette.lamp:palette.faint));
      record(pose);arm(pose);
      context.restore();
    };
  };
})();
