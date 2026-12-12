"""Webbgränssnitt: status, prisgraf, plan och manuell överstyrning."""
from __future__ import annotations

from fastapi import FastAPI, HTTPException
from fastapi.responses import HTMLResponse

from .controller import Controller


def create_app(ctrl: Controller) -> FastAPI:
    app = FastAPI(title="Hemstyrning")

    @app.get("/api/status")
    def status() -> dict:
        return ctrl.snapshot()

    @app.post("/api/charger/{name}/{mode}")
    def override(name: str, mode: str) -> dict:
        if name not in ctrl.chargers or mode not in ("auto", "on", "off"):
            raise HTTPException(404)
        ctrl.state.overrides[name] = mode
        return {"ok": True}

    @app.post("/api/replan")
    async def replan() -> dict:
        await ctrl.replan()
        return {"ok": True}

    @app.get("/", response_class=HTMLResponse)
    def index() -> str:
        return PAGE

    return app


PAGE = """<!DOCTYPE html>
<html lang="sv"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hemstyrning</title>
<style>
:root{color-scheme:light dark;--surface:light-dark(#fff,#191919);--bg:light-dark(#f6f6f4,#111);--text:light-dark(#191919,#efefef);--text2:light-dark(#666,#9c9c9c);--grid:light-dark(#e6e6e6,#2c2c2c);--price:light-dark(#257de0,#338ced);--c1:light-dark(#f47230,#e76624);--c2:light-dark(#00b894,#00a888);--hot:light-dark(#ec4647,#eb6263);--cool:light-dark(#6a4ce2,#9887ef);--warn:light-dark(#b25000,#f0a040)}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
body{margin:0;font:15px/1.4 system-ui,sans-serif;background:var(--bg);color:var(--text)}
main{max-width:980px;margin:auto;padding:16px}
h1{font-size:20px;margin:4px 0 12px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}
.tile,.card{background:var(--surface);border-radius:10px;padding:12px 14px}
.tile .l{color:var(--text2);font-size:13px}.tile .v{font-size:26px;font-weight:600}
.tile .s{color:var(--text2);font-size:12px}
.card{margin-top:12px}.card h2{font-size:15px;margin:0 0 8px}
.row{display:flex;align-items:center;gap:8px;margin:6px 0;flex-wrap:wrap}
button{border:1px solid var(--grid);background:var(--surface);color:var(--text);border-radius:6px;padding:4px 10px;cursor:pointer}
button.on{border-color:var(--price);font-weight:600}
.badge{white-space:nowrap;font-size:12px;padding:2px 8px;border-radius:10px;background:var(--grid)}
.err{color:var(--warn)}
svg text{fill:var(--text2);font-size:11px}
#tip{position:fixed;pointer-events:none;background:var(--surface);border:1px solid var(--grid);border-radius:6px;padding:4px 8px;font-size:12px;display:none}
</style></head><body><main>
<h1>Hemstyrning <span id="dry" class="badge"></span></h1>
<div class="tiles">
 <div class="tile"><div class="l">Effekt nu</div><div class="v" id="pw">–</div><div class="s" id="ph"></div></div>
 <div class="tile"><div class="l">Prognos denna period</div><div class="v" id="proj">–</div><div class="s" id="per"></div></div>
 <div class="tile"><div class="l">Månadens effekttoppar</div><div class="v" id="peak">–</div><div class="s" id="peaks"></div></div>
 <div class="tile"><div class="l">Värmepump, förskjutning</div><div class="v" id="heat">–</div><div class="s" id="heatr"></div></div>
</div>
<div class="card"><h2>Spotpris (kr/kWh), planerad laddning och värme</h2><div class="s" style="color:var(--text2);font-size:13px;margin-bottom:6px">Värme: röd = höjd förskjutning (förvärmning), lila = sänkt</div><div id="chart"></div></div>
<div class="card"><h2>Laddare</h2><div id="chg"></div></div>
<div class="card" id="errc" style="display:none"><h2>Fel</h2><div id="err" class="err"></div></div>
</main><div id="tip"></div>
<script>
const $=id=>document.getElementById(id);
const fmtT=s=>new Date(s).toLocaleTimeString('sv-SE',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/Stockholm'});
const hourOf=s=>+fmtT(s).slice(0,2), minOf=s=>+fmtT(s).slice(3);
const tip=$('tip');
function showTip(e,html){tip.innerHTML=html;tip.style.display='block';tip.style.left=(e.clientX+12)+'px';tip.style.top=(e.clientY+12)+'px'}
function hideTip(){tip.style.display='none'}
function chart(d){
  const P=d.prices; if(!P.length){$('chart').textContent='Inga priser ännu.';return}
  const names=Object.keys(d.chargers), colors=['var(--c1)','var(--c2)'];
  const W=Math.max(320,$('chart').clientWidth), H=200, lane=18, L=60, B=20, top=8;
  const ph=H-B-top, n=P.length, bw=(W-L)/n, max=Math.max(...P.map(p=>p.sek))*1.1||1;
  let s=`<svg width="${W}" height="${H+(names.length+1)*lane+8}" role="img" aria-label="Spotpris per period">`;
  const slotMin=n>1?(new Date(P[1].start)-new Date(P[0].start))/60000:60, pxH=bw*60/slotMin, step=[1,2,3,6,12].find(h=>h*pxH>=44)||24;
  for(let i=0;i<=4;i++){const v=max*i/4,y=top+ph-ph*i/4;
    s+=`<line x1="${L}" x2="${W}" y1="${y}" y2="${y}" stroke="var(--grid)"/><text x="${L-4}" y="${y+4}" text-anchor="end">${v.toFixed(1)}</text>`}
  P.forEach((p,i)=>{const h=Math.max(1,ph*p.sek/max),x=L+i*bw,y=top+ph-h,w=Math.max(1,bw-2);
    s+=`<path d="M${x},${top+ph}V${y+Math.min(4,h)}q0,-${Math.min(4,h)} ${Math.min(4,w/2)},-${Math.min(4,h)}H${x+w-Math.min(4,w/2)}q${Math.min(4,w/2)},0 ${Math.min(4,w/2)},${Math.min(4,h)}V${top+ph}Z" fill="var(--price)"/>`;
    s+=`<rect x="${x}" y="${top}" width="${bw}" height="${ph}" fill="transparent" data-t="${fmtT(p.start)}: ${p.sek.toFixed(2)} kr/kWh"/>`;
    if(minOf(p.start)==0 && hourOf(p.start)%step==0) s+=`<text x="${x}" y="${H-4}">${fmtT(p.start)}</text>`});
  names.forEach((nm,j)=>{const set=new Set(d.chargers[nm].planned_slots.map(x=>new Date(x).getTime())),y=H+j*lane;
    s+=`<text x="${L-4}" y="${y+11}" text-anchor="end">${nm.slice(0,9)}</text>`;
    P.forEach((p,i)=>{if(set.has(new Date(p.start).getTime()))s+=`<rect x="${L+i*bw}" y="${y}" width="${Math.max(1,bw-2)}" height="12" rx="3" fill="${colors[j%2]}" data-t="${nm} laddar ${fmtT(p.start)}"/>`})});
  const hp=new Map(d.heat.plan.map(h=>[new Date(h.start).getTime(),h.offset])),hy=H+names.length*lane;
  s+=`<text x="${L-4}" y="${hy+11}" text-anchor="end">Värme</text>`;
  P.forEach((p,i)=>{const o=hp.get(new Date(p.start).getTime());if(o)s+=`<rect x="${L+i*bw}" y="${hy}" width="${Math.max(1,bw-2)}" height="12" rx="3" fill="${o>0?'var(--hot)':'var(--cool)'}" opacity="${0.45+0.18*Math.abs(o)}" data-t="Värme ${o>0?'+':''}${o} kl ${fmtT(p.start)}"/>`});
  $('chart').innerHTML=s+'</svg>';
  $('chart').querySelectorAll('[data-t]').forEach(el=>{el.onmousemove=e=>showTip(e,el.dataset.t);el.onmouseleave=hideTip});
}
async function setMode(n,m){await fetch(`/api/charger/${encodeURIComponent(n)}/${m}`,{method:'POST'});load()}
async function load(){
  const d=await (await fetch('/api/status')).json();
  $('dry').textContent=d.dry_run?'Torrkörning: inget skickas till enheterna':'Skarp styrning';
  $('pw').textContent=d.power_w==null?'–':(d.power_w/1000).toFixed(2)+' kW';
  $('ph').textContent=d.phase_currents?('Faser: '+d.phase_currents.map(a=>a==null?'–':a.toFixed(1)).join(' / ')+' A'):'Ingen Pulse-data';
  $('proj').textContent=d.period.projected_kw==null?'–':d.period.projected_kw+' kW';
  $('per').textContent=(d.period.counts?'Räknas i effektavgiften':'Räknas inte')+` · mål ${d.target_kw} kW · ${d.period.remaining_min} min kvar`;
  $('peak').textContent=d.month_peak_avg_kw+' kW';
  $('peaks').textContent=(d.month_peaks_kw.join(', ')||'inga ännu')+` · ca ${d.est_power_fee_sek} kr`;
  $('heat').textContent=d.heat.offset==null?'–':(d.heat.offset>0?'+':'')+d.heat.offset;
  $('heatr').textContent=d.heat.reason||'';
  chart(d);
  $('chg').innerHTML=Object.entries(d.chargers).map(([n,c])=>`<div class="row"><b>${n}</b>
    <span class="badge">${c.allocated_a?c.allocated_a+' A':'pausad'}</span>
    ${['auto','on','off'].map(m=>`<button class="${c.mode==m?'on':''}" onclick="setMode('${n}','${m}')">${{auto:'Auto',on:'Ladda nu',off:'Stoppa'}[m]}</button>`).join('')}
    <span class="s">klar senast ${fmtT(c.deadline)} · ${c.planned_slots.length} perioder planerade</span></div>`).join('');
  const errs=Object.entries(d.errors); $('errc').style.display=errs.length?'':'none';
  $('err').innerHTML=errs.map(([k,v])=>`<div><b>${k}</b>: ${v}</div>`).join('');
}
load(); setInterval(load,10000);
</script></body></html>"""
