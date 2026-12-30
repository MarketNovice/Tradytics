async function collectSwing(tools, cfg = {}) {
  // Read-only, run inside the authenticated connector orchestrator. No REST key, DB, orders or logging writes.
  const VERSION = "1.3.0";
  const P = "mcp__codex_apps__tradytics_b0ecb94eb71c_";
  const Q = "mcp__codex_apps__tradytics_b2d7cb5e3adc_59a33add_";
  const receipt = [];
  const maxCalls = Math.min(65, Math.max(5, cfg.maxCalls || 55));
  const maxPages = Math.min(12, Math.max(1, cfg.maxPages || 8));
  let calls = 0, quota = false;
  const finite = x => typeof x === "number" && Number.isFinite(x);
  const t = x => typeof x === "string" ? Date.parse(x) : NaN;
  const ET = new Intl.DateTimeFormat("en-CA", {timeZone:"America/New_York", year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
  const parts = x => Object.fromEntries(ET.formatToParts(new Date(x)).map(p=>[p.type,p.value]));
  const dateET = x => {const p=parts(x); return p.year+"-"+p.month+"-"+p.day};
  const minute = x => {const p=parts(x); return +p.hour*60 + +p.minute};
  const addDays = (d,n) => new Date(Date.parse(d+"T00:00:00Z")+n*86400000).toISOString().slice(0,10);
  const dte = (expiry,entry) => (Date.parse(expiry+"T00:00:00Z")-Date.parse(entry+"T00:00:00Z"))/86400000;
  const etInstant = (d,h,m) => {let x=Date.parse(d+"T"+String(h).padStart(2,"0")+":"+String(m).padStart(2,"0")+":00Z"); for(let i=0;i<2;i++){const p=parts(x);const local=Date.parse(p.year+"-"+p.month+"-"+p.day+"T"+p.hour+":"+p.minute+":00Z");x+=Date.parse(d+"T"+String(h).padStart(2,"0")+":"+String(m).padStart(2,"0")+":00Z")-local}return new Date(x).toISOString()};
  function decode(r) {
    if (!r || r.isError) throw Error("connector_error:"+(r?.content?.[0]?.text||"unknown").slice(0,220));
    const j=r.structuredContent?.data ? r.structuredContent : typeof r.text==="string"?JSON.parse(r.text):JSON.parse(r.content?.find(c=>c.type==="text")?.text||"null");
    if(!j || j.error || !j.data) throw Error("invalid_response:"+JSON.stringify(j?.error||j?.message||"missing data").slice(0,200));
    return j;
  }
  function rows(j) {
    const d=j.data, z=Array.isArray(d?.columns)?d:d?.rows;
    if(Array.isArray(d))return d;
    if(!Array.isArray(z?.columns)||!Array.isArray(z?.rows))throw Error("missing_table");
    return z.rows.map(r=>{if(!Array.isArray(r)||r.length!==z.columns.length)throw Error("row_width_mismatch");return Object.fromEntries(z.columns.map((k,i)=>[k,r[i]]))});
  }
  function cursor(j) {return j.next_cursor ?? j.data?.next_cursor ?? j.data?.rows?.next_cursor ?? null}
  function errorKind(e) {const s=String(e);if(/quota_exceeded|daily quota/i.test(s))return"quota";if(/401|403|authoriz|OPRA|permission|sign.in/i.test(s))return"authorization";if(/rate.limit|429/i.test(s))return"rate_limit";if(/no tool named|not found|unavailable|404|schema|invalid.argument|400/i.test(s))return"interface";if(/timeout|network|502|503|504|transient/i.test(s))return"transient";return"other"}
  async function request(label,endpoint,args,paidFirst=false) {
    const routes=[P,"mcp__Tradytics__",Q]; // Raw prints never fall back to the aggregated order feed.;
    const errors=[];
    for(const prefix of routes){
      const name=prefix+endpoint;
      if(typeof tools[name]!=="function" || (endpoint==="get_options_flow" && prefix===Q))continue;
      for(let attempt=1;attempt<=2;attempt++){
        if(quota || calls>=maxCalls)break;
        calls++;
        const start=new Date().toISOString();
        try {const j=decode(await tools[name](args));receipt.push({label,endpoint:name,args,attempt,status:"ok",retrievedAt:new Date().toISOString(),sourceAsOf:j.meta?.as_of??j.data?.time??null,session:j.meta?.date??j.data?.date??null});return j}
        catch(e){const kind=errorKind(e);errors.push(kind);receipt.push({label,endpoint:name,args,attempt,status:"error",kind,detail:String(e).slice(0,240),startedAt:start});if(kind==="quota"){quota=true;break}if(kind==="rate_limit"){quota=true;break}if(kind!=="transient")break}
      }
      // Do not switch identity/provider for entitlement denial or use the aggregated flow endpoint as a substitute.
      if(endpoint==="get_options_flow" || errors.includes("authorization") || quota)break;
    }
    receipt.push({label,status:"incomplete",reason:quota?"quota_or_rate_limit":calls>=maxCalls?"budget":errors.join(",")||"endpoint_unavailable"});
    return null;
  }
  async function pages(label,endpoint,args,paid=false,idField=null) {
    const all=[], seen=new Map(), cursors=new Set(), meta=[];let cur=null, complete=false, issued=0, duplicate=0, conflicts=0,error=null;
    for(let i=0;i<maxPages;i++){
      const j=await request(label,endpoint,{...args,...(cur?{cursor:cur}:{})},paid);
      if(!j){error="request_failed";break}
      issued++;meta.push(j.meta??{});
      let rr;
      try{rr=rows(j)}catch(e){error=String(e);break}
      for(const r of rr){
        if(idField && (r[idField]===null||r[idField]===undefined)){error="missing_id";continue}
        const k=idField?String(r[idField]):null;
        if(k!==null && seen.has(k)){duplicate++;if(JSON.stringify(seen.get(k))!==JSON.stringify(r))conflicts++;continue}
        if(k!==null)seen.set(k,r);all.push(r);
      }
      const next=cursor(j);
      if(!next){complete=!error&&!conflicts;break}
      if(cursors.has(next)){error="cursor_loop";break}
      cursors.add(next);cur=next;
    }
    return {rows:all,complete,pages:issued,duplicate,conflicts,error:error??(complete?null:"page_cap_or_budget"),meta};
  }
  function classify(rr, symbol, session, start, end) {
    const categories={call_bought:{count:0,premium:0},put_bought:{count:0,premium:0},call_sold:{count:0,premium:0},put_sold:{count:0,premium:0}};
    const excluded={complex:{count:0,premium:0},ambiguous:{count:0,premium:0},out_of_session:{count:0,premium:0},invalid:{count:0,premium:0}};
    const significant=[], grouped=new Map();
    function bump(box,p){box.count++;if(finite(p)&&p>=0)box.premium+=p}
    for(const r of rr){
      const p=r.premium_usd, ts=t(r.time), cond=String(r.condition??"").toLowerCase();
      if(r.symbol!==symbol || !Number.isFinite(ts) || dateET(ts)!==session || ts<t(start) || ts>t(end)){bump(excluded.out_of_session,p);continue}
      if(!finite(p)||p<=0){bump(excluded.invalid,p);continue}
      if(/complex|spread|multi.?leg/.test(cond)){bump(excluded.complex,p);continue}
      if(r.side_checked!==true || !["bought","sold"].includes(r.side) || !["call","put"].includes(r.type) || !finite(r.bid)||!finite(r.ask)||r.bid<0||r.ask<=0||r.ask<=r.bid){bump(excluded.ambiguous,p);continue}
      const k=r.type+"_"+r.side; bump(categories[k],p);
      const x={id:r.id,time:r.time,contract:r.contract,strike:r.strike,expiry:r.expiry,type:r.type,side:r.side,premium:p,kind:r.kind,size:r.size,oi:r.open_interest,volume:r.volume,bid:r.bid,ask:r.ask,delta:r.delta};
      significant.push(x);const gk=r.contract+":"+r.side;
      const g=grouped.get(gk)||{contract:r.contract,side:r.side,count:0,premium:0,size:0,reportedOI:r.open_interest,first:r.time,last:r.time};
      g.count++;g.premium+=p;g.size+=finite(r.size)?r.size:0;g.first=g.first<r.time?g.first:r.time;g.last=g.last>r.time?g.last:r.time;grouped.set(gk,g)
    }
    const denominator=Object.values(categories).reduce((a,b)=>a+b.premium,0);
    for(const b of Object.values(categories))b.share=denominator?b.premium/denominator:null;
    const inferredNet=categories.call_bought.premium+categories.put_sold.premium-categories.call_sold.premium-categories.put_bought.premium;
    return {categories,excluded,denominator,inferredNet,callBuyPutBuy:categories.put_bought.premium?categories.call_bought.premium/categories.put_bought.premium:null,significant:significant.sort((a,b)=>b.premium-a.premium).slice(0,8),repeated:[...grouped.values()].filter(g=>g.count>1).sort((a,b)=>b.premium-a.premium).slice(0,5)};
  }
  function checkContract(r,symbol,side,entry,reference,live) {
    const reasons=[];const days=dte(r.expiry,entry);
    if(!r.contract||!String(r.contract).startsWith(symbol)||r.type!==side)reasons.push("identity");
    if(!finite(days)||days<8||days>14)reasons.push("dte");
    if(!finite(r.open_interest)||r.open_interest<500)reasons.push("oi");
    if(!finite(r.delta)||Math.abs(r.delta)<0.30||Math.abs(r.delta)>0.65||(side==="call"?r.delta<=0:r.delta>=0))reasons.push("delta");
    const spread=finite(r.bid)&&finite(r.ask)&&r.bid>0&&r.ask>=r.bid?(r.ask-r.bid)/((r.ask+r.bid)/2):null;
    if(spread===null||spread>0.15)reasons.push("quote/spread");
    const maxLoss=finite(r.ask)&&r.ask>0?r.ask*100:null;
    if(maxLoss===null||maxLoss>2000)reasons.push("risk");
    const stamp=t(r.updated_at??r.quote_at??r.time), age=(t(reference)-stamp)/1000;
    if(!Number.isFinite(stamp))reasons.push("quote_timestamp");
    if(live&&(!finite(age)||age>120||age< -300||dateET(stamp)!==entry))reasons.push("stale_or_future_quote");
    return {...r,dteAtEntry:days,spread,maxLoss,quoteAgeSeconds:age,structuralPass:!reasons.length,executableQuote:live&&!reasons.length,reasons};
  }
  if(cfg.selfTest){
    const assert=(a,m)=>{if(!a)throw Error("test_failed:"+m)};
    const session="2026-12-24",start=etInstant(session,9,30),end=etInstant(session,13,0);
    assert(start==="2026-12-24T14:30:00.000Z","EST");
    assert(etInstant("2026-07-01",9,30)==="2026-07-01T13:30:00.000Z","EDT");
    const base={id:1,symbol:"MO",time:"2026-12-24T17:00:00Z",premium_usd:100,side_checked:true,side:"bought",type:"call",bid:1,ask:2,condition:null,contract:"MO1"};
    const cls=classify([base,{...base,id:2,condition:"complex"},{...base,id:3,side:"mid"},{...base,id:4,time:"2026-12-24T19:00:00Z"},{...base,id:5,side_checked:false},{...base,id:6,type:"put",side:"sold"}],"MO",session,start,end);
    assert(cls.denominator===200&&cls.excluded.complex.premium===100&&cls.excluded.ambiguous.count===2&&cls.excluded.out_of_session.count===1,"print exclusion");
    assert(cls.callBuyPutBuy===null,"zero denominator");
    const c={contract:"MO270108C00075000",type:"call",expiry:"2027-01-08",bid:2,ask:2.1,delta:.5,open_interest:500,updated_at:"2026-12-29T20:00:00Z"};
    assert(checkContract(c,"MO","call","2026-12-29","2026-12-29T20:01:00Z",true).executableQuote,"valid contract");
    assert(!checkContract({...c,open_interest:1},"MO","call","2026-12-29","2026-12-29T20:01:00Z",true).structuralPass,"server filter independent");
    assert(!checkContract(c,"MO","call","2026-12-29","2026-12-29T20:01:00Z",false).executableQuote,"historical nonexecutable");
    assert(!checkContract(c,"MO","call","2026-12-29","2026-12-29T20:05:00Z",true).structuralPass,"stale rejected");
    assert(rows({data:{columns:["id"],rows:[[1]]}})[0].id===1,"table");
    let simulatedCalls=0; const fake={
      [P+"get_options_flow"]:async args=>{simulatedCalls++;return {structuredContent:{data:{columns:["id"],rows:args.cursor?[[2],[3]]:[[1],[2]]},next_cursor:args.cursor?null:"page2"}}}
    };
    // Exercise production paginator with injected fake connector by replacing only the tools parameter.
    const realTools=tools; tools=fake;
    const pp=await pages("synthetic_pagination","get_options_flow",{symbol:"MO",date:"2026-12-24",limit:2},false,"id");
    tools=realTools;
    assert(pp.complete&&pp.rows.length===3&&pp.duplicate===1&&simulatedCalls===2,"pagination dedup");
    return {version:VERSION,selfTest:"PASS",assertions:10};
  }
  const status=await request("market_status","get_market",{view:"status"});
  if(!status||!Number.isFinite(t(status.data?.time??status.meta?.as_of)))return {version:VERSION,state:"blocked",reason:"market_status_unverified",calls,receipt};
  const reference=status.data.time??status.meta.as_of, today=dateET(t(reference)), live=status.data.open===true&&status.data.session==="regular";
  let session=today, entry=today;
  if(!live){
    const b=await pages("latest_completed_SPY","get_price_bars",{symbol:"SPY",timeframe:"1d",from:addDays(today,-10),to:reference,limit:20},true,"time");
    const dates=b.rows.map(r=>String(r.time??r.date??"").slice(0,10)).filter(d=>/^\d{4}-\d\d-\d\d$/.test(d)&&d<=today);
    if(!b.complete||!dates.length)return {version:VERSION,state:"blocked",reason:"completed_session_unverified",calls,receipt};
    session=dates.sort().pop();entry=status.data.next_open_at&&Number.isFinite(t(status.data.next_open_at))?dateET(t(status.data.next_open_at)):today;
  }
  const historical=live?{}:{date:session};
  const holidayTable=status.data.holidays; const holidayRows=holidayTable?.columns&&holidayTable?.rows?holidayTable.rows.map(r=>Object.fromEntries(holidayTable.columns.map((k,i)=>[k,r[i]]))):[];
  const holiday=holidayRows.find(r=>r.date===session); const early=cfg.historicalEarlyClose===true||holiday?.status==="early_close";
  const start=etInstant(session,9,30),end=live?reference:holiday?.close_at??etInstant(session,early?13:16,0);
  const context={};
  // Two concurrent requests at a time; no unbounded fan-out. Context and both directions precede candidate work.
  const jobs=[["indices","get_market",{view:"indices"}],["breadth","get_market",{view:"breadth"}],["sectors","get_market",{view:"sectors"}],["dealer","get_dealer_positioning",{view:"exposure",symbol:"SPX",greek:"gamma",limit:1,...historical}],["bullish","get_flow_summary",{view:"leaders",direction:"bullish",limit:15,...historical}],["bearish","get_flow_summary",{view:"leaders",direction:"bearish",limit:15,...historical}]];
  if(cfg.phase!=="candidate")for(let i=0;i<jobs.length;i+=2)await Promise.all(jobs.slice(i,i+2).map(async ([k,e,a])=>{const j=await request(k,e,a);if(j)context[k]=j}));
  let leaders=[];
  for(const k of ["bullish","bearish"])if(context[k])try{leaders.push(...rows(context[k]).map(r=>({...r,source:k}))) }catch(e){receipt.push({label:k,status:"incomplete",reason:String(e)})}
  // Ranking is a collection shortlist, NOT a trading score, and does not override APD or catalyst gates.
  const ranked=leaders.filter(r=>r.symbol&&finite(r.price)&&r.price>=5&&finite(r.net_premium_usd)&&r.net_premium_usd!==0&&finite(r.change_pct)).map(r=>({...r,bias:r.net_premium_usd>0?"call":"put",strategy:Math.sign(r.net_premium_usd)===Math.sign(r.change_pct)?"continuation":"divergence",collectionScore:Math.log1p(Math.abs(r.net_premium_usd)/1e6)*Math.max(.1,Math.min(4,r.premium_vs_average||.1))*(1+Math.min(5,Math.abs(r.change_pct))/5)})).sort((a,b)=>b.collectionScore-a.collectionScore);
  const candidates=cfg.phase==="candidate"?(cfg.candidates??[]).filter(r=>/^[A-Z][A-Z0-9.\-]{0,11}$/.test(r.symbol)&&["call","put"].includes(r.bias)).slice(0,1):[];
  if(cfg.phase!=="candidate")for(const test of [r=>r.bias==="call"&&r.strategy==="continuation",r=>r.bias==="put"&&r.strategy==="continuation",r=>r.strategy==="divergence",()=>true]){
    const r=ranked.find(r=>test(r)&&!candidates.some(c=>c.symbol===r.symbol));if(r&&candidates.length<3)candidates.push(r)
  }
  const output={version:VERSION,reference,session,entry,live,start,end,marketStatus:status.data,sessionCloseAssumption:live?"live provider time":holiday?.close_at?"provider holiday calendar":early?"verified early-close override":"standard close; verify official calendar for historical early-close exceptions",context:Object.fromEntries(Object.entries(context).map(([k,j])=>[k,k==="dealer"?{...j.data,rows:undefined,next_url:undefined}:j])),ranked,candidates:[],calls:0,receipt};
  if(cfg.phase==="context"){output.shortlist=candidates;output.calls=calls;output.state="context_handoff";output.coverage={marketContext:Object.keys(context),shortlist:candidates.length};return output}
  if(cfg.phase==="candidate"&&(!candidates.length||cfg.expectedSession!==session))return {...output,calls,state:"blocked",reason:"candidate_or_session_mismatch"};
  // One combined quote query, then acquire each selected candidate in stages, round robin.
  if(live&&candidates.length)output.quotes=await request("underlying_quotes","get_quotes",{symbol:candidates.map(c=>c.symbol).concat(["SPY","QQQ","IWM"]).join(",")},true);
  const states=candidates.map(c=>({leader:c,symbol:c.symbol,bias:c.bias}));
  if(live){
    let qr=[];try{if(output.quotes)qr=rows(output.quotes)}catch(e){receipt.push({label:"underlying_quotes",status:"incomplete",reason:String(e)})}
    output.underlyingQuoteChecks=states.map(s=>{const r=qr.find(x=>x.symbol===s.symbol);const stamp=t(r?.price_at??r?.updated_at),age=(t(output.quotes?.meta?.as_of??reference)-stamp)/1000;return {symbol:s.symbol,quote:r??null,ageSeconds:age,valid:!!r&&r.stale!==true&&r.session==="regular"&&finite(r.price)&&r.price>0&&Number.isFinite(stamp)&&dateET(stamp)===session&&age>=-5&&age<=120}});
  }
  for(const s of states){
    const a=live?{symbol:s.symbol,from:start,to:end,limit:100}:{symbol:s.symbol,date:session,limit:100};
    const p=await pages(s.symbol+":prints","get_options_flow",a,false,"id");
    s.flow={...classify(p.rows,s.symbol,session,start,end),coverage:{complete:p.complete,pages:p.pages,count:p.rows.length,duplicate:p.duplicate,conflicts:p.conflicts,error:p.error,meta:p.meta},endpoint:"raw-print",aggregateNet:s.leader.net_premium_usd??null,aggregateComparison:"Different coverage/classification may prevent reconciliation; do not equate eligible raw-print net with provider net."};
  }
  for(const s of states){
    const p=await pages(s.symbol+":chain","get_option_contracts",{view:"chain",symbol:s.symbol,type:s.bias,min_dte:Math.max(0,dte(addDays(entry,8),session)),max_dte:dte(addDays(entry,14),session),min_delta:.30,max_delta:.65,min_open_interest:500,max_price:20,limit:100,...historical},true,"contract");
    const checked=p.rows.map(r=>checkContract(r,s.symbol,s.bias,entry,reference,live));
    const good=checked.filter(r=>r.structuralPass).sort((a,b)=>a.spread-b.spread||b.open_interest-a.open_interest).slice(0,3);
    s.chain={coverage:{complete:p.complete,pages:p.pages,count:p.rows.length,error:p.error,meta:p.meta},accepted:good,rejected:checked.filter(r=>!r.structuralPass).length,rejectionReasons:checked.flatMap(r=>r.reasons).reduce((a,r)=>(a[r]=(a[r]||0)+1,a),{})};
    if(live&&good.length){
      const j=await request(s.symbol+":final_quote","get_option_contracts",{view:"contract",contract:good[0].contract},true);
      let r=null;
      if(j){try{r=rows(j)[0]}catch{r=j.data?.contract&&typeof j.data.contract==="string"?j.data:null}}
      // Do not reuse chain bid/ask to fill missing or stale single-contract snapshot fields.
      s.finalQuote=r?checkContract(r,s.symbol,s.bias,entry,j.meta?.as_of??reference,true):null;
    }
  }
  for(const s of states){
    const p=await pages(s.symbol+":intraday","get_price_bars",{symbol:s.symbol,timeframe:"5m",from:start,to:end,limit:100},true,"time");
    const rr=p.rows.filter(r=>Number.isFinite(t(r.time))&&dateET(t(r.time))===session&&t(r.time)>=t(start)&&t(r.time)<=t(end)&&[r.high,r.low,r.close].every(finite)).sort((a,b)=>t(a.time)-t(b.time));
    s.price={coverage:{complete:p.complete,pages:p.pages,count:rr.length,error:p.error},sessionHigh:rr.length?Math.max(...rr.map(r=>r.high)):null,sessionLow:rr.length?Math.min(...rr.map(r=>r.low)):null,lastBars:rr.slice(-12)};
    const daily=await pages(s.symbol+":daily","get_price_bars",{symbol:s.symbol,timeframe:"1d",from:addDays(session,-45),to:start,limit:100},true,"time");
    const dd=daily.rows.filter(r=>[r.high,r.low,r.close].every(finite)).sort((a,b)=>String(a.time).localeCompare(String(b.time)));
    const tr=dd.slice(1).map((r,i)=>Math.max(r.high-r.low,Math.abs(r.high-dd[i].close),Math.abs(r.low-dd[i].close)));
    s.daily={complete:daily.complete,count:dd.length,atr14_simple:tr.length>=14?tr.slice(-14).reduce((a,b)=>a+b,0)/14:null,bars:dd.slice(-20)};
    s.volatility=await request(s.symbol+":volatility","get_volatility",{symbol:s.symbol,view:"current",...historical});
    const earn=await pages(s.symbol+":earnings","get_calendar",{view:"earnings",symbol:s.symbol,from:entry,to:addDays(entry,14),limit:100},false);
    s.earnings={complete:earn.complete,rows:earn.rows,error:earn.error};
    output.candidates.push(s);
  }
  output.economic=await request("economic_calendar","get_calendar",{view:"economic",country:"US",from:entry,to:addDays(entry,14),impact:"high",limit:100});
  output.calls=calls;output.quotaOrRateLimited=quota;
  output.coverage={marketContext:Object.keys(context),shortlist:candidates.length,candidatePrints:states.filter(s=>s.flow?.coverage.complete).length,chains:states.filter(s=>s.chain?.coverage.complete).length,price:states.filter(s=>s.price?.coverage.complete&&s.price.coverage.count>0).length,volatility:states.filter(s=>s.volatility).length,earnings:states.filter(s=>s.earnings?.complete).length,underlyingQuotes:live?output.underlyingQuoteChecks?.every(r=>r.valid)===true:null,finalQuoteVerified:live?states.filter(s=>s.finalQuote?.executableQuote).length:null,catalystVerification:"pending_independent_research"};
  output.state="research_handoff_only"; // Never auto-submit or label actionable; decision requires independent catalyst and fresh quote validation.
  return output;
}