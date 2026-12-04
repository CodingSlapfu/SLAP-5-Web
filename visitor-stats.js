/* SLAP-5: private aggregate visitor analytics; no tracking in firmware tools. */
(function visitorStats(){
  if(location.origin!=="https://codingslapfu.github.io"||!/^\/SLAP-5\/(?:index\.html|manual\.html)?$/.test(location.pathname))return;
  const params=new URLSearchParams(location.search);
  try{
    if(params.get("stats")==="off"){
      localStorage.setItem("slap5-stats-opt-out","1");
      document.documentElement.dataset.stats="off";
      alert("SLAP-5 visitor counting is disabled in this browser.");
      return;
    }
    if(localStorage.getItem("slap5-stats-opt-out")==="1")return;
  }catch{return;}
  if(navigator.webdriver||navigator.doNotTrack==="1"||navigator.globalPrivacyControl===true||window.top!==window.self||
    /bot|crawler|spider|headless|playwright|lighthouse|preview|chatgpt|openai/i.test(navigator.userAgent)||
    ["verify","test","automation","refresh","stats"].some(k=>params.has(k)))return;
  if(document.prerendering)return;
  const script=document.createElement("script");
  script.async=true;
  script.src="https://gc.zgo.at/count.js";
  script.dataset.goatcounter="https://slapfu.goatcounter.com/count";
  document.head.appendChild(script);
})();
