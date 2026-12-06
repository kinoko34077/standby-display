import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { inflateSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const html = String.raw`<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<main class="main-layout">
  <section class="date-panel">令和八年十月</section>
  <section class="clock-panel">
    <div class="block clock-block">
      <div class="time-line">
        <span id="clock-prefix" class="clock-prefix" aria-hidden="true" hidden></span><span id="hour">21</span><span class="colon">:</span><span id="minute">12</span><span class="clock-baseline-marker" aria-hidden="true"></span>
      </div>
    </div>
    <div id="seconds" class="seconds">:34</div>
  </section>
  <section class="extra-panel">晴 22℃</section>
</main>
<script type="module">
import { CLOCK_FONT_OPTIONS } from "/scripts/constants.mjs";
import { sanitizeSettings } from "/scripts/settings.mjs";
import { resolveClockTypography, centerClockInk } from "/scripts/render.mjs";

const params = new URLSearchParams(location.search);
const font = params.get("font") ?? "d7";
const hex = params.get("mode") === "hex";
const sizePercent = Number(params.get("size") ?? 100);
const letterSpacingEm = Number(params.get("tracking") ?? 0);
const settings = sanitizeSettings({clock:{font,sizePercent,letterSpacingEm}});
const option = CLOCK_FONT_OPTIONS.find(candidate => candidate.id === font);
if (!option) throw new Error("Unknown font " + font);
const typography = resolveClockTypography(settings);
const root = document.documentElement;
root.style.setProperty("--app-clock-font", typography.family);
root.style.setProperty("--app-clock-font-weight", String(typography.weight));
root.style.setProperty("--app-clock-size-scale", String(typography.sizeScale));
root.style.setProperty("--app-clock-letter-spacing", typography.letterSpacingEm + "em");
root.style.setProperty("--app-clock-secondary-letter-spacing", typography.secondaryLetterSpacingEm + "em");
root.style.setProperty("--app-clock-ink-shift-x", "0px");
root.style.setProperty("--app-clock-ink-shift-y", "0px");
root.style.setProperty("--app-clock-prefix-shift", "0px");
root.style.setProperty("--app-clock", "#70b8ff");
const prefix = document.getElementById("clock-prefix");
// Distinguish the REAL selected-font punctuation from blue main digits.
const probeStyle = document.createElement("style");
probeStyle.textContent = ".clock-prefix { color:#ff0000 !important; } .date-panel,.extra-panel { color:#000 !important; }";
document.head.appendChild(probeStyle);
if (hex) {
  prefix.hidden = false;
  prefix.textContent = ".";
  document.getElementById("hour").textContent = "80";
  document.querySelector(".colon").textContent = "";
  document.getElementById("minute").textContent = "00";
}
const fontName = typography.family.split(",")[0].trim();
const loaded = await document.fonts.load(typography.weight + ' 32px ' + fontName);
await document.fonts.ready;
centerClockInk(document);
await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
window.clockProbe = {
  ready: true,
  font,
  fontFaceCount: loaded.length,
  setPrefixVisible(value) {
    prefix.style.opacity = value ? "1" : "0";
  },
  checkAuxiliaryInvariance() {
    const anchor = selector => {
      const el = document.querySelector(selector), box = el.getBoundingClientRect(), css = getComputedStyle(el);
      return {x:box.x,y:box.y,width:box.width,height:box.height,fontSize:css.fontSize};
    };
    const before = [anchor(".date-panel"), anchor(".extra-panel")];
    const originalSeconds = anchor(".seconds");
    root.style.setProperty("--app-clock-size-scale", String(typography.sizeScale * 1.25));
    centerClockInk(document);
    const after = [anchor(".date-panel"), anchor(".extra-panel")];
    const changedSeconds = anchor(".seconds");
    root.style.setProperty("--app-clock-size-scale", String(typography.sizeScale));
    centerClockInk(document);
    return {before,after,originalSeconds,changedSeconds};
  },
  measure() {
    const rect = element => {
      const b = element.getBoundingClientRect();
      return {left:b.left,top:b.top,right:b.right,bottom:b.bottom,width:b.width,height:b.height};
    };
    return {
      font,
      hex,
      width: innerWidth,
      height: innerHeight,
      fontFaceCount: loaded.length,
      requestedScale: Number(getComputedStyle(document.querySelector(".clock-block")).getPropertyValue("--app-clock-size-scale")),
      effectiveScale: Number(getComputedStyle(document.querySelector(".clock-block")).getPropertyValue("--app-clock-effective-scale")),
      panel:rect(document.querySelector(".clock-panel")),
      line:rect(document.querySelector(".time-line")),
      seconds:rect(document.querySelector(".seconds")),
      prefix:rect(prefix),
      fontName,
    };
  },
};
</script>
</body></html>`;

function findBrowser() {
  for (const candidate of [
    process.env.CHROME_BIN,
    process.env.CHROMIUM_BIN,
    process.platform === "win32" ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" : undefined,
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ].filter(Boolean)) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    const which = spawnSync(process.platform === "win32" ? "where" : "which", [candidate], {encoding:"utf8"});
    if (which.status === 0) return which.stdout.trim().split(/\r?\n/)[0];
  }
  throw new Error("No Chrome/Chromium binary found; set CHROME_BIN");
}

