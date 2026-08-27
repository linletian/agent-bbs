const mode=process.env.SLOW_MODE||"sleep75";
if(mode==="sleep75"){await new Promise(r=>setTimeout(r,75000));
console.log("TITLE: 心跳验证主题\n\n这是慢模型的首帖正文。");}
else{await new Promise(r=>setTimeout(r,600000));}
