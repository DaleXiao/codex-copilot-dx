(() => {
  "use strict";
  globalThis.ccdxToolSiegeTank = target => {
    const W = 360, H = 174;
    const tankScale = .76;
    function surface() {
      const layer = document.createElement("canvas");
      layer.width = W;
      layer.height = H;
      return layer;
    }
    const scene = surface(), background = surface(), sprite = surface(), outline = surface();
    const ctx = scene.getContext("2d"), back = background.getContext("2d");
    const art = sprite.getContext("2d"), edge = outline.getContext("2d");
    const sprites = new Map();
    const image = art.createImageData(W, H), pixels = new Uint32Array(image.data.buffer);
    const pigment = {
      ink:"#13172b", rubber:"#22283c", tire:"#343d56", tread:"#505e77", rib:"#71849d",
      steelShadow:"#373755", steel:"#59677f", steelLight:"#8ca7bb", chrome:"#d4e5e6", ice:"#f3ffe4",
      navy:"#192b55", blueShadow:"#203d88", cobalt:"#295acb", royal:"#317dee", ocean:"#38a6ff",
      cyan:"#56d8ff", glassShadow:"#13496c", glass:"#22b6ce", glassLight:"#9bfff2",
      rust:"#763543", orangeDark:"#b54926", orange:"#f07825", gold:"#ffb137", yellow:"#ffe756",
      green:"#77ffc6", red:"#ff6862", violet:"#554e84",
    };
    const PALETTE = Object.values(pigment);
    const p = Object.fromEntries(Object.keys(pigment).map((name,index)=>[name,index]));
    const colorBuffer = new ArrayBuffer(4);
    const channels = new Uint8Array(colorBuffer), nativeColor = new Uint32Array(colorBuffer);
    const paints = PALETTE.map(hex => {
      channels[0] = Number.parseInt(hex.slice(1,3),16);
      channels[1] = Number.parseInt(hex.slice(3,5),16);
      channels[2] = Number.parseInt(hex.slice(5,7),16);
      channels[3] = 255;
      return nativeColor[0];
    });

    // Every height has its own colored bitmap. Chassis, tracks, braces and turret
    // draw into these slices before their orthographic projection and compositing.
    const L = 112, D = 80, Z = 45, OFFSET_X = 42, OFFSET_Y = 40;
    const stack = Array.from({length: Z}, () => new Uint8Array(L * D));
    const left = new Int16Array(Z), right = new Int16Array(Z), top = new Int16Array(Z), bottom = new Int16Array(Z);
    function stamp(x0, x1, y0, y1, z0, z1, sides, cap, bevel = 0, rim = cap) {
      x0 = Math.round(x0); x1 = Math.round(x1); y0 = Math.round(y0); y1 = Math.round(y1);
      z0 = Math.round(z0); z1 = Math.round(z1);
      for (let z = z0; z < z1; z++) {
        const sheet = stack[z];
        const isTop = z === z1 - 1;
        left[z] = Math.min(left[z],x0); right[z] = Math.max(right[z],x1);
        top[z] = Math.min(top[z],y0); bottom[z] = Math.max(bottom[z],y1);
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
          const corner = Math.min(x - x0,x1 - 1 - x) + Math.min(y - y0,y1 - 1 - y);
          if (corner < bevel) continue;
          const shade = isTop
            ? (x === x1 - 1 || y === y0 ? rim : cap)
            : y === y1 - 1 ? sides[0] : x === x1 - 1 ? sides[1] : sides[2];
          sheet[(y + OFFSET_Y) * L + x + OFFSET_X] = shade + 1;
        }
      }
    }
    const clamp = t => Math.max(0, Math.min(1, t));
    const ease = t => { const x = clamp(t); return x*x*(3-2*x); };
    const duration = 5400, fireAt = 3050;
    const originX = 160, originY = 105;
    const A = 2.37, B = 1.57, C = -.78, Dp = 1.03, E = 1.76;
    const inverse = 1 / (A * Dp - B * C);
    const projection = (x,y,z,offset = 0) => [originX + (x + offset)*A + y*B, originY + (x + offset)*C + y*Dp - z*E];

    const metal = [p.steelShadow,p.steel,p.tread];
    const blue = [p.blueShadow,p.royal,p.cobalt];
    const deepBlue = [p.navy,p.cobalt,p.blueShadow];
    const warm = [p.rust,p.orangeDark,p.orangeDark];
    const tire = [p.ink,p.tire,p.rubber];
    const plate = (x0,x1,y0,y1,z,color) => stamp(x0,x1,y0,y1,z,z+1,[color,color,color],color);

    function wheel(x,y) {
      for(let dz=-3;dz<=3;dz++){
        const radius = Math.abs(dz)===3?1:Math.abs(dz)===2?2:3;
        plate(x-radius,x+radius+1,y,y+1,5+dz,dz<0?p.steelShadow:p.rib);
      }
      plate(x-1,x+2,y,y+1,5,p.rubber);
      plate(x,x+1,y,y+1,6,p.chrome);
    }
    function deckHatching(x,y,z) {
      stamp(x,x+11,y,y+9,z,z+1,metal,p.steel,2,p.steelLight);
      plate(x+2,x+9,y+2,y+7,z+1,p.ink);
      for(let k=0;k<4;k++) plate(x+2+k*2,x+3+k*2,y+2,y+7,z+2,k%2?p.rib:p.steel);
    }

    function armor(time) {
      for (const slice of stack) slice.fill(0);
      left.fill(L); right.fill(-L); top.fill(D); bottom.fill(-D);
      const opening = ease((time-890)/620), grounding = ease((time-1300)/400);
      const raised = ease((time-1560)/700), extended = ease((time-2070)/420);
      const fireAge = time-fireAt, recoil = fireAge < 0 ? 0 : fireAge < 85 ? 8*ease(fireAge/85) : 8*(1-ease((fireAge-85)/370));
      const treadShift = Math.round(3*opening);
      for (const side of [-1,1]) {
        const mid = side*(13+treadShift);
        const outside = side>0?mid+6:mid-7;
        stamp(-29,27,mid-7,mid+7,1,7,tire,p.tread,3,p.rib);
        stamp(-28,26,mid-7,mid+7,2,4,tire,p.tire,2,p.rib);
        for (const x of [-23,-14,-5,4,13,22]) wheel(x,outside);
        const treadTravel=time<900?Math.floor(time/54)%4:0;
        for(let i=0;i<13;i++){
          const x=-27+(i*4+treadTravel)%53;
          stamp(x,x+2,outside,outside+1,1,2,tire,i%3?p.tread:p.rib);
          plate(x,x+2,mid-6,mid+6,7,i%3?p.tire:p.steel);
        }
        stamp(-28,26,mid-7,mid+7,8,12,deepBlue,p.cobalt,4,p.ocean);
        for(const x of [-23,-10,5,17]){
          stamp(x,x+8,mid-6,mid+6,12,14,blue,p.royal,2,p.cyan);
          plate(x+1,x+2,mid-4,mid-3,14,p.ice);
          plate(x+6,x+7,mid+3,mid+4,14,p.navy);
        }
        for(const x of [-18,-14,9,13,19]) {
          plate(x,x+2,outside,outside+1,10,p.navy);
          plate(x,x+1,outside,outside+1,11,p.cyan);
        }
        stamp(18,26,mid-5,mid+5,14,15,blue,p.ocean,2,p.cyan);
        plate(21,25,mid-1,mid+2,15,p.glass);
        plate(24,25,mid,mid+1,16,p.glassLight);
        for (const x of [-19,15]) {
          const reach = side*(14+18*opening), cylinderZ = 8-3*grounding;
          const inner = side*11, joint = side*(13+10*opening);
          const span = (a,b) => [Math.min(a,b),Math.max(a,b)+1];
          stamp(x-4,x+4,...span(inner,joint),cylinderZ,cylinderZ+4,metal,p.steelLight,1,p.chrome);
          stamp(x-2,x+2,...span(joint,reach),cylinderZ+1,cylinderZ+3,metal,p.chrome);
          stamp(x-3,x+4,reach-3,reach+3,3-2*grounding,cylinderZ+3,warm,p.orange,2,p.gold);
          const groundZ=4-3*grounding;
          stamp(x-6,x+6,reach-4,reach+4,groundZ-1,groundZ+2,tire,p.gold,2,p.yellow);
          for(let band=-3;band<4;band+=2) plate(x-4,x+4,reach+band,reach+band+1,groundZ+2,p.orangeDark);
          plate(x+3,x+5,reach-2,reach+2,cylinderZ+3,p.yellow);
          plate(x-2,x+1,reach,reach+1,cylinderZ+3,time>1470?p.green:p.red);
        }
      }
      stamp(-24,28,-12,12,5,15,deepBlue,p.royal,5,p.ocean);
      stamp(21,32,-10,10,8,12,metal,p.steelLight,3,p.chrome);
      stamp(24,31,-6,6,12,14,blue,p.cobalt,2,p.cyan);
      for(const y of [-7,6]) plate(27,30,y,y+2,14,p.glassLight);
      deckHatching(-24,-10,15);
      deckHatching(-24,1,15);
      plate(-22,-19,-1,1,16,p.orange);
      plate(-16,-13,-1,1,16,p.gold);
      stamp(-13,11,-10,10,15,20,metal,p.rib,5,p.steelLight);
      stamp(-16,10,-11,11,19,25,deepBlue,p.cobalt,4,p.royal);
      stamp(-15,8,-10,10,25,28,blue,p.ocean,4,p.cyan);
      stamp(-12,5,-8,8,28,30,blue,p.royal,3,p.cyan);
      stamp(-8,1,-6,6,30,31,blue,p.ocean,2,p.cyan);
      stamp(-12,-5,-4,4,31,32,metal,p.rib,2,p.chrome);
      plate(-10,-8,-2,2,32,p.navy);
      plate(-6,-3,4,7,31,p.ice);
      plate(-3,-2,5,6,31,p.ice);
      plate(-7,-6,2,5,31,p.ice);
      stamp(-10,1,9,12,23,27,metal,p.steelLight,2,p.chrome);
      stamp(-9,-1,10,13,24,26,[p.glassShadow,p.glass,p.steelShadow],p.glass,1,p.glassLight);
      plate(-8,-4,13,14,25,p.glassLight);
      plate(-3,-1,13,14,25,p.green);
      stamp(-12,-10,-7,-5,29,35,metal,p.chrome);
      plate(-12,-10,-7,-5,35,p.red);
      stamp(3,13,-8,8,21,28,metal,p.steelLight,2,p.chrome);
      for(const y of [-6,5]){
        stamp(4,8,y,y+2,27,30,warm,p.gold,1,p.yellow);
        plate(10,12,y,y+2,28,p.violet);
      }
      const barrelEnd = Math.round(29+20*extended-recoil), barrelStart = Math.round(8-recoil);
      for(let x=barrelStart;x<barrelEnd;x++){
        const travel=x-barrelStart, rise=Math.round(raised*(3+.16*travel));
        const z=21+rise, block=x>=barrelEnd-7, sleeve=travel<13, strap=travel===12||travel===17;
        const half=sleeve||block?5:3, height=sleeve||block?7:5;
        const finish=block?p.blueShadow:sleeve?p.rib:p.steelLight;
        stamp(x,x+1,-half,half,z,z+height,block?deepBlue:metal,finish,0,finish);
        plate(x,x+1,-half,-half+2,z+height,sleeve?p.chrome:p.ice);
        if(strap||x===barrelEnd-5||x===barrelEnd-4) plate(x,x+1,-half,half,z+height+1,p.gold);
        if(block&&x>barrelEnd-4) plate(x,x+1,2,4,z+height+1,time<fireAt?p.glassLight:p.chrome);
      }
      const muzzleZ = 23+Math.round(raised*(3+.16*(barrelEnd-barrelStart-1)));
      stamp(barrelEnd,barrelEnd+1,-5,5,muzzleZ-2,muzzleZ+5,metal,p.steelLight);
      stamp(barrelEnd,barrelEnd+2,-3,3,muzzleZ,muzzleZ+3,tire,p.ink);
      plate(barrelEnd,barrelEnd+2,-5,-3,muzzleZ+5,p.ice);
      return [barrelEnd+2,0,muzzleZ+2];
    }

    function composite() {
      pixels.fill(0);
      for (let z=0;z<Z;z++) {
        if (right[z] <= left[z]) continue;
        const sheet=stack[z];
        const [x0] = projection(left[z],top[z],z), [x1] = projection(right[z],bottom[z],z);
        const [,y0] = projection(right[z],top[z],z), [,y1] = projection(left[z],bottom[z],z);
        for (let py=Math.max(0,Math.floor(y0));py<H&&py<Math.ceil(y1);py++) {
          const sy=py+.5-originY+z*E;
          const xBase=(-Dp*originX-B*sy)*inverse;
          const yBase=(C*originX+A*sy)*inverse;
          const stepX=Dp*inverse, stepY=-C*inverse;
          for(let px=Math.max(0,Math.floor(x0));px<W&&px<Math.ceil(x1);px++){
            const x=Math.floor(xBase+(px+.5)*stepX);
            const y=Math.floor(yBase+(px+.5)*stepY);
            if (x<left[z] || x>=right[z] || y<top[z] || y>=bottom[z]) continue;
            const color=sheet[(y+OFFSET_Y)*L+x+OFFSET_X];
            if(color) pixels[py*W+px]=paints[color-1];
          }
        }
      }
      art.putImageData(image,0,0);
      edge.clearRect(0,0,W,H);
      for(const [x,y] of [[-1,0],[1,0],[0,-1],[0,1]]) edge.drawImage(sprite,x,y);
      edge.globalCompositeOperation="source-in";
      edge.fillStyle="#111923";edge.fillRect(0,0,W,H);
      edge.globalCompositeOperation="source-over";
      edge.drawImage(sprite,0,0);
    }
    function spriteAt(time) {
      // Chassis poses recur. Keep a small cache of composed slices and move the
      // completed sprite at whole-pixel offsets during travel.
      const key=time<890 ? Math.floor(time/54)%4*54
        : (time>=2490&&time<fireAt) || time>=fireAt+455 ? 2490
        : Math.round(time/72)*72;
      const existing=sprites.get(key);
      if(existing)return existing;
      const muzzle=armor(key);
      composite();
      const bitmap=surface();
      bitmap.getContext("2d").drawImage(outline,0,0);
      if(sprites.size>=32)sprites.delete(sprites.keys().next().value);
      const result={bitmap,muzzle};
      sprites.set(key,result);
      return result;
    }
    function poly(g, points, color) {
      g.fillStyle=color;g.beginPath();
      points.forEach(([x,y],i)=>{if(i)g.lineTo(Math.round(x),Math.round(y));else g.moveTo(Math.round(x),Math.round(y));});
      g.closePath();g.fill();
    }
    function floor(light) {
      back.clearRect(0,0,W,H);
      const pad=[[-48,-25],[35,-27],[45,-20],[45,22],[36,33],[-35,33],[-48,22],[-50,-12]];
      const project=points=>points.map(([x,y])=>projection(x,y,0));
      const padTop=light?"#c8d7dc":"#243847", padShadow=light?"#9aaab6":"#13212f";
      poly(back,project(pad.map(([x,y])=>[x-2,y+4])),padShadow);
      poly(back,project(pad),padTop);
      back.save();back.beginPath();
      project(pad).forEach(([x,y],i)=>i?back.lineTo(x,y):back.moveTo(x,y));back.closePath();back.clip();
      const panel=(x0,y0,x1,y1,color)=>poly(back,project([[x0,y0],[x1,y0],[x1,y1],[x0,y1]]),color);
      const tileColors=light?["#cbd9dc","#bdced4","#d4e0df","#c3d2d7"]:["#273d4c","#203441","#2c4350","#223843"];
      for(let y=-30;y<34;y+=16) for(let x=-55;x<46;x+=22){
        panel(x,y,x+21,y+15,tileColors[(Math.floor((x+55)/22)+Math.floor((y+30)/16)*3)%tileColors.length]);
        panel(x+2,y+1,x+20,y+2,light?"#d7e5e7":"#3a5261");
      }
      const rand=(n)=>((n*1103515245+12345)>>>16)%256/255;
      for(let i=0;i<94;i++){
        const [x,y]=projection(rand(i+7)*90-45,rand(i*17+201)*52-26,0);
        back.fillStyle=i%4===0?(light?"#95adb4":"#45616b"):(light?"#deebec":"#2e4653");
        back.fillRect(Math.floor(x),Math.floor(y),i%4?1:2,1);
      }
      for(const side of [-1,1]){
        const lane=side*26;
        panel(-51,lane-2,44,lane+3,light?"#a4b9bf":"#172632");
        for (const x of [-47,-44,-41,-3,0,3,33,36,39]) {
          poly(back,project([[x,lane-1],[x+1.4,lane-1],[x+4,lane+2],[x+2.6,lane+2]]),light?"#d08b37":"#d2953f");
        }
        for (const x of [-46,-23,18,40]) {
          panel(x,lane+3,x+4,lane+4,light?"#40868d":"#507e87");
          panel(x+1,lane+3,x+3,lane+4,light?"#62bec4":"#82dbde");
        }
      }
      for (const x of [-19,15]) for(const y of [-32,32]){
        panel(x-7,y-4,x-2,y-3,light?"#91a7af":"#56717a");
        panel(x+3,y+3,x+8,y+4,light?"#91a7af":"#56717a");
      }
      back.restore();
    }
    function effects(ctx, offset, pose) {
      const {fireAge,muzzle}=pose;
      if(fireAge<0||fireAge>1150)return;
      const [x,y]=projection(...muzzle,offset);
      if(fireAge<160){
        const age=fireAge/160, width=21+14*(1-age), spread=8+6*(1-age);
        poly(ctx,[[x-6,y],[x+6,y-8],[x+2,y-spread-5],[x+13,y-8],[x+width,y-15],[x+width-8,y-6],[x+width+5,y-5],[x+21,y+3],[x+25,y+9],[x+12,y+6],[x+7,y+10],[x+3,y+4]],"#e64b25");
        poly(ctx,[[x-4,y],[x+10,y-7],[x+width-4,y-11],[x+20,y-4],[x+29,y-4],[x+15,y+4],[x+5,y+5]],"#ffb52e");
        poly(ctx,[[x,y],[x+9,y-5],[x+21,y-8],[x+13,y-1],[x+19,y],[x+8,y+3]],"#fff0a1");
        ctx.fillStyle="#fbfff2";ctx.fillRect(Math.round(x),Math.round(y-2),7,3);
      }
      for(let i=0;i<29;i++){
        const dt=fireAge-i*9;if(dt<0)continue;
        const progress=dt/1050;
        const px=x+(i%6-1)*3+dt*(.027+(i%5)*.021);
        const py=y+(i%7-3)*2-dt*(.014+(i%4)*.014)+progress*progress*18;
        const size=i%3===0?2:1;
        ctx.globalAlpha=Math.max(0,1-progress);
        ctx.fillStyle=dt<200?(i%2?"#ffe36f":"#ff7629"):(i%2?"#a8b4b1":"#677789");
        ctx.fillRect(Math.round(px),Math.round(py),size+(dt>240?2:0),size+(dt>240?1:0));
      }
      ctx.globalAlpha=1;
    }
    function groundEffects(ctx, time, offset, pose) {
      const landing=time-1380, flash=pose.fireAge;
      if (time<890) for(let i=0;i<14;i++){
        const dt=(time+i*61)%290;
        const [x,y]=projection(-23-dt/10,(i%2?1:-1)*(14+i%5),dt/115,offset);
        ctx.globalAlpha=(1-dt/290)*.62;
        ctx.fillStyle=i%2?"#c3a773":"#8195a3";
        ctx.fillRect(Math.round(x),Math.round(y),2+i%3,1+i%2);
      }
      if (landing>0&&landing<560) for(let i=0;i<25;i++){
        const dt=landing-(i%6)*12;if(dt<0)continue;
        const f=dt/560, side=i%2===0?1:-1;
        const [x,y]=projection((i%3?-19:15)+(i%5-2)*f*5,side*(26+f*(4+i%6)),f*4,offset);
        ctx.globalAlpha=(1-f)*.73;ctx.fillStyle=i%3?"#d2a35a":"#a1a2a3";
        ctx.fillRect(Math.round(x),Math.round(y),1+i%3,1+i%2);
      }
      if (flash>=0&&flash<400) {
        ctx.globalAlpha=(1-flash/400)*.68;
        const [mx,my]=projection(pose.muzzle[0]+2,0,0,offset);
        poly(ctx,[[mx-29,my+9],[mx-12,my-6],[mx+13,my-12],[mx+26,my-8],[mx+18,my-1],[mx-5,my+8]],"#b37941");
      }
      ctx.globalAlpha=1;
    }

    let themeSurface, lastTick = -1;
    return (_style, { time, width, height, dpr, surface: paper, reducedMotion }) => {
      if (!(width > 0) || !(height > 0)) return;
      if (paper !== themeSurface) {
        const [red, green, blue] = globalThis.ccdxToolGfx.rgb(paper);
        floor(red * .2126 + green * .7152 + blue * .0722 > 115);
        themeSurface = paper;
        lastTick = -1;
      }
      const tick = reducedMotion ? 2720 : Math.floor((Math.max(0, time) * 1000 % duration) / 40) * 40;
      if (tick !== lastTick) {
        const offset = -20 * (1 - ease(tick / 890));
        ctx.clearRect(0, 0, W, H);
        const shadow = [[-28,-16],[24,-20],[32,-10],[34,21],[14,26],[-25,21],[-31,12]]
          .map(([x,y]) => projection(x,y+3,0,offset));
        poly(ctx, shadow, "rgba(11,17,32,.4)");
        const { bitmap, muzzle } = spriteAt(tick);
        const pose = { muzzle, fireAge: tick-fireAt };
        groundEffects(ctx, tick, offset, pose);
        ctx.drawImage(bitmap, Math.round(offset*A), Math.round(offset*C));
        effects(ctx, offset, pose);
        lastTick = tick;
      }
      const scale = Math.min(width * dpr / W, height * dpr / H);
      const targetWidth = Math.round(W * scale), targetHeight = Math.round(H * scale);
      const x = Math.round((width*dpr-targetWidth)/2), y = Math.round((height*dpr-targetHeight)/2);
      const tankX = x + Math.round(originX * (1 - tankScale) * scale);
      const tankY = y + Math.round(originY * (1 - tankScale) * scale);
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.imageSmoothingEnabled = false;
      target.drawImage(background, x, y, targetWidth, targetHeight);
      target.drawImage(scene, tankX, tankY, Math.round(W * scale * tankScale), Math.round(H * scale * tankScale));
      target.restore();
    };
  };
})();