const mime = ext => ({
  ".html":"text/html; charset=utf-8",
  ".css":"text/css; charset=utf-8",
  ".mjs":"text/javascript; charset=utf-8",
  ".js":"text/javascript; charset=utf-8",
  ".woff2":"font/woff2",
  ".ttf":"font/ttf",
})[ext] ?? "application/octet-stream";

async function serve() {
  const server = createServer((req, res) => {
    const requestPath = new URL(req.url, "http://localhost").pathname;
    if (requestPath === "/__clock_probe__") {
      res.writeHead(200, {"Content-Type":"text/html; charset=utf-8"});
      res.end(html);
      return;
    }
    const full = resolve(root, "." + requestPath);
    if (!full.startsWith(root + sep) || !existsSync(full) || !statSync(full).isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, {"Content-Type":mime(extname(full))});
    createReadStream(full).pipe(res);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {server, url:"http://127.0.0.1:" + server.address().port + "/__clock_probe__"};
}

async function inspectChrome(temp) {
  const path = join(temp, "DevToolsActivePort");
  // The Actions Ubuntu image may need substantially more than 16s to start
  // Chrome in a fresh profile. Keep polling while the process is alive.
  for (let i=0;i<600;i++) {
    try {
      const content = await readFile(path, "utf8");
      const port = Number(content.split("\n")[0]);
      const response = await fetch("http://127.0.0.1:" + port + "/json");
      if (response.ok) {
        const targets = await response.json();
        const page = targets.find(target => target.type === "page");
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw new Error("Chrome debugging endpoint failed to start");
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timeout);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
    });
  }
  async call(method, params={}, timeoutMs=20000) {
    const id=this.nextId++;
    return new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>{
        this.pending.delete(id);
        reject(new Error("CDP timeout: "+method));
      },timeoutMs);
      this.pending.set(id,{resolve,reject,timeout});
      this.ws.send(JSON.stringify({id,method,params}));
    });
  }
  async eval(expr, timeoutMs=20000) {
    const result=await this.call("Runtime.evaluate",{
      expression:expr, awaitPromise:true, returnByValue:true,
    }, timeoutMs);
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result?.value;
  }
}

function png(data) {
  const bytes=Buffer.from(data,"base64");
  if (bytes.subarray(0,8).toString("hex")!=="89504e470d0a1a0a") throw Error("Bad PNG signature");
  let offset=8,width=0,height=0,channels=0,depth=0;
  const idat=[];
  while(offset<bytes.length){
    const length=bytes.readUInt32BE(offset); offset+=4;
    const type=bytes.toString("ascii",offset,offset+4); offset+=4;
    const value=bytes.subarray(offset,offset+length); offset+=length+4;
    if(type==="IHDR"){
      width=value.readUInt32BE(0);height=value.readUInt32BE(4);
      depth=value[8]; channels=value[9]===6?4:value[9]===2?3:0;
    }else if(type==="IDAT") idat.push(value);
    else if(type==="IEND") break;
  }
  if(depth!==8||!channels) throw Error("Unsupported PNG pixel format");
  const raw=inflateSync(Buffer.concat(idat));
  const stride=width*channels;
  const rgba=Buffer.alloc(width*height*4);
  let pos=0,prev=Buffer.alloc(stride);
  const paeth=(a,b,c)=>{
    const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);
    return pa<=pb&&pa<=pc?a:pb<=pc?b:c;
  };
  for(let y=0;y<height;y++){
    const filter=raw[pos++];
    const row=Buffer.from(raw.subarray(pos,pos+stride));pos+=stride;
    for(let x=0;x<stride;x++){
      const a=x>=channels?row[x-channels]:0;
      const b=prev[x];const c=x>=channels?prev[x-channels]:0;
      const v=filter===0?0:filter===1?a:filter===2?b:filter===3?Math.floor((a+b)/2):filter===4?paeth(a,b,c):null;
      if(v===null) throw Error("Bad PNG filter");
      row[x]=(row[x]+v)&255;
    }
    for(let x=0;x<width;x++){
      const src=x*channels,dst=(y*width+x)*4;
      rgba[dst]=row[src];rgba[dst+1]=row[src+1];rgba[dst+2]=row[src+2];rgba[dst+3]=channels===4?row[src+3]:255;
    }
    prev=row;
  }
  return {width,height,rgba};
}

