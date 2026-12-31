(() => {
  const YEAR = 2026;
  const endpoint = "/_ccdx/ui/annual-report";
  const get = id => document.getElementById(id);
  const root = document.documentElement;
  const reportData = get("report-data");
  let chinese = false, dark = true;
  try {
    chinese = localStorage.getItem("ccdx.dashboard.language") === "zh";
    dark = localStorage.getItem("ccdx.dashboard.theme") !== "light";
  } catch { /* The same-session controls remain usable. */ }
  root.lang = chinese ? "zh-CN" : "en";
  root.dataset.theme = dark ? "dark" : "light";
  const copy = {
    heading: ["2026 Annual report", "2026 年度报告"],
    motionOff: ["Turn motion off", "关动效"], motionOn: ["Turn motion on", "开动效"],
    settings: ["Settings", "返回设置"], loading: ["Opening report…", "正在打开报告…"],
    name: ["Name (optional)", "称呼（可选）"], consent: ["CCDX sends only summary statistics to your default Codex model, once.", "只将用量汇总交给 Codex 默认模型，一次。"],
    generate: ["Generate report", "生成报告"], creating: ["Creating your report…", "正在生成报告…"],
    ready: ["Your 2026 usage", "你的 2026 用量"], empty: ["No retained records for 2026.", "没有保留的 2026 年用量记录。"],
    unavailable: ["Report unavailable. Reload to check its status.", "报告暂不可用。刷新查看状态。"],
    tokenStory: ["Your tokens", "你的 Token"], storySwitch: ["Change comparison", "切换比喻"],
    distance: ["Distance", "走了多远"], books: ["Books", "读了多少"],
    aroundEarth: ["Around Earth", "绕地球"], likeBooks: ["Equivalent to", "相当于"],
    novels: [" novels", " 本长篇"], laps: [" times", " 圈"], bookScale: ["80,000 tokens per novel.", "一本长篇算 8 万 Token。"],
    distanceScale: ["One centimeter per token.", "每个 Token 算一厘米。"], booksUnit: [" books", " 本"],
    totals: ["Annual totals", "年度总计"], tokens: ["Total tokens", "累计 Token"], activeDays: ["Active days", "活跃天数"], records: ["Usage records", "用量记录"],
    pace: ["Your year by month", "这一年的使用节奏"], chartUnit: ["Chart unit", "图表单位"], chooseMonth: ["Choose a month", "选择月份"],
    noMonth: ["No retained records", "无保留记录"], recordUnit: [" records", " 条"],
    habit: ["When you used CCDX", "你通常几点用 AI？"], chooseHour: ["Choose an hour", "选择小时"],
    models: ["Most-used models", "最常用的模型"], byRecords: ["By usage records", "按用量记录"], others: ["Other models", "其他模型"],
    past: ["Looking back", "回看这一年"], future: ["For the new year", "写给新一年"],
    retained: ["Based on records retained on this device.", "仅统计本机保留记录"],
    partial: ["Some usage data was incomplete.", "部分用量记录不完整。"],
  };
  const t = key => copy[key][chinese ? 1 : 0];
  document.querySelectorAll("[data-copy]").forEach(node => { node.textContent=t(node.dataset.copy); });
  document.querySelectorAll("[data-label]").forEach(node => { node.setAttribute("aria-label",t(node.dataset.label)); });
  document.title="CCDX " + t("heading");

  async function request(body) {
    const response=await fetch(endpoint,{
      method:body ? "POST" : "GET",cache:"no-store",
      headers:{"X-CCDX-Dashboard":"1",...(body ? {"Content-Type":"application/json"} : {})},
      ...(body ? {body:JSON.stringify(body)} : {}),signal:AbortSignal.timeout(65_000),
    });
    if (!response.ok) throw Error("Annual report unavailable");
    return response.json();
  }

  let pending=false, timer, checks=0, rendered=false;
  async function load(body) {
    if (pending || rendered) return;
    pending=true;
    const form=get("report-generate"), button=form.querySelector("button");
    button.disabled=true;
    if (body) { form.hidden=true;get("report-status").textContent=t("creating"); }
    try {
      const result=await request(body);
      if (result.status==="ready") {
        rendered=true;
        get("report-onboarding").hidden=true;
        showReport(result.report);
      } else if (result.status==="generating" && checks++<30) {
        get("report-status").textContent=t("creating");
        form.hidden=true;
        timer=setTimeout(()=>void load(),1250);
      } else if (result.status==="new") {
        get("report-status").textContent=t("ready");
        form.hidden=false;
      } else if (result.status==="empty") {
        get("report-status").textContent=t("empty");
      } else get("report-status").textContent=t("unavailable");
    } catch { get("report-status").textContent=t("unavailable"); }
    finally { pending=false;button.disabled=false; }
  }

  const media=matchMedia("(prefers-reduced-motion: reduce)");
  let motion=!media.matches, motionUpdate;
  const toggleMotion=()=> {
    root.dataset.motion=motion ? "on" : "off";
    get("annual-motion").textContent=t(motion ? "motionOff" : "motionOn");
    get("annual-motion").setAttribute("aria-pressed",String(motion));
    motionUpdate?.();
  };
  get("annual-motion").addEventListener("click",()=>{ motion=!motion;toggleMotion(); });
  media.addEventListener("change",()=>{motion=!media.matches;toggleMotion();});
  toggleMotion();
  get("report-generate").addEventListener("submit",event=>{
    event.preventDefault();
    void load({action:"generate", name:get("report-name").value,language:chinese ? "zh" : "en"});
  });
  window.addEventListener("pagehide",()=>clearTimeout(timer));
  void load();

  function showReport(data) {
    reportData.hidden=false;
    const months=data.months, stats={tokens:data.tokens,days:data.days,records:data.records};
    const locale=chinese ? "zh-CN" : "en-US";
    const nf=new Intl.NumberFormat(locale);
    const round=(n,decimals)=>new Intl.NumberFormat(locale,{minimumFractionDigits:decimals,maximumFractionDigits:decimals}).format(n);
    const formatTokens=total=>total>=1e8 ? round(total/1e8,1)+(chinese?" 亿":" × 100M") : total>=1e4 && chinese ? round(total/1e4,1)+" 万" : nf.format(Math.round(total));
    const monthLabel=index=>chinese ? (index+1)+" 月" : new Intl.DateTimeFormat("en",{month:"short",timeZone:"UTC"}).format(Date.UTC(YEAR,index));
    const distance=stats.tokens/100_000, orbitNumber=distance/40_075;
    const orbitDisplay=round(orbitNumber,orbitNumber<1 ? 2 : 1);
    const bookNumber=Math.round(stats.tokens/80_000);
    const bookDisplay=chinese && bookNumber>=10_000 ? round(bookNumber/10_000,1)+" 万" : nf.format(bookNumber);
    const geometry=get("geometry"), plot=get("plot"), closingCanvas=get("closing-motion");
    const styles=getComputedStyle(root);
    const palette={fg:styles.getPropertyValue("--fg").trim(),border:styles.getPropertyValue("--line").trim(),strong:styles.getPropertyValue("--line-strong").trim()};
    const tau=Math.PI*2;
    const ease=n=>1-(1-n)**3, mix=(a,b,t)=>a+(b-a)*t;
    const lerpPoint=(a,b,t)=>[mix(a[0],b[0],t),mix(a[1],b[1],t)];
    let story="orbit",shape=0,targetShape=0,shapeFrom=0,born=performance.now(),geomStart=0;
    let geomFrame=0,chartFrame=0,totalsFrame=0,closingFrame=0,closingProgress=0,closingVisible=false;
    const closingDuration=1480;
    let chosenMonth=months.reduce((best,value,index)=>value.tokens>months[best].tokens?index:best,0),metric="tokens";
    let cursorFrom=chosenMonth,cursorTo=chosenMonth,cursorStart=0,chartStart=0,scaleFrom=[],scaleTo=[];
    let globe=[],stack=[], geometryVisible=false, revealObserver;
    get("report-title").textContent=data.name ? (chinese ? data.name+" 的 2026 年度报告" : data.name+"'s 2026 annual report") : t("heading");
    get("report-range").textContent=data.first+" — "+data.last;
    get("report-zone").textContent=data.timeZone;
    get("year-summary").textContent=data.copy.summary;
    get("closing-title").textContent=data.copy.encouragement;
    get("report-partial").hidden=!data.partial;
  function resizeCanvas(canvas) {
    const w=canvas.clientWidth, h=canvas.clientHeight, ratio=Math.min(devicePixelRatio || 1,2);
    if (!w || !h) return null;
    const pw=Math.round(w*ratio), ph=Math.round(h*ratio);
    if (canvas.width !== pw || canvas.height !== ph) {canvas.width=pw; canvas.height=ph;}
    const ctx=canvas.getContext("2d");
    if (!ctx) return null;
    ctx.setTransform(ratio,0,0,ratio,0,0);
    ctx.clearRect(0,0,w,h);
    return {ctx,w,h};
  }

  function staffAt(progress) {
    const time = Math.max(0, Math.min(1, progress));
    const speed = ease(time);
    const angle = -Math.PI / 2 + (tau + 1.07) * speed;
    const center = [mix(44, 197, speed), 57 - 13 * Math.sin(tau * speed) * (1 - speed)];
    const arm = mix(12, 31, ease(Math.min(1, time * 4)));
    const dx = Math.cos(angle) * arm, dy = Math.sin(angle) * arm;
    return { center, ends:[[center[0]-dx, center[1]-dy], [center[0]+dx, center[1]+dy]] };
  }

  function drawClosing(progress) {
    const frame = resizeCanvas(closingCanvas);
    if (!frame) return;
    const {ctx,w,h} = frame;
    const ratio = Math.min(w/260,h/110);
    ctx.translate((w-260*ratio)/2,(h-110*ratio)/2);
    ctx.scale(ratio,ratio);
    ctx.lineCap = "round";
    const settle = Math.max(0,(progress-.64)/.36);
    const time = Math.min(1,progress/.85);

    ctx.strokeStyle=palette.strong;
    ctx.lineWidth=.85;
    for (let side=0;side<2;side++) {
      ctx.globalAlpha=(side ? .45 : .68)*(1-settle);
      ctx.beginPath();
      for (let sample=0;sample<=22;sample++) {
        const [x,y]=staffAt(time-(22-sample)*.012).ends[side];
        if (sample) ctx.lineTo(x,y); else ctx.moveTo(x,y);
      }
      ctx.stroke();
    }

    ctx.globalAlpha=.78*ease(settle);
    for (const offset of [-9,0,9]) {
      ctx.beginPath();
      ctx.moveTo(20,57+offset);
      ctx.bezierCurveTo(58,57+offset,83,33+offset,108,49+offset);
      ctx.bezierCurveTo(134,65+offset,149,67+offset/2,172,57+offset/2);
      ctx.stroke();
    }

    const staff=staffAt(time), [start,end]=staff.ends;
    ctx.globalAlpha=1;
    ctx.strokeStyle=palette.fg;
    ctx.lineWidth=1.65;
    ctx.beginPath(); ctx.moveTo(...start); ctx.lineTo(...end); ctx.stroke();
    ctx.fillStyle=palette.fg;
    for (const point of [start,staff.center,end]) {
      ctx.beginPath(); ctx.arc(...point,point===staff.center ? 1.5 : 2.5,0,tau); ctx.fill();
    }
  }

  function playClosing() {
    if (!motion || !closingVisible || closingFrame || closingProgress >= 1 || document.hidden) return;
    const start=performance.now() - closingProgress*closingDuration;
    closingFrame=requestAnimationFrame(function tick(now) {
      closingProgress=Math.min(1,(now-start)/closingDuration);
      drawClosing(closingProgress);
      closingFrame=closingProgress<1 ? requestAnimationFrame(tick) : 0;
    });
  }

  function updateClosingVisibility(ratio) {
    if (ratio >= .72) {
      closingVisible=true;
      playClosing();
    } else if (ratio < .08) {
      closingVisible=false;
      if (closingProgress < 1) {
        cancelAnimationFrame(closingFrame);
        closingFrame=0;
        closingProgress=0;
        drawClosing(0);
      }
    }
  }

  function ellipse(cx,cy,rx,ry,angle=0) {
    const cos=Math.cos(angle), sin=Math.sin(angle);
    return Array.from({length:97}, (_,i) => {
      const t=i/96*tau, x=Math.cos(t)*rx,y=Math.sin(t)*ry;
      return [cx+x*cos-y*sin,cy+x*sin+y*cos];
    });
  }

  function perimeter(corners) {
    return Array.from({length:97}, (_,i) => {
      const side=Math.min(3,Math.floor(i/24));
      return lerpPoint(corners[side],corners[(side+1)%4],(i-side*24)/24);
    });
  }

  function makeArt() {
    globe=[
      ellipse(236,192,105,105),
      ellipse(236,192,75,105,-.24),
      ellipse(236,192,38,105,-.24),
      ellipse(236,192,103,42,-.22),
      ellipse(236,192,104,72,-.22),
      ellipse(236,192,151,35,-.42),
      ellipse(236,192,164,45,-.42),
      ellipse(236,192,178,54,-.42),
      ellipse(236,192,190,66,-.42)
    ];
    stack=globe.map((_,i) => {
      const y=275-i*19, left=118+i*5, right=357-i*4;
      return perimeter([[right,y-12],[right-31,y],[left,y],[left+30,y-12]]);
    });
  }

  function drawGeometry(now) {
    const frame=resizeCanvas(geometry); if(!frame) return;
    const {ctx,w,h}=frame;
    const ratio=Math.min(w/480,h/392);
    ctx.translate((w-480*ratio)/2,(h-392*ratio)/2);
    ctx.scale(ratio,ratio);
    const enter = !motion || !born ? 1 : Math.min(1,(now-born)/640);
    ctx.lineWidth=1;
    for (let i=0;i<globe.length;i++) {
      const points=globe[i], count=Math.floor(96*ease(enter));
      ctx.strokeStyle = i === 0 || i === 5 || shape > .78 && i > 5 ? palette.fg : palette.strong;
      ctx.globalAlpha = i === 5 ? .96 : i > 5 ? .72 : .96;
      ctx.beginPath();
      for (let j=0;j<=count;j++) {
        const [x,y]=lerpPoint(points[j],stack[i][j],shape);
        if (!j) ctx.moveTo(x,y); else ctx.lineTo(x,y);
      }
      ctx.stroke();
    }
    ctx.strokeStyle=palette.strong;
    ctx.globalAlpha=.9*enter;
    [[47,48],[433,48],[47,337],[433,337]].forEach(([x,y]) => {
      ctx.beginPath(); ctx.moveTo(x-5,y); ctx.lineTo(x+5,y); ctx.moveTo(x,y-5); ctx.lineTo(x,y+5); ctx.stroke();
    });
    ctx.fillStyle=palette.fg;
    for (let i=0;i<3;i++) {
      const time=motion ? now/5200 : .36;
      const p=Math.floor(((time+i*.31)%1)*96);
      const [x,y]=lerpPoint(globe[5+i][p],stack[5+i][p],shape);
      ctx.globalAlpha=(i ? .53 : .98) * enter;
      ctx.beginPath(); ctx.arc(x,y,i ? 2 : 3.5,0,tau); ctx.fill();
    }
    ctx.globalAlpha=1;
  }

  function runGeometry() {
    if (geomFrame || !motion || !geometryVisible || reportData.hidden || document.hidden) return;
    geomFrame=requestAnimationFrame(function tick(now){
      geomFrame=0;
      if (reportData.hidden || !motion || document.hidden) return;
      if (geomStart) {
        const n=Math.min(1,(now-geomStart)/530);
        shape=mix(shapeFrom,targetShape,ease(n));
        if (n===1) geomStart=0;
      }
      drawGeometry(now);
      runGeometry();
    });
  }

  function updateStory(item, animate=true) {
    const previousShape=shape;
    story=item;
    targetShape=item === "books" ? 1 : 0;
    const setCopy = () => {
      get("story-word").textContent = item === "books" ? t("likeBooks") : t("aroundEarth");
      get("story-number").textContent = item === "books" ? bookDisplay : orbitDisplay;
      get("story-unit").textContent = item === "books" ? t("novels") : t("laps");
      get("story-scale").textContent = item === "books" ? t("bookScale") : t("distanceScale");
      get("visual-caption").textContent = item === "books" ? nf.format(bookNumber) + t("booksUnit") : nf.format(Math.round(distance)) + " km";
    };
    const display = get("story-display");
    if (animate && motion && typeof display.animate === "function") {
      display.getAnimations().forEach(animation=>animation.cancel());
      setCopy();
      display.animate([{opacity:.25,transform:"translateY(5px)"},{opacity:1,transform:"translateY(0)"}],{duration:245,easing:"cubic-bezier(.22,1,.36,1)"});
    } else setCopy();
    get("story-switch").style.setProperty("--choice",String(targetShape));
    document.querySelectorAll("[data-story]").forEach(button => button.setAttribute("aria-pressed",String(button.dataset.story===item)));
    shapeFrom=previousShape;
    geomStart=performance.now();
    if (animate && motion) runGeometry();
    else { shape=targetShape; geomStart=0; drawGeometry(performance.now()); }
  }

  function paintTotals(progress) {
    get("tokens").textContent=formatTokens(stats.tokens*progress);
    get("days").textContent=nf.format(Math.round(stats.days*progress));
    get("records").textContent=nf.format(Math.round(stats.records*progress));
  }

  function animateTotals() {
    cancelAnimationFrame(totalsFrame);
    if (!motion) return paintTotals(1);
    const start=performance.now();
    totalsFrame=requestAnimationFrame(function tick(now) {
      const time=Math.min(1,(now-start)/650);
      paintTotals(ease(time));
      totalsFrame=time<1 ? requestAnimationFrame(tick) : 0;
    });
  }

  function monthlyValues(key) {
    const max=Math.max(1,...months.map(m=>m[key]));
    return months.map(m=>m.records ? m[key]/max : null);
  }

  function chartValues(now) {
    const fraction=motion && chartStart ? ease(Math.min(1,(now-chartStart)/420)) : 1;
    return scaleTo.map((item,i)=>item===null ? null : mix(scaleFrom[i] ?? item,item,fraction));
  }

  function cursorAt(now) {
    const fraction = motion && cursorStart ? ease(Math.min(1, (now-cursorStart)/220)) : 1;
    return mix(cursorFrom, cursorTo, fraction);
  }

  function drawChart(now) {
    const frame=resizeCanvas(plot); if(!frame || !scaleTo.length) return;
    const {ctx,w,h}=frame, high=22, low=h-33, stride=w/12;
    const points=chartValues(now).map((value,index)=>value===null ? null : [(index+.5)*stride,low-value*(low-high)]);
    ctx.lineWidth=1;
    ctx.strokeStyle=palette.border;
    for (let i=0;i<4;i++) {
      const y=mix(high,low,i/3);
      ctx.beginPath(); ctx.moveTo(0,y+.5); ctx.lineTo(w,y+.5); ctx.stroke();
    }
    const position=cursorAt(now), first=Math.floor(position), fraction=position-first;
    const left=points[first], right=points[Math.min(first+1,points.length-1)];
    const current=left && right ? lerpPoint(left,right,fraction) : points[chosenMonth];
    const cursorX=(position+.5)*stride;
    ctx.setLineDash([3,5]);
    ctx.strokeStyle=palette.strong;
    ctx.beginPath(); ctx.moveTo(cursorX,high); ctx.lineTo(cursorX,low+3); ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle=palette.fg;
    ctx.lineWidth=1.6;
    ctx.beginPath();
    let previous=null;
    for (const point of points) {
      if (!point) { previous=null; continue; }
      const [x,y]=point;
      if (previous) {
        const [px,py]=previous;
        ctx.bezierCurveTo((px+x)/2,py,(px+x)/2,y,x,y);
      } else ctx.moveTo(x,y);
      previous=point;
    }
    ctx.stroke();
    ctx.fillStyle=palette.strong;
    for (const point of points) {
      if (!point) continue;
      ctx.beginPath(); ctx.arc(point[0],point[1],1.9,0,tau); ctx.fill();
    }
    if (current) {
      ctx.fillStyle=palette.fg;
      ctx.beginPath(); ctx.arc(current[0],current[1],4,0,tau); ctx.fill();
    }
  }

  function animateChart() {
    cancelAnimationFrame(chartFrame);
    if (!motion) return drawChart(performance.now());
    chartFrame=requestAnimationFrame(function tick(now) {
      drawChart(now);
      chartFrame=now < Math.max(chartStart+420,cursorStart+220) ? requestAnimationFrame(tick) : 0;
    });
  }

  function monthText(index) {
    const month=months[index];
    if (!month.records) return t("noMonth");
    return metric === "records" ? nf.format(month.records) + t("recordUnit") : formatTokens(month.tokens) + " Token";
  }

  function updateSelection(index, announce=true) {
    if (chosenMonth !== index) {
      const now=performance.now();
      cursorFrom=cursorAt(now); cursorTo=index; cursorStart=now;
      if (motion) {
        get("month-value").animate([{opacity:.25,transform:"translateY(2px)"},{opacity:1,transform:"none"}],{duration:180});
        animateChart();
      }
    }
    chosenMonth=index;
    get("month-label").textContent=monthLabel(index);
    get("month-value").textContent=monthText(index);
    get("month-value").parentElement.setAttribute("aria-live",announce?"polite":"off");
    [...get("month-select").children].forEach((button,j)=>{
      button.setAttribute("aria-pressed",String(index===j));
      button.setAttribute("aria-label",monthLabel(j)+", "+monthText(j));
    });
    if (!chartFrame) drawChart(performance.now());
  }

  function setMetric(next, animate=true) {
    const now=performance.now();
    scaleFrom=scaleTo.length ? chartValues(now) : monthlyValues(next).map(()=>0);
    scaleTo=monthlyValues(next);
    metric=next;
    chartStart=animate ? now : 0;
    get("metric-switch").style.setProperty("--choice",metric==="tokens" ? "0" : "1");
    document.querySelectorAll("[data-metric]").forEach(button=>button.setAttribute("aria-pressed",String(button.dataset.metric===metric)));
    updateSelection(chosenMonth,false);
    if (animate) animateChart(); else drawChart(now);
  }

  function stopFrames() {
    [geomFrame,chartFrame,totalsFrame,closingFrame].forEach(cancelAnimationFrame);
    geomFrame=chartFrame=totalsFrame=closingFrame=0;
  }


    for (let month=0;month<months.length;month++) {
      const button=document.createElement("button");
      button.type="button";button.textContent=monthLabel(month);
      if (!months[month].records) button.classList.add("missing");
      button.addEventListener("click",()=>updateSelection(month));
      button.addEventListener("focus",()=>updateSelection(month));
      button.addEventListener("pointerenter",()=>updateSelection(month,false));
      get("month-select").append(button);
    }
    const maxHour=Math.max(1,...data.hours);
    if(data.period!==null) {
      get("peak-period").textContent=(chinese?["凌晨","上午","下午","晚间"]:["Overnight","Morning","Afternoon","Evening"])[data.period];
      get("peak-share").textContent=data.share+"%";
    }
    data.hours.forEach((count,hour)=>{
      const label=String(hour).padStart(2,"0")+":00, "+nf.format(count)+t("recordUnit");
      const button=document.createElement("button");
      button.type="button";button.className="hour";button.setAttribute("aria-label",label);
      const fill=document.createElement("i");
      fill.style.setProperty("--height",String(Math.max(.02,count/maxHour)));
      button.append(fill);
      const select=()=>{
        get("hour-reading").textContent=label;
        [...get("hours").children].forEach((item,index)=>item.setAttribute("aria-pressed",String(index===hour)));
      };
      button.addEventListener("click",select);
      button.addEventListener("focus",select);
      button.addEventListener("pointerenter",select);
      get("hours").append(button);
      if(count===maxHour && !get("hour-reading").textContent) select();
    });
    const modelTotal=data.models.reduce((count,row)=>count+row.count,0);
    const modelRows=[...data.models];
    if (stats.records>modelTotal) modelRows.push({name:t("others"),count:stats.records-modelTotal});
    const maxModel=Math.max(...modelRows.map(row=>row.count));
    modelRows.forEach(({name,count},index)=>{
      const row=document.createElement("div");row.className="model";
      const label=document.createElement("span");label.className="model-name";label.textContent=name;
      const rail=document.createElement("span");rail.className="rail";rail.setAttribute("aria-hidden","true");
      const fill=document.createElement("i");fill.className="rail-fill";
      fill.style.setProperty("--share",count/maxModel*100+"%");
      fill.style.setProperty("--ink",88-index*18+"%");
      fill.style.setProperty("--delay",index*48+"ms");
      rail.append(fill);
      rail.addEventListener("animationend",event=>{
        if(event.animationName!=="rail-light") return;
        rail.dataset.played="yes";
        revealObserver?.unobserve(rail);
      });
      const value=document.createElement("strong");value.textContent=round(count/stats.records*100,1)+"%";
      row.append(label,rail,value);get("models").append(row);
    });
    document.querySelectorAll("[data-story]").forEach(button=>button.addEventListener("click",()=>{
      if(button.dataset.story!==story) updateStory(button.dataset.story);
    }));
    document.querySelectorAll("[data-metric]").forEach(button=>button.addEventListener("click",()=>{
      if(button.dataset.metric!==metric) setMetric(button.dataset.metric);
    }));
    function observeReveals() {
      revealObserver?.disconnect();
      stopFrames();
      closingVisible=false;
      geometryVisible=false;
      const closing=get("closing"),hours=get("hours"),totals=document.querySelector(".totals");
      const rails=[...get("models").querySelectorAll(".rail")];
      const canAnimate=motion && "IntersectionObserver" in window;
      closingProgress=canAnimate ? 0 : 1;
      shape=targetShape;
      drawClosing(closingProgress);drawChart(performance.now());drawGeometry(performance.now());
      closing.classList.toggle("in-view",!canAnimate);
      get("hours-panel").classList.toggle("in-view",!canAnimate);
      for(const rail of rails) {rail.classList.toggle("in-view",!canAnimate);delete rail.dataset.played;}
      if(!canAnimate) return;
      revealObserver=new IntersectionObserver(entries=>{
        for(const {target,intersectionRatio:ratio} of entries) {
          if(target===closingCanvas) updateClosingVisibility(ratio);
          else if(target===geometry) {
            geometryVisible=ratio>=.55;
            if(geometryVisible) runGeometry();else cancelAnimationFrame(geomFrame),geomFrame=0;
          } else if(target.classList.contains("rail")) {
            if(ratio>=.9) target.classList.add("in-view");
            else if(ratio<.08 && !target.dataset.played) target.classList.remove("in-view");
          } else if(target===closing && ratio>=.24) {
            closing.classList.add("in-view");revealObserver.unobserve(target);
          } else if(target===hours && ratio>=.72) {
            get("hours-panel").classList.add("in-view");revealObserver.unobserve(target);
          } else if(target===totals && ratio>=.72) {
            animateTotals();revealObserver.unobserve(target);
          }
        }
      },{threshold:[.08,.24,.55,.72,.9]});
      for(const target of [geometry,closing,closingCanvas,hours,totals,...rails]) revealObserver.observe(target);
    }
    window.addEventListener("resize",()=>{drawGeometry(performance.now());drawChart(performance.now());drawClosing(closingProgress);});
    document.addEventListener("visibilitychange",()=>{
      if(document.hidden) stopFrames();
      else {runGeometry();playClosing();}
    });
    window.addEventListener("pagehide",()=>{stopFrames();revealObserver?.disconnect();});
    window.addEventListener("pageshow",event=>{if(event.persisted) observeReveals();});
    root.classList.add("motion-ready");
    makeArt();
    paintTotals(1);
    updateStory("orbit",false);
    setMetric("tokens",false);
    motionUpdate=observeReveals;
    observeReveals();
  }
})();
