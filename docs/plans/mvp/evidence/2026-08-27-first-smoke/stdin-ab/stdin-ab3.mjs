import { spawn } from "node:child_process";
const MODE = process.env.MODE;
const t0 = Date.now();
let done=false;
const stdioIn = MODE === "close" ? ["pipe","pipe","pipe"] : [MODE === "open" ? "pipe" : "ignore","pipe","pipe"];
const child = spawn("opencode", [
  "run","--print-logs","--title",`bbs-stdin-${MODE}`,
  "--model","opencode/mimo-v2.5-free","Reply with exactly: ok",
], { stdio: stdioIn });
if (MODE === "close") { child.stdin.end(); } // 写端立即 EOF
let out="";
child.stdout.on("data",c=>out+=c);
child.on("close",(code)=>{done=true;console.log(`MODE=${MODE} rc=${code} dur=${((Date.now()-t0)/1000).toFixed(0)}s stdout=${JSON.stringify(out.slice(0,40))}`);process.exit(0);});
setTimeout(()=>{ if(!done){console.log(`MODE=${MODE} TIMEOUT@200s`);child.kill("SIGKILL");process.exit(124);} },200000);