function sampleClock(picture,line) {
  // Restrict ink detection to the primary line. Secondary seconds are
  // absolutely positioned just below it and must not bias the center check.
  const y0=Math.max(0,Math.floor(line.top));
  const y1=Math.min(picture.height-1,Math.ceil(line.bottom)-1);
  let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
  const pixels=new Set();
  for(let y=y0;y<=y1;y++) for(let x=0;x<picture.width;x++){
    const i=(y*picture.width+x)*4;
    const r=picture.rgba[i],g=picture.rgba[i+1],b=picture.rgba[i+2];
    if(r>=45 && r<190 && g>r+35 && b>g+30 && b>170){
      left=Math.min(left,x);
      right=Math.max(right,x);
      top=Math.min(top,y);
      bottom=Math.max(bottom,y);
      pixels.add(y*picture.width+x);
    }
  }
  if(left===Infinity) throw new Error("No visible clock ink in screenshot");
  return {left,right,top,bottom,pixels};
}
function samplePrefix(picture,line) {
  const y0=Math.max(0,Math.floor(line.top));
  const y1=Math.min(picture.height-1,Math.ceil(line.bottom)-1);
  let left=Infinity,right=-Infinity,count=0;
  const pixels=new Set();
  for(let y=y0;y<=y1;y++) for(let x=0;x<picture.width;x++){
    const i=(y*picture.width+x)*4;
    const r=picture.rgba[i],g=picture.rgba[i+1],b=picture.rgba[i+2];
    if(r>190 && g<100 && b<100){
      left=Math.min(left,x);
      right=Math.max(right,x);
      pixels.add(y*picture.width+x);
      count++;
    }
  }
  return left===Infinity ? null : {left,right,count,pixels};
}
async function sleep(ms) {return new Promise(r=>setTimeout(r,ms));}
async function waitProbe(client,font) {
  for(let i=0;i<200;i++){
    try {
      const value=await client.eval('window.clockProbe?.ready && window.clockProbe.font === '+JSON.stringify(font)+' ? window.clockProbe.measure() : null',8000);
      if(value) return value;
    }catch{}
    await sleep(100);
  }
  throw new Error("Clock probe did not become ready for "+font);
}
function assert(condition,message) {if(!condition) throw Error(message);}
const cases=[];
for(const font of ["d7","dseg7-modern","dseg7-classic-mini-bold","rajdhani","mono"])
  for(const viewport of [
    {width:320,height:568},{width:360,height:640},
    {width:375,height:812},{width:390,height:844},
    {width:430,height:932},{width:768,height:1024},
    {width:844,height:390},{width:1100,height:650},
    {width:1440,height:900},{width:1920,height:1080},
  ])
    for(const mode of ["civil","hex"])
      cases.push({font,viewport,mode,size:100,tracking:0});
for(const tracking of [-0.2,0.2])
  for(const viewport of [{width:390,height:844},{width:1100,height:650}])
    cases.push({font:"d7",viewport,mode:"hex",size:120,tracking});
for(const font of ["d7","dseg7-modern","dseg7-classic-mini-bold","rajdhani","mono"])
  cases.push({font,viewport:{width:390,height:844},mode:"hex",size:140,tracking:0});

