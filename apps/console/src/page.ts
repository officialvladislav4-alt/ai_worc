// Minimal operator console (spec §22), served by the API for the G1 mock demo.
// Desktop-first; shows "Needs review" instead of "Booked" whenever the remote state is unknown.
export const consoleHtml = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Big Cat — Operator console</title>
<style>
 :root{font-family:system-ui,sans-serif;color:#1d1d1f;background:#f6f6f4}
 body{max-width:1100px;margin:24px auto;padding:0 16px}
 header{display:flex;justify-content:space-between;align-items:center}
 .mock{background:#fff3cd;border:1px solid #e6c766;padding:4px 10px;border-radius:6px;font-size:13px}
 .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:16px 0}
 .tile{background:#fff;border-radius:10px;padding:14px;box-shadow:0 1px 2px #0001}
 .tile b{display:block;font-size:26px;margin-top:4px}
 table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden}
 th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #eee;font-size:14px}
 .chip{padding:2px 8px;border-radius:10px;font-size:12px;background:#eee}
 .REQUEST_CREATED,.BOOKED{background:#d9f2e3}.REVIEW_REQUIRED,.RECONCILE,.SYNC_FAILED{background:#fde2d8}
 input{padding:6px;width:260px}
</style></head><body>
<header><h1>Operator console</h1><span class="mock">MOCK DEMO — synthetic data, no real calls</span></header>
<form id="login" onsubmit="signin(event)">
 <input id="email" placeholder="email" autocomplete="username"> <input id="pw" type="password" placeholder="password" autocomplete="current-password">
 <input id="totp" placeholder="MFA code (Owner/Admin)" inputmode="numeric" style="width:160px"> <button>Sign in</button> <span id="msg"></span>
</form>
<p id="who" hidden></p>
<div class="tiles" id="tiles"></div>
<h2>Leads / queue</h2>
<table><thead><tr><th>Status</th><th>Service</th><th>ZIP</th><th>Callback</th><th>Urgency</th><th>CRM ref</th><th>Reason</th></tr></thead><tbody id="leads"></tbody></table>
<script>
const label={REQUEST_CREATED:"Request created",BOOKED:"Booked",REVIEW_REQUIRED:"Needs review",RECONCILE:"Needs review (CRM unknown)",SYNC_FAILED:"Needs review (sync failed)",REQUEST_PENDING:"Sending to CRM",RESOLVED:"Resolved"};
const esc=s=>String(s??"—").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
let token=sessionStorage.getItem("bc_token")||"";
async function api(p){const r=await fetch(p,{headers:{authorization:"Bearer "+token}});if(r.status===401){token="";sessionStorage.removeItem("bc_token");show();}return r.json()}
async function signin(e){e.preventDefault();const r=await fetch("/v1/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:email.value,password:pw.value,totp:totp.value||undefined})});
 const j=await r.json();if(!r.ok){msg.textContent=j.error?.code||"Sign-in failed";return}token=j.token;sessionStorage.setItem("bc_token",token);pw.value="";totp.value="";msg.textContent="";show();load();}
function show(){document.getElementById("login").hidden=!!token;}
async function load(){
 const m=await api("/v1/metrics");
 const t=[["Eligible calls",m.eligible_inbound],["Qualified leads",m.captured_lead_rate?.numerator+" / "+m.captured_lead_rate?.denominator],
  ["Requests in CRM",m.requests_created],["Booked",m.booked],["Handoffs",m.handoff_attempts],["Needs review",m.review_required+m.needs_attention],["Lost",m.lost_calls]];
 document.getElementById("tiles").innerHTML=t.map(([k,v])=>"<div class=tile>"+k+"<b>"+esc(v)+"</b></div>").join("")+"<div class=tile>Data as of<b style='font-size:13px'>"+esc(m.data_freshness)+"</b></div>";
 const l=await api("/v1/leads");
 document.getElementById("leads").innerHTML=(l.data||[]).map(x=>"<tr><td><span class='chip "+x.status+"'>"+esc(label[x.status]||x.status)+"</span></td><td>"+esc(x.service.type_id)+"</td><td>"+esc(x.service.zip)+"</td><td>"+esc(x.contact.phone_e164)+" <small>"+x.contact.phone_status+"</small></td><td>"+x.urgency+"</td><td>"+esc(x.booking.external_id)+"</td><td>"+esc(x.review_reason)+"</td></tr>").join("");
}
show();if(token)load();setInterval(()=>token&&load(),5000);
</script></body></html>`;
