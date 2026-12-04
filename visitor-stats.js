/* SLAP-5: aggregate analytics; no tracking in firmware tools.
 * Reuse historical page keys after the public site migration.
 * Display only the aggregate homepage count, not personal information.
 */
(function visitorStats(){
  if(location.origin!=="https://codingslapfu.github.io"||!/^\/SLAP-5(?:-Web)?\/(?:index\.html|manual\.html)?$/.test(location.pathname))return;
  const params=new URLSearchParams(location.search);
  const counter=document.getElementById("hit-count");
  const manual=location.pathname.endsWith("/manual.html");
  const path=manual?"/SLAP-5/manual.html":"/SLAP-5/";
  try{
    if(params.get("stats")==="off"){
      localStorage.setItem("slap5-stats-opt-out","1");
      document.documentElement.dataset.stats="off";
      alert("SLAP-5 visitor counting is disabled in this browser.");
      return;
    }
    if(localStorage.getItem("slap5-stats-opt-out")==="1")return;
  }catch{return;}
  if(navigator.doNotTrack==="1"||navigator.globalPrivacyControl===true||document.prerendering)return;
  if(counter&&!manual){
    fetch("https://slapfu.goatcounter.com/counter/"+encodeURIComponent(path)+".json",{credentials:"omit",referrerPolicy:"no-referrer"})
      .then(response=>{if(!response.ok)throw Error("counter unavailable");return response.json();})
      .then(data=>{const value=String(data.count??"");if(!/^\d[\d, .]*$/.test(value))throw Error("invalid count");counter.textContent=value;})
      .catch(()=>{counter.textContent="Unavailable";counter.title="Visitor count unavailable";});
  }
  if(navigator.webdriver||window.top!==window.self||
    /bot|crawler|spider|headless|playwright|lighthouse|preview|chatgpt|openai/i.test(navigator.userAgent)||
    ["verify","test","automation","refresh","stats"].some(k=>params.has(k)))return;
  const script=document.createElement("script");
  script.async=true;
  script.src="https://gc.zgo.at/count.js";
  script.dataset.goatcounter="https://slapfu.goatcounter.com/count";
  script.dataset.goatcounterSettings=JSON.stringify({path:path});
  document.head.appendChild(script);
})();