const artifactDir=join(root,".clock-visual-artifacts");
await mkdir(artifactDir,{recursive:true});
const {server,url}=await serve();
const temp=await mkdtemp(join(tmpdir(),"standby-visual-ci-"));
const browser=spawn(findBrowser(),[
  "--headless=new","--no-sandbox","--disable-gpu","--disable-dev-shm-usage",
  "--no-first-run","--no-default-browser-check","--hide-scrollbars",
  "--remote-allow-origins=*","--remote-debugging-port=0",
  "--user-data-dir="+temp,"about:blank",
],{stdio:["ignore","ignore","pipe"]});
let chromeStderr="";
browser.stderr?.on("data",chunk=>{
  chromeStderr=(chromeStderr+chunk.toString()).slice(-5000);
});
let failed=0;
let client=null;
try{
  const wsUrl=await inspectChrome(temp).catch(error=>{
    throw new Error(error.message+" (Chrome exited="+browser.exitCode+") "+chromeStderr);
  });
  const ws=new WebSocket(wsUrl);
  await new Promise((resolve,reject)=>{
    ws.addEventListener("open",resolve,{once:true});
    ws.addEventListener("error",reject,{once:true});
  });
  client=new CDP(ws);
  await client.call("Page.enable");
  await client.call("Runtime.enable");
  // Observe the existing external Digital-7 path, without changing loading,
  // request policy, geometry thresholds or required font-face assertions.
  const fontRequests = new Map();
  const reported = new Set();
  const reportFontNetwork = (detail) => {
    const key = JSON.stringify(detail);
    if (!reported.has(key)) {
      reported.add(key);
      console.log("DIGITAL7 NETWORK", key);
    }
  };
  ws.addEventListener("message", event => {
    const {method, params = {}} = JSON.parse(event.data);
    if (method === "Network.requestWillBeSent") {
      let requestUrl;
      try { requestUrl = new URL(params.request.url); } catch { return; }
      if (requestUrl.hostname === "fonts.cdnfonts.com" &&
          (requestUrl.pathname === "/css/digital-7-mono" ||
           requestUrl.pathname.startsWith("/s/17796/"))) {
        fontRequests.set(params.requestId, requestUrl.pathname);
        reportFontNetwork({path:requestUrl.pathname, event:"request"});
      }
    } else if (method === "Network.responseReceived" || method === "Network.loadingFailed") {
      const path = fontRequests.get(params.requestId);
      if (!path) return;
      if (method === "Network.responseReceived") {
        reportFontNetwork({path, event:"response", status:params.response.status,
          mime:params.response.mimeType, fromDiskCache:params.response.fromDiskCache});
      } else {
        reportFontNetwork({path, event:"failed", error:params.errorText,
          blockedReason:params.blockedReason, corsError:params.corsErrorStatus?.corsError});
        fontRequests.delete(params.requestId);
      }
    } else if (method === "Network.loadingFinished") {
      fontRequests.delete(params.requestId);
    }
  });
  await client.call("Network.enable");
  for(const scenario of cases){
    const {font,viewport,mode,size,tracking}=scenario;
    const ident=font+" "+viewport.width+"x"+viewport.height+" "+mode+" size="+size+" tracking="+tracking;
    const captureKey=[font,viewport.width+"x"+viewport.height,mode,"size"+size,"tracking"+tracking].join("-");
    try{
      await client.call("Emulation.setDeviceMetricsOverride",{
        width:viewport.width,height:viewport.height,deviceScaleFactor:1,mobile:true,
      });
      const target=url+"?"+new URLSearchParams({font,mode,size,tracking});
      await client.call("Page.navigate",{url:target});
      const data=await waitProbe(client,font);
      assert(data.width===viewport.width && data.height===viewport.height,"Viewport emulation mismatch");
      assert(data.fontFaceCount>0,"Expected font was not loaded: "+data.fontName);
      assert(Math.abs(data.requestedScale-data.effectiveScale)<0.00001,
        "Window resized the user's selected scale: "+JSON.stringify({
          requested:data.requestedScale,effective:data.effectiveScale,viewport
        }));
      if(size===100 && tracking===0 && mode==="civil"){
        const ancillary=await client.eval("window.clockProbe.checkAuxiliaryInvariance()");
        const dist=(v,w)=>Math.abs(v-w);
        for(const key of ["width","height","fontSize"]) {
          assert(ancillary.originalSeconds[key]===ancillary.changedSeconds[key],
            "Secondary seconds unexpectedly resized with main clock scale: "+JSON.stringify(ancillary));
        }
        for(let i=0;i<ancillary.before.length;i++){
          for(const key of ["x","y","width","height"]) {
            assert(dist(ancillary.before[i][key],ancillary.after[i][key])<0.02,
              "Supplementary UI "+i+" "+key+" unexpectedly changed with clock scale: "+JSON.stringify(ancillary));
          }
          assert(ancillary.before[i].fontSize===ancillary.after[i].fontSize,
            "Supplementary UI font-size changed with clock scale");
        }
      }
      await client.eval("window.clockProbe.setPrefixVisible(false)");
      const hiddenCapture=await client.call("Page.captureScreenshot",{format:"png",captureBeyondViewport:false});
      const hidden=png(hiddenCapture.data);
      if(size===100 && tracking===0 && mode==="civil") {
        await writeFile(join(artifactDir,captureKey+"-digits.png"),Buffer.from(hiddenCapture.data,"base64"));
      }
      const base=sampleClock(hidden,data.line);
      const center=(base.left+base.right)/2;
      const error=center-data.width/2;
      const yCenter=(base.top+base.bottom)/2;
      const yError=yCenter-data.height/2;
      assert(Math.abs(yError)<=Math.max(4,0.006*data.height),
        "Painted main glyph Y center error="+yError.toFixed(2)+"px "+JSON.stringify({inkY:[base.top,base.bottom],line:data.line}));
      assert(
        Math.abs(error)<=Math.max(4,0.003*data.width),
        "Visible glyph center error="+error.toFixed(2)+"px "+
          JSON.stringify({panel:data.panel,line:data.line,ink:[base.left,base.right]}),
      );
      const deltaSeconds=Math.abs(data.seconds.right-data.line.right);
      assert(deltaSeconds<=5,"Secondary seconds right-edge drift="+deltaSeconds.toFixed(2)+"px");
      // Secondary seconds attach to actual digit ink, not the lower
      // line-box; no extra margin may push them further down.
      const secondsGap=data.seconds.top-(base.bottom+1);
      assert(Math.abs(secondsGap)<=6,
        "Secondary seconds drift below visible glyph ink="+secondsGap.toFixed(2)+"px");
      if(mode==="hex"){
        await client.eval("window.clockProbe.setPrefixVisible(true)");
        const visibleCapture=await client.call("Page.captureScreenshot",{format:"png",captureBeyondViewport:false});
        const visible=png(visibleCapture.data);
        await writeFile(join(artifactDir,captureKey+"-period.png"),Buffer.from(visibleCapture.data,"base64"));
        const period=samplePrefix(visible,data.line);
        if(size===100) assert(period,"Normal-size real period ink is not visible");
        if(period){
          let actualOverlap=0;
          for(const pixel of period.pixels) if(base.pixels.has(pixel)) actualOverlap++;
          assert(actualOverlap===0,
            "Period ink covers painted digit ink (not empty font padding): "+actualOverlap+" pixels");
          if(size===100) assert(period.left>=1 && base.left>=1 && base.right<data.width-1 &&
            base.top>=1 && base.bottom<data.height-1,
            "Normal zoom painted clock ink is clipped: "+JSON.stringify({period,ink:[base.left,base.right],width:data.width}));
          const gap=base.left-period.right-1;
          console.log("PERIOD GLYPH GAP",ident,gap,JSON.stringify({font,periodLeft:period.left,periodRight:period.right,inkLeft:base.left}));
          if(size===100 || (base.left>0 && base.right<data.width-1)) assert(
            gap>=0 && gap<=Math.max(3,Math.ceil(0.005*data.width)),
            "Period visible gap="+gap+"px "+JSON.stringify({line:data.line,inkLeft:base.left,periodRight:period.right}),
          );
        }else console.log("USER-SELECTED ZOOM: period extends beyond viewport",ident);
      }
      console.log("PASS",ident,"ink-center-x="+error.toFixed(2)+"px","ink-center-y="+yError.toFixed(2)+"px");
    }catch(e){
      failed++;console.error("FAIL",ident,e.message);
    }
  }
  // A separate real-entry test deliberately denies external font delivery
  // and injects recoverable API failures. It cannot count as original-font
  // geometry coverage; the existing exact-face assertions above remain.
  try {
    await client.call("Network.enable");
    await client.call("Network.setCacheDisabled",{cacheDisabled:true});
    await client.call("Network.setBlockedURLs",{urls:["*fonts.cdnfonts.com/*","*unpkg.com/*"]});
    const setup = await client.call("Page.addScriptToEvaluateOnNewDocument",{source:`
      (() => {
        const realNow=Date.now.bind(Date), nativeFetch=window.fetch.bind(window);
        const nativeInterval=window.setInterval.bind(window);
        window.probe={good:false,advance:0,periodic:{},fixedNow:null,dateReads:0,calendarCalls:0};
        Date.now=()=>window.probe.fixedNow??(realNow()+window.probe.advance);
        const realGetDay=Date.prototype.getDay;
        Date.prototype.getDay=function(){window.probe.dateReads++;return realGetDay.call(this);};
        Object.defineProperty(navigator,"geolocation",{configurable:true,value:{getCurrentPosition(success){success({coords:{latitude:35,longitude:139}});}}});
        if(navigator.serviceWorker) navigator.serviceWorker.register=async()=>({addEventListener(){}});
        window.setInterval=(fn,ms,...args)=>{
          if(ms===900000||ms===3600000) window.probe.periodic[ms]=()=>fn(...args);
          return nativeInterval(fn,ms,...args);
        };
        window.fetch=async(input,init)=>{
          const target=new URL(typeof input==="string"?input:input.url,location.href);
          if(target.hostname!=="api.kinotch.workers.dev")return nativeFetch(input,init);
          let data;
          if(target.pathname==="/v1/time") data={serverTime:window.probe.good?String(Date.now()):1e20};
          else if(target.pathname==="/v1/weather") data=window.probe.good?{temp:"21.4",weather:"Clear"}:{temp:null};
          else if(target.pathname==="/v1/calendar/rokuyo"){window.probe.calendarCalls++;data=[{rokuyo:"友引"}];}
          else if(target.pathname==="/v1/astronomy/moon") data={result:[{age:15}]};
          else return new Response("{}",{status:503});
          return new Response(JSON.stringify(data),{status:200,headers:{"Content-Type":"application/json"}});
        };
      })();
    `});
    await client.call("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await client.call("Page.navigate",{url:new URL("/index.html?clockfont=d7",url).href});
    async function waitFor(expr) {
      for(let i=0;i<100;i++){try{if(await client.eval(expr,4000))return;}catch{}await sleep(100);}
      throw Error("Recovery probe did not reach "+expr);
    }
    await waitFor('document.documentElement.dataset.clockMode==="modern" && document.getElementById("api-status")?.textContent.includes("天気：未取得") && document.getElementById("api-status").textContent.includes("端末時刻")');
    const snapshot='JSON.stringify([document.querySelector(".clock-panel"),document.querySelector(".settings-trigger-layer")].map(el=>{const r=el.getBoundingClientRect();return [r.x,r.y,r.width,r.height]}))';
    const before=await client.eval(snapshot);
    assert(await client.eval('/^\\d{2}$/.test(document.getElementById("hour").textContent) && document.getElementById("hour").textContent!=="88" && document.getElementById("weather").textContent.includes("--")'),"Degraded clock/weather invalid");
    const seconds=await client.eval('document.getElementById("seconds").textContent');
    await waitFor('document.getElementById("seconds").textContent!=='+JSON.stringify(seconds));
    assert(await client.eval('document.fonts.ready.then(()=>!Array.from(document.fonts).some(f=>f.family.replace(/^[\'"]|[\'"]$/g,"")==="Digital-7"&&f.status==="loaded"))'),"Original face unexpectedly loaded under blocked network");
    await client.eval('window.probe.good=true;window.probe.periodic[3600000]();window.probe.periodic[900000]();true');
    await waitFor('document.getElementById("weather").textContent==="☀21℃" && document.getElementById("api-status").textContent===""');
    assert(await client.eval(snapshot)===before,"Degradation/recovery moved clock or control container");
    await client.eval('window.probe.good=false;window.probe.advance=960000;window.probe.periodic[3600000]();window.probe.periodic[900000]();true');
    await waitFor('document.getElementById("api-status").textContent.includes("前回同期値") && document.getElementById("api-status").textContent.includes("前回値（更新失敗）")');
    assert(await client.eval('document.getElementById("weather").textContent==="☀21℃"'),"Last good weather was lost");
    assert(await client.eval(snapshot)===before,"Status changed layout");
    await client.eval('document.getElementById("settings-open").click();true');
    await waitFor('document.body.dataset.settingsOpen==="true"');
    await client.eval('document.getElementById("settings-close").click();true');
    await waitFor('document.body.dataset.settingsOpen==="false"');
    const capture=await client.call("Page.captureScreenshot",{format:"png",captureBeyondViewport:false});
    await writeFile(join(artifactDir,"api-and-font-degraded-entry.png"),Buffer.from(capture.data,"base64"));
    const line=await client.eval('(()=>{const r=document.querySelector(".time-line").getBoundingClientRect();return {top:r.top,bottom:r.bottom}})()');
    sampleClock(png(capture.data),line);
    console.log("PASS real-entry API degradation/recovery and font fallback (original face not claimed)");
    // Exercise the actual scheduled modern clock callback without waiting
    // for wall-clock minute/day boundaries. Existing API fixtures stay active.
    await client.eval('window.probe.fixedNow=new Date(2026,0,15,12,0,10,500).getTime();true');
    await waitFor('document.getElementById("hour").textContent==="12" && document.getElementById("minute").textContent==="00"');
    const oldSeconds=await client.eval('document.getElementById("seconds").textContent');
    await client.eval('window.probe.dateReads=0;window.probe.fixedNow+=1000;true');
    await waitFor('document.getElementById("seconds").textContent!=='+JSON.stringify(oldSeconds));
    const within=await client.eval('window.probe.dateReads');
    assert(within===0,"Same-minute tick recomputed the date: "+within);
    await client.eval('window.probe.dateReads=0;window.probe.fixedNow+=60000;true');
    await waitFor('document.getElementById("minute").textContent==="01"');
    const boundary=await client.eval('window.probe.dateReads');
    assert(boundary===1,"Minute boundary did not render exactly once: "+boundary);
    const oldDate=await client.eval('document.getElementById("wareki-line2").textContent');
    const oldCalendarCalls=await client.eval('window.probe.calendarCalls');
    await client.eval('window.probe.fixedNow+=86400000;true');
    await waitFor('document.getElementById("wareki-line2").textContent!=='+JSON.stringify(oldDate));
    await waitFor('window.probe.calendarCalls>'+oldCalendarCalls);
    console.log("PASS actual clock tick date reads",within,boundary,"and day rollover/calendar refresh");
    await client.call("Page.removeScriptToEvaluateOnNewDocument",{identifier:setup.identifier});
    await client.call("Network.setBlockedURLs",{urls:[]});
    await client.call("Network.setCacheDisabled",{cacheDisabled:false});
  }catch(e){
    failed++;console.error("FAIL real-entry API degradation/recovery and font fallback",e.message);
  }
  // Real settings interaction regression: background-random changes must not
  // unmount the inspector, and users must be able to close/reopen it.
  for (const viewport of [{width:390,height:844},{width:1100,height:650}]) {
    const ident="settings-random "+viewport.width+"x"+viewport.height;
    try {
      await client.call("Emulation.setDeviceMetricsOverride",{
        width:viewport.width,height:viewport.height,deviceScaleFactor:1,mobile:true,
      });
      await client.call("Page.navigate",{url:new URL("/index.html",url).href});
      // CDP Page.navigate can return while the previous document's JS context
      // still exists. Poll from the host so navigation invalidations are retried.
      let ready=false;
      for(let attempt=0;attempt<120;attempt++) {
        try {
          ready=Boolean(await client.eval('location.pathname === "/index.html" && document.readyState !== "loading" && document.getElementById("settings-overlay") && document.getElementById("settings-open")',3000));
          if(ready)break;
        }catch{}
        await sleep(100);
      }
      assert(ready,"Settings destination document did not become ready");
      const result=await client.eval(`(async () => {
        const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
        let overlay,entry;
        // Page.navigate returns before DOM parsing and module listener setup.
        for(let i=0;i<120;i++){
          overlay=document.getElementById("settings-overlay");
          entry=document.getElementById("settings-open");
          if(overlay && entry)break;
          await sleep(100);
        }
        if(!overlay || !entry)throw Error("Settings controls missing after navigation");
        for(let i=0;i<100 && overlay.hidden;i++){
          entry.click();
          if(!overlay.hidden)break;
          await sleep(100);
        }
        const snapshots=[];
        const snapshot=(phase)=>{
          const shell=document.querySelector(".settings-shell");
          snapshots.push({
            phase,hidden:overlay.hidden,display:getComputedStyle(overlay).display,
            shellWidth:shell.getBoundingClientRect().width,
            mobileBlur:getComputedStyle(shell).backdropFilter,
            state:document.body.dataset.settingsOpen,
            random:document.getElementById("setting-random-colors").checked,
            background:document.getElementById("setting-random-background").checked,
          });
        };
        snapshot("open");
        document.getElementById("settings-category-clock").click();
        await sleep(100);
        const edges=el=>{
          const r=el.getBoundingClientRect();
          return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};
        };
        const numericAlignment=["clock-size","clock-letter-spacing"].map(name=>{
          const input=document.getElementById("setting-"+name+"-value");
          const slider=document.getElementById("setting-"+name);
          const unit=input.parentElement.querySelector(".slider-unit");
          const range=document.createRange();
          range.selectNodeContents(unit);
          input.focus();
          const focused=document.activeElement===input;
          const outline=getComputedStyle(input).outlineStyle;
          input.blur();
          return {input:edges(input),unit:edges(unit),text:edges(range),
            slider:edges(slider),row:edges(input.closest(".control-row")),
            shell:edges(document.querySelector(".settings-shell")),focused,outline,
            unitText:unit.textContent,numberType:input.type};
        });
        document.getElementById("settings-category-color").click();
        document.getElementById("setting-random-colors").click();
        await sleep(100);
        snapshot("random");
        document.getElementById("setting-random-background").click();
        await sleep(100);
        snapshot("background");
        document.getElementById("settings-close").click();
        snapshot("close");
        document.getElementById("settings-open").click();
        snapshot("reopen");
        return {snapshots,numericAlignment};
      })()`);
      const {snapshots,numericAlignment}=result;
      const visible=x=>!x.hidden&&x.display!=="none"&&x.shellWidth>0&&x.state==="true";
      assert(snapshots.length===5 && visible(snapshots[0]) && visible(snapshots[1]) &&
        visible(snapshots[2]) && visible(snapshots[4]),"Settings disappeared: "+JSON.stringify(snapshots));
      assert(snapshots[3].hidden && snapshots[3].state==="false","Settings could not close");
      assert(snapshots[0].random!==snapshots[1].random &&
        snapshots[1].background!==snapshots[2].background,"Random control did not toggle");
      if(viewport.width<=800){
        assert(snapshots[2].mobileBlur==="none","Mobile fullscreen backdrop blur remains enabled");
      }
      const [size,spacing]=numericAlignment;
      assert(size.unitText==="%" && spacing.unitText==="em","Numeric units changed");
      const near=(a,b)=>Math.abs(a-b)<=1;
      assert(near(size.input.left,spacing.input.left) && near(size.input.right,spacing.input.right) &&
        near(size.unit.left,spacing.unit.left) && near(size.unit.right,spacing.unit.right) &&
        near(size.text.left,spacing.text.left),"Numeric boxes or units not aligned: "+JSON.stringify(numericAlignment));
      for(const x of numericAlignment){
        assert(x.numberType==="number" && x.focused && x.input.width>0 && x.input.height>0 && x.slider.width>0 &&
          x.text.width>0 && x.text.left>=x.unit.left-1 && x.text.right<=x.unit.right+1 &&
          x.input.left>=x.row.left-1 && x.unit.right<=x.row.right+1 &&
          x.input.left>=x.shell.left-1 && x.unit.right<=Math.min(x.shell.right,viewport.width)+1,
          "Numeric control clipped or not focusable: "+JSON.stringify(x));
      }
      console.log("PASS settings-numeric",viewport.width+"x"+viewport.height,JSON.stringify(numericAlignment));
      console.log("PASS",ident,"random toggles and close/reopen");
    }catch(error){
      failed++;console.error("FAIL",ident,error.message);
    }
  }
  ws.close();
}finally{
  browser.kill();
  server.close();
  for(let attempt=0;attempt<10;attempt++){
    try {
      await rm(temp,{recursive:true,force:true});
      break;
    } catch (error) {
      if(error?.code!=="ENOTEMPTY" || attempt===9) throw error;
      await sleep(100);
    }
  }
}
if(failed) {
  console.error("Browser geometry failures:",failed,"/",cases.length);
  process.exitCode=1;
}else console.log("Browser geometry PASS:",cases.length,"cases");
